import { launchOptions, shot, failureScreens } from "./screenshots.mjs";
// Real browser, login cookie, chat Worker, WebSocket and Durable Object. No cloud calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const config = JSON.parse(await readFile("chat/wrangler.jsonc","utf8"));
const pass = "c".repeat(64);
const source = {repo:"demo/weights",revision:"a".repeat(40),file:"v2/model.gguf",hashes:["b".repeat(64)]};
const checks = [];
let attempts = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
  cf:false, workers:[{
    name:"health", modules:true, scriptPath:"build/tenant/agent.js",
    compatibilityDate:config.compatibility_date, compatibilityFlags:config.compatibility_flags,
    durableObjects:{ChatAgent:{className:"ChatAgent",useSQLite:true}},
    bindings:{
      OWNER_HASH:createHash("sha256").update(pass).digest("hex"),
      MODEL_SOURCE:JSON.stringify(source),MODEL_NAME:source.repo,
      ENDPOINT:"demo",INFERENCE_KEY:"private-key",USAGE_KEY:"d".repeat(64),
    },
    outboundService:async req => {
      const url = new URL(req.url);
      if (url.hostname === "huggingface.co") {
        checks.push([req.url,req.method,req.headers.get("authorization"),req.headers.get("cookie")]);
        if (checks.length === 2) return new Response("private error",{status:503});
        return Response.json({id:source.repo,sha:source.revision,siblings:[
          {rfilename:checks.length === 1 ? "archive/model.gguf" : source.file,lfs:{sha256:source.hashes[0]}},
        ]});
      }
      if (url.pathname === "/v2/demo/run") {
        attempts++;
        if (attempts === 2) return Response.json({id:"ios-test"});
        return Response.json({error:"Insufficient balance. private error"},{status:402});
      }
      if (url.pathname === "/v2/demo/status/ios-test")
        return Response.json({id:"ios-test",status:"COMPLETED",output:{text:"你好，今天想聊些什么？"}});
      if (url.pathname === "/v2/demo/health") return Response.json({workers:{unhealthy:1}});
      if (url.pathname === "/graphql") return Response.json({data:{myself:{clientBalance:0}}});
      if (url.pathname === "/v1/billing/endpoints") return Response.json([]);
      throw Error("Unexpected request "+url.pathname);
    },
  }],
}));
let browser;
try {
  const origin = (await mf.ready).origin;
  for (const headers of [{},{Authorization:"Bearer "+"d".repeat(64)}])
    assert.equal((await mf.dispatchFetch(origin+"/model-health",{headers})).status,401);
  browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  await shot(page, "登录页");
  await page.getByLabel("访问密钥").fill(pass);
  await shot(page, "输入密钥");
  await page.getByText("进入聊天",{exact:true}).click();
  await page.getByText("今天有什么可以帮你的？").waitFor();
  await shot(page, "聊天窗口");
  await page.getByRole("textbox",{name:"消息",exact:true}).fill("private prompt");
  await shot(page, "输入消息");
  await page.getByRole("button",{name:"发送消息"}).click();
  await shot(page, "推理请求");
  await page.getByText("查看实例状态").click();
  await page.getByText("余额不足或需续费",{exact:true}).waitFor();
  await page.getByText(/Runpod Worker 异常/).waitFor();
  await shot(page, "实例异常");
  assert.equal(checks.length,0);
  for (const label of ["仓库或路径已变更","暂时无法确认","固定版本可用"]) {
    await page.getByText("检查模型来源").click();
    await shot(page, "检查中");
    await page.getByRole("status").filter({hasText:label}).waitFor();
    await shot(page, label);
  }
  assert.deepEqual(checks,Array(3).fill(["https://huggingface.co/api/models/demo/weights/revision/"+source.revision+"?blobs=true","GET",null,null]));
  assert.equal(attempts,1);
  assert.doesNotMatch(await page.locator("body").innerText(),/private error|private-key/);
  // Simulate the native login and cookie handoff without injecting a key into JS.
  const ios = await browser.newContext({userAgent:"EaveChatIOS/1",viewport:{width:390,height:844},colorScheme:"dark"});
  const embedded = await ios.newPage();
  embedded.setDefaultTimeout(10000);
  const url = origin + "/?embed=ios";
  await embedded.goto(url);
  await embedded.getByText(/无法验证会话/).waitFor();
  assert.equal(await embedded.locator("input[type=password]").count(),0);
  const login = await ios.request.post(origin+"/login",{data:{pass},maxRedirects:0});
  assert.equal(login.status(),204);
  const [cookie] = await ios.cookies();
  assert.equal(cookie.name,"__Host-eave");
  assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === "Strict");
  await embedded.reload();
  await embedded.getByRole("textbox",{name:"消息",exact:true}).waitFor();
  assert.equal(embedded.url(),url);
  assert.equal(await embedded.evaluate(()=>document.cookie),"");
  assert.equal(await embedded.locator("html").getAttribute("data-theme"),"dark");
  await embedded.getByText("private prompt",{exact:true}).waitFor();
  await embedded.getByRole("textbox",{name:"消息",exact:true}).fill("你好");
  await embedded.getByRole("button",{name:"发送消息"}).click();
  await embedded.getByText("你好，今天想聊些什么？",{exact:true}).waitFor();
  await embedded.reload();
  await embedded.getByText("你好，今天想聊些什么？",{exact:true}).waitFor();
  assert.equal(attempts,2);
  await shot(embedded,"iOS嵌入聊天");
  await embedded.getByLabel("打开侧栏").click();
  assert.equal(await embedded.getByText("退出",{exact:true}).count(),0);
  await embedded.getByText("聊天设置").click();
  assert.equal(await embedded.getByText("清除本机数据",{exact:true}).count(),0);
  await embedded.getByText("清空全部聊天记录").waitFor();
  await shot(embedded,"iOS嵌入设置");
  embedded.once("dialog", dialog => dialog.accept());
  await embedded.getByText("清空全部聊天记录").click();
  await embedded.getByText("已清空全部聊天记录").waitFor();
  await page.reload();
  await page.getByText("今天有什么可以帮你的？").waitFor();
  await ios.clearCookies();
  await embedded.reload();
  await embedded.getByText(/无法验证会话/).waitFor();
  await ios.close();
  console.log("Chat model health E2E passed");
} catch (error) {
  await failureScreens(browser);
  throw error;
} finally {
  await browser?.close();
  await mf.dispose();
}
