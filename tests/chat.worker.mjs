// Exercise the built Worker and real Durable Object storage without cloud access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";
import { pageSize } from "../chat/history.mjs";
import { WORKERS_AI_MODELS } from "../platform/runpod-catalog.mjs";

const config = JSON.parse(await readFile("chat/wrangler.jsonc", "utf8"));
const key = "a".repeat(64);
const headers = { Authorization: "Bearer " + key };
const base = "https://chat.test/agents/chat-agent/personal/";
let denied = false;
const workerOptions = {
  cf: false,
  workers: [{
    name: "chat",
    modules: true,
    scriptPath: "build/tenant/agent.js",
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    durableObjects: { ChatAgent: { className: "ChatAgent", useSQLite: true } },
    bindings: {
      OWNER_HASH: createHash("sha256").update(key).digest("hex"),
      PROVIDER: "workers-ai",
      ENDPOINT: "test",
      MODEL_NAME: Object.keys(WORKERS_AI_MODELS)[0],
      INFERENCE_KEY: "mock",
      USAGE_KEY: "b".repeat(64),
    },
    // Identical replies across the page boundary must keep distinct message IDs.
    outboundService: () => denied
      ? Response.json({errors:[{code:3036,message:"private detail"}]}, {status:429})
      : Response.json({ result: { response: "ok", usage: { prompt_tokens: 10, completion_tokens: 3 } } }),
  }],
};
const mf = new Miniflare(convertV4MiniflareOptions(workerOptions));

async function call(path, text) {
  const response = await mf.dispatchFetch(base + path, {
    method: text ? "POST" : "GET", headers, body: text && JSON.stringify({ text }),
  });
  if (!response.ok) assert.fail(await response.text());
  return response.json();
}

try {
  assert.equal((await mf.dispatchFetch(base + "get-messages")).status, 401);
  assert.deepEqual(await call("get-messages?page=1"), []);
  const expected = [];
  for (let n = 0; n < pageSize / 2 + 2; n++) {
    const text = "msg" + n;
    expected.push(text, "ok");
    const page = await call("send?page=1", text);
    assert.equal(page.length, Math.min(pageSize, expected.length));
    assert.equal(page.at(-1).role, "assistant");
  }
  const recent = await call("get-messages?page=1");
  const earlier = await call("get-messages?page=1&before=" + recent[0].id);
  const all = await call("get-messages");
  const meter = "https://chat.test/usage";
  const reader = { Authorization: "Bearer " + "b".repeat(64) };
  const check = "https://chat.test/model-health";
  assert.equal((await mf.dispatchFetch(check, {headers:reader})).status,401);
  assert.equal((await (await mf.dispatchFetch(check,{headers})).json()).status,"unrecorded");
  assert.equal((await mf.dispatchFetch(meter)).status, 401);
  assert.equal((await mf.dispatchFetch(base + "get-messages", { headers:reader })).status, 401);
  const usage = await (await mf.dispatchFetch(meter, { headers:reader })).json();
  assert.equal(usage.requests, 27);
  assert.equal(usage.input, 270);
  assert.equal(usage.output, 81);
  assert.equal(usage.status, "ok");
  denied = true;
  const failed = await mf.dispatchFetch(base + "send?page=1", { headers, method:"POST",body:JSON.stringify({text:"denied"}) });
  assert.equal(failed.status,502);
  assert.match((await failed.json()).error,/额度已用完/);
  const limited = await (await mf.dispatchFetch(meter,{headers})).json();
  assert.equal(limited.failed,1);
  assert.equal(limited.status,"quota");
  assert.equal(limited.measured,27);
  denied = false;
  assert.equal(recent.length, pageSize);
  assert.deepEqual([...earlier, ...recent], all);
  assert.deepEqual(all.map(message => message.parts.at(-1).text), expected);
  assert.equal(new Set(all.map(message => message.id)).size, expected.length);
  const clear = headers => mf.dispatchFetch(base + "history", { method: "DELETE", headers });
  const cookie = { Cookie: "__Host-eave=" + key };
  assert.equal((await clear({})).status, 401);
  assert.equal((await clear(cookie)).status, 403);
  assert.equal((await clear({ ...cookie, Origin: "https://wrong.test" })).status, 403);
  assert.deepEqual((await call("get-messages")).slice(0,all.length), all);
  assert.equal((await clear({ ...cookie, Origin: "https://chat.test" })).status, 204);
  assert.deepEqual(await call("get-messages"), []);
  assert.equal((await call("send?page=1", "new")).length, 2);
  await Promise.all(["from-tab-a","from-tab-b"].map(text => call("send?page=1",text)));
  const concurrent = await call("get-messages?page=1");
  assert.deepEqual(concurrent.map(message => message.role),["user","assistant","user","assistant","user","assistant"]);
  assert.deepEqual(concurrent.filter(message => message.role === "user").map(message => message.parts[0].text).sort(),
    ["from-tab-a","from-tab-b","new"]);
  assert.equal(new Set(concurrent.map(message => message.id)).size,6);
  assert.equal((await clear(headers)).status, 204);
  assert.deepEqual(await call("get-messages?page=1"), []);
  console.log("Chat Worker history checks passed");
  const worker = workerOptions.workers[0];
  // Seed the SDK's existing table in the test worker only, including tied timestamps.
  const {scriptPath, ...historyWorker} = worker;
  await mf.setOptions(convertV4MiniflareOptions({cf:false,workers:[{
    ...historyWorker, name:"long-history", modules:[
      {type:"ESModule",path:"history-test.js",contents:`
        import {ChatAgent as Base} from "./agent.js";
        export {default} from "./agent.js";
        export class ChatAgent extends Base {
          _loadMessagesFromDb() {
            const rows = super._loadMessagesFromDb();
            (this.loads ??= []).push(rows.length);
            return rows;
          }
          async onRequest(request) {
            const url = new URL(request.url);
            if (url.searchParams.has("seed")) {
              this.ctx.storage.sql.exec(\`WITH RECURSIVE nums(n) AS (
                VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<10000
              ) INSERT INTO cf_ai_chat_agent_messages(id,message)
              SELECT 'seed-'||n,json_object('id','seed-'||n,'role',CASE WHEN n%2 THEN 'user' ELSE 'assistant' END,
                'parts',json_array(json_object('type','text','text','message-'||n))) FROM nums\`);
              this.messages = this._loadMessagesFromDb();
              return Response.json(this.loads);
            }
            if (url.searchParams.has("loads")) return Response.json(this.loads);
            return super.onRequest(request);
          }
        }`},
      {type:"ESModule",path:"agent.js",contents:await readFile(scriptPath,"utf8")},
    ],
  }]}));
  await call("send?seed");
  const started = performance.now();
  const tail = await call("send?page=1","after archive");
  const elapsed = Math.round(performance.now()-started);
  const loads = await call("send?loads");
  console.log("10k history, SDK rows per load:",loads,"send ms:",elapsed);
  assert.equal(tail.length,pageSize);
  assert.equal(tail[0].id,"seed-9953");
  assert.equal(tail.at(-1).parts[0].text,"ok");
  const webPage = await mf.dispatchFetch(base+"get-messages",{headers:{...headers,"X-EaveChat-Page":"1"}});
  assert.deepEqual(await webPage.json(),tail);
  assert.equal((await mf.dispatchFetch(base+"get-messages?page=1&before=missing",{headers})).status,409);
  assert.deepEqual(await call("get-messages?page=1&before=seed-1"),[]);
  const prior = await call("get-messages?page=1&before="+tail[0].id);
  assert.equal(prior[0].id,"seed-9903");
  const archive = await call("get-messages");
  assert.equal(archive.length,10002);
  assert.equal(archive[0].id,"seed-1");
  assert.deepEqual(archive.slice(-pageSize*2),[...prior,...tail]);
  assert.equal((await call("send","legacy client")).length,10004);
  assert.equal((await clear(headers)).status,204);
  assert.deepEqual(await call("get-messages"),[]);
  assert.ok(loads.length >= 3 && loads.every(count => count <= pageSize));
  const endpoint = "https://demo.us-west.modal.direct";
  let billingCalls = 0;
  const modal = {
    ...worker, name:"modal",
    bindings: { ...worker.bindings, PROVIDER:"modal", ENDPOINT:endpoint, MODEL_NAME:"demo/model", MODAL_ALIAS:"eave-demo",
      INFERENCE_KEY:"wk-test.ws-test", VERIFY_KEY:key, BILLING_URL:"https://installer.test/jobs/demo/billing" },
    async outboundService(request) {
      if (request.url === "https://installer.test/jobs/demo/billing") {
        billingCalls++;
        assert.equal(request.headers.get("Authorization"), "Bearer " + worker.bindings.USAGE_KEY);
        return Response.json({endpoint:"idle",billed:1.23});
      }
      assert.equal(request.url, endpoint + "/v1/chat/completions");
      assert.equal(request.headers.get("Authorization"), "Bearer wk-test.ws-test");
      const {model, messages} = await request.json();
      assert.equal(model, "eave-demo");
      return Response.json({
        choices:[{message:{content:"Modal " + messages.at(-1).content}}],
        usage:{prompt_tokens:12,completion_tokens:4},
      });
    },
  };
  await mf.setOptions(convertV4MiniflareOptions({ cf:false, workers:[modal] }));
  const probe = await mf.dispatchFetch("https://chat.test/verify", {method:"POST",headers,body:"{}"});
  assert.deepEqual(await probe.json(), {id:"completed"});
  assert.equal((await call("send?page=1","hello")).at(-1).parts[0].text, "Modal hello");
  const local = await (await mf.dispatchFetch(meter+"?local=1",{headers:reader})).json();
  assert.equal(local.input,12);
  assert.equal(local.billed,undefined);
  assert.equal(billingCalls,0);
  const stats = await (await mf.dispatchFetch(meter,{headers})).json();
  assert.equal(billingCalls,1);
  assert.equal(stats.provider, "modal");
  assert.equal(stats.billed, 1.23);
  assert.equal(stats.endpoint, "idle");
  assert.equal(stats.input, 12);
  assert.equal(stats.output, 4);
  console.log("Modal verification and chat checks passed");
} finally {
  await mf.dispose();
}
