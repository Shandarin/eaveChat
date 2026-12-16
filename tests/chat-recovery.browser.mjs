import { launchOptions, shot, failureScreens } from "./screenshots.mjs";
// Browser, real WebSocket and Durable Object storage. Only the GPU provider is simulated.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { chromium } from "playwright";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const build = resolve("build");
const temporary = await mkdtemp(join(build,"chat-recovery-"));
const script = await readFile(join(build,"tenant","agent.js"),"utf8");
const config = JSON.parse(await readFile("chat/wrangler.jsonc","utf8"));
const key = "c".repeat(64);
const headers = {Authorization:"Bearer "+key};
const path = "/agents/chat-agent/personal/";
const jobs = new Map();
const cancellations = [];
const firstStatus = Promise.withResolvers();
const lateStatus = Promise.withResolvers();
const streamCut = Promise.withResolvers();
const interruptedReply = "P2-stream-start " + "This reply spans multiple chunks. ".repeat(20) + "P2-stream-end";

async function provider(request) {
  const route = new URL(request.url).pathname;
  if (route === "/v2/recovery-test/run" && request.method === "POST") {
    const job = await request.json();
    const prompt = job.input.messages.at(-1).content;
    const id = "job-" + (jobs.size+1);
    jobs.set(id,prompt);
    return Response.json({id});
  }
  const [,action,id] = /^\/v2\/recovery-test\/(status|cancel)\/([^/]+)$/.exec(route) ?? [];
  assert.ok(jobs.has(id),route);
  if (action === "cancel") {
    cancellations.push(id);
    return Response.json({id,status:"CANCELLED"});
  }
  const prompt = jobs.get(id);
  if (prompt === "cancel-this-turn") {
    firstStatus.resolve(id);
    await lateStatus.promise;
    return Response.json({id,status:"COMPLETED",output:{text:"late reply should be discarded"}});
  }
  const text = prompt === "interrupt-stream" ? interruptedReply : "Reply to "+prompt;
  return Response.json({id,status:"COMPLETED",output:{text}});
}

function options(version) {
  return convertV4MiniflareOptions({
    cf:false,
    durableObjectsPersist:join(temporary,"state"),
    workers:[{
      name:"recovery", modules:true, compatibilityDate:config.compatibility_date,
      compatibilityFlags:config.compatibility_flags,
      durableObjects:{ChatAgent:{className:"ChatAgent",useSQLite:true}},
      bindings:{
        OWNER_HASH:createHash("sha256").update(key).digest("hex"),
        ENDPOINT:"recovery-test",INFERENCE_KEY:"test-only",
      },
      outboundService:provider,
      modules:[
        {type:"ESModule",path:"entry.js",contents:`
          import worker, {ChatAgent as Base} from "./agent.js";
          export default {fetch(request, env) {
            if (new URL(request.url).pathname === "/test-build") return new Response(${JSON.stringify(version)});
            return worker.fetch(request, env);
          }};
          export class ChatAgent extends Base {
            async onRequest(request) {
              if (new URL(request.url).searchParams.has("seed")) {
                this.ctx.storage.sql.exec(\`WITH RECURSIVE nums(n) AS (
                  VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<124
                ) INSERT INTO cf_ai_chat_agent_messages(id,message)
                SELECT 'old-'||n,json_object('id','old-'||n,'role',CASE WHEN n%2 THEN 'user' ELSE 'assistant' END,
                  'parts',json_array(json_object('type','text','text','old-'||n))) FROM nums\`);
                this.messages = this._loadMessagesFromDb();
                return new Response(null,{status:204});
              }
              return super.onRequest(request);
            }
          }
        `},
        {type:"ESModule",path:"agent.js",contents:script},
      ],
    }],
  });
}

async function until(predicate, description, timeout = 10_000) {
  const end = Date.now()+timeout;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve,100));
  }
  throw Error(description);
}

const mf = new Miniflare(options("before"));
let browser;
try {
  const seeded = await mf.dispatchFetch("https://chat.test"+path+"send?seed=1",{headers});
  assert.equal(seeded.status,204);
  const stored = async () => {
    const history = [];
    for (;;) {
      const cursor = history.length ? "&before="+encodeURIComponent(history[0].id) : "";
      const response = await mf.dispatchFetch("https://chat.test"+path+"get-messages?page=1"+cursor,{headers});
      assert.equal(response.status,200);
      const batch = await response.json();
      if (!batch.length) return history;
      assert.notEqual(batch[0].id,history[0]?.id);
      history.unshift(...batch);
    }
  };
  const baseline = await stored();
  assert.equal(baseline.length,124);

  browser = await chromium.launch(launchOptions);
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  let cut = false;
  await page.routeWebSocket("**/*", socket => {
    const server = socket.connectToServer();
    server.onMessage(raw => {
      socket.send(raw);
      if (cut || !String(raw).includes("P2-stream-start")) return;
      const frame = JSON.parse(String(raw));
      if (frame.type !== "cf_agent_use_chat_response" || JSON.parse(frame.body).type !== "text-delta") return;
      cut = true;
      void socket.close({code:1011,reason:"test disconnect"});
      streamCut.resolve();
    });
  });
  const input = page.getByRole("textbox",{name:"消息",exact:true});
  const login = async () => {
    const from = await mf.ready;
    await page.goto(from.href);
    const secret = page.getByLabel("访问密钥");
    await secret.or(input).first().waitFor();
    if (await secret.isVisible()) {
      await secret.fill(key);
      await shot(page, "登录");
      await page.getByText("进入聊天",{exact:true}).click();
    }
    await input.waitFor();
    await shot(page, "载入会话");
  };
  const send = async text => {
    await input.fill(text);
    await shot(page, "输入消息");
    await page.getByRole("button",{name:"发送消息"}).click();
  };
  await login();
  await page.getByText("old-124",{exact:true}).waitFor();
  assert.equal(await page.locator("article").count(),50);

  await send("cancel-this-turn");
  await shot(page, "等待推理");
  const canceled = await Promise.race([firstStatus.promise,new Promise((_,reject) =>
    setTimeout(() => reject(Error("Runpod status was never requested")),5000).unref())]);
  await page.getByRole("button",{name:"停止等待"}).click();
  await until(() => cancellations.includes(canceled),"Runpod cancellation did not reach the provider while status was pending");
  lateStatus.resolve();
  assert.deepEqual(cancellations,[canceled]);
  await page.getByRole("button",{name:"发送消息"}).waitFor();
  await shot(page, "取消推理");
  await send("after-cancel");
  await page.getByText("Reply to after-cancel",{exact:true}).waitFor();
  await shot(page, "取消后重发");

  await send("interrupt-stream");
  await shot(page, "流式传输中断");
  await Promise.race([streamCut.promise,new Promise((_,reject) =>
    setTimeout(() => reject(Error("No partial response frame was observed")),8000).unref())]);
  const final = await until(async () => {
    const history = await stored();
    return history.at(-1)?.parts[0]?.text === interruptedReply && history;
  },"The complete response did not survive the browser disconnect");
  assert.deepEqual(final.slice(0,baseline.length),baseline);
  assert.deepEqual(final.slice(baseline.length).map(message => message.parts[0].text),
    ["cancel-this-turn","after-cancel","Reply to after-cancel","interrupt-stream",interruptedReply]);
  assert.equal(new Set(final.map(message => message.id)).size,final.length);
  assert.deepEqual([...jobs.values()],["cancel-this-turn","after-cancel","interrupt-stream"]);

  await login();
  await page.getByText(/P2-stream-end/).waitFor();
  await shot(page, "断线后恢复");
  assert.equal(await page.getByText(/P2-stream-end/).count(),1);

  await mf.setOptions(options("after"));
  assert.equal(await (await mf.dispatchFetch("https://chat.test/test-build")).text(),"after");
  await login();
  await page.getByText(/P2-stream-end/).waitFor();
  await shot(page, "更新后恢复");
  assert.equal(await page.getByText(/P2-stream-end/).count(),1);
  assert.equal(await page.getByText(/late reply should be discarded/).count(),0);
  for (const marker of ["old-30","old-1"]) {
    await page.getByText("加载更早的消息",{exact:true}).click();
    await page.getByText(marker,{exact:true}).waitFor();
    await shot(page, "历史分页");
  }
  assert.equal(await page.locator("article").count(),final.length);
  assert.equal(await page.getByText("加载更早的消息",{exact:true}).count(),0);
  assert.equal(await page.getByText("导出对话").count(),0);
  console.log("Chat recovery passed: in-flight cancellation, WebSocket interruption, Worker update, pagination");
} catch (error) {
  await failureScreens(browser);
  throw error;
} finally {
  lateStatus.resolve();
  await browser?.close();
  await mf.dispose();
  assert.equal(dirname(temporary),build);
  await rm(temporary,{force:true,recursive:true});
}
