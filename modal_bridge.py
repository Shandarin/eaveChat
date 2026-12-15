"""Operator's CPU-only deployment service. Deploy with modal==1.7.0."""
import asyncio
import re
import shlex
from datetime import UTC, datetime
from decimal import Decimal

import modal
from google.protobuf.empty_pb2 import Empty
from modal.client import _Client
from modal.app import _App
from modal._functions import _Function
from modal._image import _Image
from modal._partial_function import _web_server
from modal.exception import AuthError, NotFoundError, PermissionDeniedError
from modal_proto import api_pb2 as api

app = modal.App("eavechat-deployer")
image = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi[standard]", "modal==1.7.0")


async def inference_token(stub, job, environment, cleanup):
    # A lost create response leaves a token whose secret cannot be read again.
    # Its random, private name lets the next attempt retire that orphan.
    tokens = (await stub.WebhookTokenList(Empty())).tokens
    saved = job.get("proxyId")
    for token in tokens:
        if saved and token.token_id == saved:
            if not cleanup:
                return None
        elif token.name != job["proxyName"]:
            continue
        await stub.WebhookTokenDelete(api.TokenDeleteRequest(token_id=token.token_id))
    if cleanup:
        return None
    created = await stub.WebhookTokenCreate(api.WebhookTokenCreateRequest(name=job["proxyName"]))
    tokens = (await stub.WebhookTokenList(Empty())).tokens
    entry = next(token for token in tokens if token.token_id == created.token_id)
    if entry.scoped:
        await stub.WebhookTokenEnvironmentAdd(api.WebhookTokenEnvironmentAddRequest(
            token_id=entry.token_id, environment_id=environment.environment_id,
        ))
    return f"{created.token_id}.{created.token_secret}"


def gpu_app(name, model, compute, source):
    """Only the public model configuration is captured by the tenant function."""
    source = source or {"repo": model}
    download = ["hf", "download", source["repo"]]
    options = ["--local-dir", "/weights"]
    if source.get("revision"):
        options.extend(["--revision", source["revision"]])
    count = compute["gpuCount"]
    gpu = compute["gpuIds"] if count == 1 else f"{compute['gpuIds']}:{count}"
    if source.get("file"):
        base = _Image.from_registry("ghcr.io/ggml-org/llama.cpp:server-cuda", add_python="3.12")
        base = base.entrypoint([]).uv_pip_install("huggingface_hub>=1")
        first = source["file"]
        checks = []
        for index, digest in enumerate(source["hashes"], 1):
            path = first.replace("-00001-of-", f"-{index:05d}-of-")
            checks.append(f"{digest}  /weights/{path}")
            download.append(path)
        base = base.run_commands(shlex.join(download + options),
                                 "printf '%s\\n' " + shlex.join(checks) + " | sha256sum --check")
        command = ["/app/llama-server", "-m", "/weights/" + first, "--alias", model,
                   "--n-gpu-layers", "999", "--ctx-size", "8192", "--parallel", "1"]
    else:
        base = _Image.debian_slim(python_version="3.12").uv_pip_install("vllm==0.35.0")
        download.extend(["--include", "*.json", "*.safetensors", "*.model", "*.txt", "*.jinja", "*.tiktoken"])
        base = base.run_commands(shlex.join(download + options))
        command = ["vllm", "serve", "/weights", "--served-model-name", model,
                   "--tensor-parallel-size", str(count), "--max-model-len", "24576"]
    service = _App(name, tags={"eavechat": name}, include_source=False)

    @service.function(image=base, gpu=gpu, serialized=True, name="chat",
                      min_containers=compute["workersMin"], max_containers=compute["workersMax"],
                      scaledown_window=compute["idleTimeout"], startup_timeout=900, timeout=900)
    @_web_server(8000, startup_timeout=890, requires_proxy_auth=True)
    def chat():
        import subprocess
        subprocess.Popen([*command, "--port", "8000", "--host", "0.0.0.0"])

    return service, chat


async def manage_app(client, job, environment):
    name = job["name"]
    existing = None
    try:
        existing = await _App.lookup(name, client=client, environment_name=environment.name)
    except NotFoundError:
        if job.get("endpointId") and job["action"] != "cleanup":
            return {"error": "ownership"}
    if existing:
        if job.get("endpointId") and job["endpointId"] != existing.app_id:
            return {"error": "ownership"}
        if (await existing.get_tags(client=client)).get("eavechat") != name:
            return {"error": "ownership"}
    if job["action"] == "cleanup":
        if existing:
            await existing.stop(client=client)
        await inference_token(client._stub, job, environment, cleanup=True)
        return {"ok": True}
    service, chat = gpu_app(name, job["model"], job["compute"], job.get("source"))
    await service.deploy(client=client, environment_name=environment.name)
    if existing and service.app_id != existing.app_id:
        return {"error": "ownership"}
    url = await chat.get_web_url()
    proxy = await inference_token(client._stub, job, environment, cleanup=False)
    return {"ok": True, "endpointId": service.app_id, "live": True,
            "alias": job["model"], "url": url, "proxy": proxy}


async def billing(client, job, environment):
    stub = client._stub
    result = {"ok": True}
    apps = [job, *job.get("otherApps", [])]
    if len(apps) > 8 or any(not re.fullmatch(r"eave-[a-f0-9]{24}", item["name"]) for item in apps[1:]):
        return {"error": "invalid"}
    amounts = {item["name"]: {} for item in apps}
    endpoints = {item["endpointId"]: item["name"] for item in apps}
    if environment.effective_cycle_spend_limit > 0:
        result["budgetRemaining"] = environment.effective_cycle_spend_limit - environment.current_cycle_usage
    now = datetime.now(UTC)
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)

    async def workspace():
        query = api.WorkspaceBillingSummaryRequest()
        query.start_timestamp.FromDatetime(start)
        summary = await stub.WorkspaceBillingSummary(query)
        result["workspaceBilled"] = float(summary.billed_cost)

    async def report():
        query = api.WorkspaceBillingReportRequest(resolution="h", tag_names=["eavechat"])
        query.start_timestamp.FromDatetime(start)
        query.end_timestamp.FromDatetime(now)
        totals = {}
        async for row in stub.WorkspaceBillingReport.unary_stream(query):
            if row.environment_name != environment.name:
                continue
            # An endpoint ID and its app tag may identify the same charge.
            name = endpoints.get(row.object_id) or row.tags.get("eavechat")
            if name in amounts:
                totals[name] = totals.get(name, Decimal(0)) + Decimal(row.cost)
        for name, amount in totals.items():
            amounts[name]["billed"] = float(amount)

    async def health(name):
        fn = _Function.from_name(name, "chat", environment_name=environment.name, client=client)
        stats = await fn.get_current_stats()
        amounts[name]["endpoint"] = "active" if stats.num_total_runners else "starting" if stats.backlog else "idle"

    # Billing and function stats have independent permission requirements.
    await asyncio.gather(workspace(), report(), *(health(name) for name in amounts), return_exceptions=True)
    result.update(amounts.pop(job["name"]))
    if amounts:
        result["otherApps"] = amounts
    return result


async def provision(stub, job, client=None):
    # Use the same endpoint RPCs as the pinned Modal CLI, with a per-request client.
    environments = (await stub.EnvironmentList(Empty())).items
    pinned = job.get("environment")
    if pinned:
        environment = next((item for item in environments if item.environment_id == pinned), None)
    else:
        environment = next((item for item in environments if item.default), None)
        if len(environments) == 1:
            environment = environments[0]
    if not environment:
        return {"error": "ownership"}
    if job["action"] == "validate":
        return {"ok": True, "environment": environment.environment_id, "apps": True}
    if job["action"] == "billing":
        return await billing(client, job, environment)
    if job.get("compute") or job.get("app"):
        return await manage_app(client, job, environment)

    cleanup = job["action"] == "cleanup"
    name = job["name"]
    endpoint_id = job.get("endpointId")
    if not endpoint_id:
        try:
            match = await stub.EndpointGetByName(api.EndpointGetByNameRequest(
                name=name, environment_name=environment.name,
            ))
            endpoint_id = match.endpoint_id
        except NotFoundError:
            endpoint_id = None
    if not endpoint_id and not cleanup:
        request = api.EndpointCreateRequest(
            environment_name=environment.name, name=name, proxy_regions=["us-west"],
            model=api.EndpointModelSource(base_model_repo_id=job["model"]),
            serving_mode=api.ENDPOINT_SERVING_MODE_DEDICATED, unauthenticated=False,
            autoscaler_settings=api.AutoscalerSettings(
                min_containers=0, max_containers=1, scaledown_window=60,
            ),
        )
        request.compute_region.auto.SetInParent()
        created = await stub.EndpointCreate(request)
        return {"ok": True, "endpointId": created.endpoint_id, "live": False}

    info = None
    if endpoint_id:
        try:
            response = await stub.EndpointGetInfo(api.EndpointGetInfoRequest(endpoint_id=endpoint_id))
            info = response.info
        except NotFoundError:
            if not cleanup:
                return {"error": "failed"}
        if info:
            current_env = response.metadata.environment_name or info.lifecycle.environment_name
            if (info.name != name or info.repo_id != job["model"] or
                    info.serving_mode != api.ENDPOINT_SERVING_MODE_DEDICATED or current_env != environment.name):
                return {"error": "ownership"}
    status = api.EndpointGetInfoResponse
    if cleanup:
        if info and info.status not in (status.ENDPOINT_STATUS_STOPPED, status.ENDPOINT_STATUS_CANCELLED):
            await stub.EndpointStop(api.EndpointStopRequest(
                endpoint_id=endpoint_id, source=api.ENDPOINT_STOP_SOURCE_CLI,
            ))
        await inference_token(stub, job, environment, cleanup=True)
        return {"ok": True}
    if info.status == status.ENDPOINT_STATUS_PROVISIONING:
        return {"ok": True, "endpointId": endpoint_id, "live": False}
    if info.status != status.ENDPOINT_STATUS_LIVE or not info.requires_proxy_auth:
        return {"error": "failed"}
    proxy = await inference_token(stub, job, environment, cleanup=False)
    return {"ok": True, "endpointId": endpoint_id, "live": True, "url": info.service_url,
            "alias": info.model_name or name, "proxy": proxy}


async def handle_job(job):
    try:
        if job["action"] not in ("validate", "ensure", "cleanup", "billing") or not all(
            re.fullmatch(r"eave-[a-f0-9]{24}", job[field]) for field in ("name", "proxyName")
        ):
            return {"error": "invalid"}
        token_id, secret = job["token"].split(".")
        async with await _Client.from_credentials(token_id, secret) as client:
            return await provision(client._stub, job, client)
    except (AuthError, PermissionDeniedError):
        return {"error": "access"}
    except Exception as error:
        message = str(error).lower()
        if re.search(r"(?:spend(?:ing)? limit|budget|quota) (?:exceeded|exhausted|reached)|"
                     r"(?:exceeded|reached).*(?:spend(?:ing)? limit|budget|quota)", message):
            return {"error": "quota"}
        if re.search(r"add a payment method|payment required|insufficient (?:funds|credits)|out of credits", message):
            return {"error": "payment"}
        # SDK errors may include request details. Return only a stable error code.
        return {"error": "service"}


# The SDK caches environments by name across clients. Isolate each tenant request.
@app.function(image=image, timeout=1180, single_use_containers=True)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
async def deploy(job: dict):
    return await handle_job(job)
