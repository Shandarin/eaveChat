"""Run the deployment bridge locally with the live test account."""
import asyncio
import contextlib
import io
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from modal_bridge import Empty, _Client, _Function, api, handle_job


async def run(job):
    if job["action"] not in ("preflight", "check-clean", "check-compute"):
        return await handle_job(job)
    token_id, secret = job["token"].split(".")
    async with await _Client.from_credentials(token_id, secret) as client:
        stub = client._stub
        environments = (await stub.EnvironmentList(Empty())).items
        if job["action"] == "preflight":
            default = environments[0] if len(environments) == 1 else next(
                (item for item in environments if item.default), None)
            return {"ok": default is not None, "environment": default.environment_id if default else None}
        environment = next(item for item in environments if item.environment_id == job["environment"])
        if job["action"] == "check-compute":
            fn = _Function.from_name(job["name"], "chat", environment_name=environment.name, client=client)
            settings = await fn.autoscaler.settings()
            return {"ok": True, "workersMin": settings.min_containers, "workersMax": settings.max_containers,
                    "idleTimeout": settings.scaledown_window}
        apps = (await stub.AppList(api.AppListRequest(environment_name=environment.name))).apps
        tokens = (await stub.WebhookTokenList(Empty())).tokens
        active = any((item.app_id == job.get("endpointId") or item.name == job["name"])
                     and item.state != api.APP_STATE_STOPPED for item in apps)
        return {"ok": not active and not any(token.name == job["proxyName"] for token in tokens)}


if __name__ == "__main__":
    job = {}
    try:
        job = json.load(sys.stdin)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            result = asyncio.run(run(job))
    except Exception as error:
        result = {"error": type(error).__name__}
        if error.__cause__:
            result["cause"] = type(error.__cause__).__name__
        detail = str(error)
        for part in job.get("token", "").split("."):
            if part:
                detail = detail.replace(part, "[redacted]")
        result["detail"] = re.sub(r"\b(?:ak|as|wk|ws)-[\w-]+", "[redacted]", detail)[:240]
    print(json.dumps(result))
