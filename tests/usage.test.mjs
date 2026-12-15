import test from "node:test";
import assert from "node:assert/strict";
import { accumulate, runpodBill } from "../chat/usage.mjs";
import { billingError, replyProblems, serverReplyError, runpodFailureText } from "../chat/errors.mjs";
import { jobAPI } from "../chat/jobs.mjs";

const env = {ENDPOINT:"demo",INFERENCE_KEY:"fake",GPU_HOURLY:"2"};

test("billing failures override generic provider codes only with evidence", async t => {
  assert.equal(billingError(402,null),replyProblems.payment);
  assert.equal(billingError(429,{errors:[{code:3036}]}),replyProblems.quota);
  assert.equal(billingError(429,{}),undefined);
  assert.equal(billingError(403,{detail:"Monthly spend limit reached"}),replyProblems.quota);
  assert.equal(billingError(403,{message:"unauthorized"}),undefined);
  t.mock.method(globalThis,"fetch",async () => Response.json({error:"Insufficient balance. Private details"},{status:403}));
  await assert.rejects(jobAPI(env,"POST","run",{}), error => {
    assert.doesNotMatch(JSON.stringify(error), /Private details/);
    return serverReplyError(error) === replyProblems.payment;
  });
});

test("partial reports and executions never count as complete token coverage", () => {
  const raw = {executionTime:1800000,output:[{usage:{input:100,output:20}}]};
  const usage = accumulate(null,env,raw);
  assert.equal(usage.estimate,1);
  assert.equal(usage.input,100);
  assert.equal(usage.output,20);
  accumulate(usage,env,null,{runpodStatus:402});
  assert.equal(usage.status,"payment");
  assert.equal(usage.failed,1);
  accumulate(usage,env,{});
  assert.equal(usage.requests,3);
  assert.equal(usage.measured,1);
  assert.equal(usage.status,"ok");
  assert.equal(usage.estimate,1);
});

test("Runpod billing excludes unscoped or unrelated records and handles restricted keys", async t => {
  const rows = [{endpointId:"demo",amount:2.1,time:"2026-12-01"},{endpointId:"demo",amount:0.3,time:"2026-12-02"}];
  assert.equal(runpodFailureText("EntryNotFoundError: private details"),replyProblems.modelDownload);
  t.mock.method(globalThis,"fetch",async url => url.endsWith("/demo/health") ? Response.json({workers:{ready:0,running:0,unhealthy:0}}) : url.includes("graphql")
    ? Response.json({data:{myself:{clientBalance:0}}}) : Response.json(rows));
  assert.deepEqual(await runpodBill(env,"2026-12"),{endpoint:"idle",balance:0,billed:2.4});
  rows.push({endpointId:"other",amount:100,time:"2026-12-02"});
  assert.equal((await runpodBill(env,"2026-12")).billed,null);
  globalThis.fetch.mock.mockImplementation(async () => new Response(null,{status:403}));
  assert.deepEqual(await runpodBill(env,"2026-12"),{endpoint:"unknown",balance:null,billed:null});
});
