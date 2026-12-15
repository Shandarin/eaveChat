import unittest
from unittest.mock import AsyncMock, Mock, patch

from modal_bridge import api, billing, gpu_app, handle_job, manage_app, provision


class ModalDeployment(unittest.IsolatedAsyncioTestCase):
    async def test_bridge_only_returns_public_billing_error_codes(self):
        job = dict(action="ensure", name="eave-"+"a"*24, proxyName="eave-"+"b"*24, token="ak-test.as-test")
        for detail, expected in [
            ("Please add a payment method to use L4 GPU functions.", "payment"),
            ("Workspace spending limit exceeded.", "quota"),
            ("Unrecognized internal detail", "service"),
        ]:
            with patch("modal_bridge._Client.from_credentials", new_callable=AsyncMock,
                       side_effect=RuntimeError(detail)):
                self.assertEqual(await handle_job(job), {"error":expected})

    def test_gpu_app_commands(self):
        compute = dict(gpuIds="L40S", gpuCount=2, workersMin=0, workersMax=2, idleTimeout=90)
        source = dict(repo="demo/moved", revision="abc", file="weights-00001-of-00002.gguf",
                      hashes=["a"*64, "b"*64])
        for weights in [None, source]:
            service, fn = gpu_app("eave-test", "demo/model", compute, weights)
            self.assertEqual(service.name, "eave-test")
            with patch("subprocess.Popen") as popen:
                fn._raw_f()
            args = popen.call_args.args[0]
            self.assertIn("demo/model", args)
            if weights:
                self.assertIn("/weights/" + weights["file"], args)
            else:
                self.assertEqual(args[args.index("--tensor-parallel-size")+1], "2")

    async def test_app_cleanup_checks_ownership_before_stopping(self):
        env = api.EnvironmentListItem(name="main")
        job = dict(action="cleanup", name="eave-test", endpointId="ap-test", proxyName="eave-proxy")
        client = AsyncMock()
        client._stub.WebhookTokenList.return_value = api.WebhookTokenListResponse()
        with patch("modal_bridge._App.lookup", new_callable=AsyncMock) as lookup:
            existing = lookup.return_value
            existing.app_id = job["endpointId"]
            existing.get_tags.return_value = {}
            self.assertEqual(await manage_app(client, job, env), {"error":"ownership"})
            existing.stop.assert_not_called()
            existing.get_tags.return_value = {"eavechat":job["name"]}
            self.assertTrue((await manage_app(client, job, env))["ok"])
            existing.stop.assert_awaited_once_with(client=client)

    async def test_billing_filters_workspace_rows_by_app_and_environment(self):
        env = api.EnvironmentListItem(name="main", effective_cycle_spend_limit=20, current_cycle_usage=3)
        client = Mock()
        client._stub.WorkspaceBillingSummary = AsyncMock(return_value=api.WorkspaceBillingSummaryResponse(billed_cost="9.90"))
        async def report(query):
            for name, app in [("main","eave-test"), ("other","eave-test"), ("main","other")]:
                yield api.WorkspaceBillingReportItem(environment_name=name, tags={"eavechat":app}, cost="1.23")
        client._stub.WorkspaceBillingReport.unary_stream = report
        with patch("modal_bridge._Function.from_name") as lookup:
            lookup.return_value.get_current_stats = AsyncMock(return_value=Mock(num_total_runners=1))
            result = await billing(client, dict(name="eave-test",endpointId="ap-test"), env)
        self.assertEqual(result, dict(ok=True,budgetRemaining=17,workspaceBilled=9.9,billed=1.23,endpoint="active"))

    async def test_batched_billing_reads_one_report_and_counts_each_charge_once(self):
        env = api.EnvironmentListItem(name="main")
        client = Mock()
        stub = client._stub
        stub.WorkspaceBillingSummary = AsyncMock(return_value=api.WorkspaceBillingSummaryResponse(billed_cost="4.50"))
        other = "eave-" + "b"*24
        async def report(query):
            for name, obj, tag in [("main","ap-first","first"), ("main","ap-other",other),
                                   ("main","container",other), ("other","ap-other",other)]:
                yield api.WorkspaceBillingReportItem(environment_name=name, object_id=obj, tags={"eavechat":tag}, cost="1.15")
        stub.WorkspaceBillingReport.unary_stream = Mock(side_effect=report)
        job = dict(name="first", endpointId="ap-first", otherApps=[dict(name=other,endpointId="ap-other")])
        with patch("modal_bridge._Function.from_name") as lookup:
            lookup.return_value.get_current_stats = AsyncMock(return_value=Mock(num_total_runners=0,backlog=0))
            result = await billing(client, job, env)
        stub.WorkspaceBillingSummary.assert_awaited_once()
        stub.WorkspaceBillingReport.unary_stream.assert_called_once()
        self.assertEqual(result["billed"],1.15)
        self.assertEqual(result["otherApps"],{other:dict(endpoint="idle",billed=2.30)})

    async def test_dedicated_endpoint_recovery_and_cleanup(self):
        stub = AsyncMock()
        stub.EnvironmentList.return_value = api.EnvironmentListResponse(items=[
            api.EnvironmentListItem(name="main", default=True, environment_id="en-demo")
        ])
        job = dict(action="validate", name="eave-private", model="Qwen/Qwen3.5-4B", proxyName="eave-token")
        job["environment"] = (await provision(stub, job))["environment"]
        self.assertEqual(job["environment"], "en-demo")
        job["action"] = "ensure"
        stub.EndpointGetByName.return_value = api.EndpointGetByNameResponse()
        stub.EndpointCreate.return_value = api.EndpointCreateResponse(endpoint_id="ep-demo")
        self.assertFalse((await provision(stub, job))["live"])
        request = stub.EndpointCreate.call_args.args[0]
        self.assertEqual(request.model.base_model_repo_id, job["model"])
        self.assertFalse(request.unauthenticated)
        self.assertEqual(request.autoscaler_settings.max_containers, 1)
        self.assertEqual(request.autoscaler_settings.min_containers, 0)

        # Recover by name after losing the first response.
        stub.EndpointGetByName.return_value = api.EndpointGetByNameResponse(endpoint_id="ep-demo")
        info = api.EndpointGetInfoResponse()
        info.info.name = job["name"]
        info.info.repo_id = job["model"]
        info.info.lifecycle.environment_name = "main"
        info.info.serving_mode = api.ENDPOINT_SERVING_MODE_DEDICATED
        info.info.status = api.EndpointGetInfoResponse.ENDPOINT_STATUS_LIVE
        info.info.requires_proxy_auth = True
        info.info.service_url = "https://test.us-west.modal.direct"
        stub.EndpointGetInfo.return_value = info
        token = api.WebhookToken(token_id="wk-chat", name=job["proxyName"], scoped=True)
        unrelated = api.WebhookToken(token_id="wk-other", name="other")
        existing = api.WebhookTokenListResponse(tokens=[unrelated])
        created = api.WebhookTokenListResponse(tokens=[unrelated, token])
        stub.WebhookTokenList.side_effect = [existing, created, created, created]
        stub.WebhookTokenCreate.return_value = api.TokenCreateResponse(token_id="wk-chat", token_secret="ws-key")
        result = await provision(stub, job)
        self.assertEqual(result["proxy"], "wk-chat.ws-key")
        self.assertEqual(result["url"], info.info.service_url)
        self.assertEqual(stub.WebhookTokenEnvironmentAdd.call_args.args[0].environment_id, "en-demo")
        job.update(endpointId=result["endpointId"], proxyId="wk-chat")
        self.assertIsNone((await provision(stub, job))["proxy"])
        stub.EndpointCreate.assert_awaited_once()
        stub.WebhookTokenCreate.assert_awaited_once()
        job["action"] = "cleanup"
        info.info.name = "other"
        self.assertEqual(await provision(stub, job), {"error":"ownership"})
        stub.EndpointStop.assert_not_called()
        info.info.name = job["name"]
        self.assertTrue((await provision(stub, job))["ok"])
        self.assertEqual(stub.EndpointStop.call_args.args[0].endpoint_id, "ep-demo")
        stub.WebhookTokenDelete.assert_awaited_once_with(api.TokenDeleteRequest(token_id="wk-chat"))
