import { launchOptions, shot, failureScreens } from "./screenshots.mjs";
// Run after npm run build. All requests stay inside the browser fixture.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { page as bundle } from "../build/chat-page.mjs";
import { historyPage, pageSize } from "../chat/history.mjs";

const browser = await chromium.launch(launchOptions);
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async value => { window.copiedText = value; };
  });
  const history = [
    ...Array.from({ length: pageSize }, (_, i) => ({
      id: "history-" + i, role: "user", parts: [{ type: "text", text: "旧消息" + i }],
    })),
    { id: "one", role: "user", parts: [{ type: "text", text: "**原文**" }] },
    { id: "two", role: "assistant", parts: [{ type: "text", text: "**历史回复**" }] },
  ];
  let deletes = 0, logouts = 0;
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({
      contentType: "text/html", body: bundle.html,
      headers: {
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' wss:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    });
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.js });
    if (path === "/icon.png") return route.fulfill({ contentType: "image/png", body: Buffer.from(bundle.icon, "base64") });
    if (path === "/login") return route.fulfill({ status: 204, headers: { "X-EaveChat-Thinking": "1" } });
    if (path === "/model-health") return route.fulfill({json:{status:"moved",checked:Date.now()}});
    if (path === "/usage") return route.fulfill({ json: {
      provider:"runpod", period:"2026-12", status:"payment", billed:1.23, canCheckModel:true, endpoint:"unhealthy",
      requests:3, failed:1, measured:2, input:321, output:54,
    } });
    if (path === "/logout") {
      logouts++;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/history") && route.request().method() === "DELETE") {
      if (++deletes === 1) return route.fulfill({ status: 503 });
      history.length = 0;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/get-messages")) {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({ json: historyPage(history, query.get("before")) });
    }
    return route.fulfill({ status: 401 });
  });
  const requests = [];
  const sizes = [];
  let canceled = false;
  let failRequest;
  await page.routeWebSocket("**/*", socket => socket.onMessage(raw => {
    const msg = JSON.parse(raw);
    if (msg.type === "cf_agent_chat_request_cancel") canceled = true;
    if (msg.type !== "cf_agent_use_chat_request") return;
    requests.push(JSON.parse(msg.init.body).messages.at(-1));
    sizes.push(JSON.parse(msg.init.body).messages.length);
    failRequest = () => socket.send(JSON.stringify({
      type: "cf_agent_use_chat_response", id: msg.id, error: true, body: "private diagnostic",
    }));
    if (requests.length === 3) failRequest();
    if (requests.length !== 1) return;
    for (const chunk of [
      { type: "start", messageId: "reply" },
      { type: "text-start", id: "part" },
      { type: "text-delta", id: "part", delta: "示例\n\n```js\nconst x = 1;\n```" },
      { type: "text-end", id: "part" },
      { type: "finish", finishReason: "stop" },
    ]) socket.send(JSON.stringify({
      type: "cf_agent_use_chat_response", id: msg.id,
      body: JSON.stringify(chunk), done: chunk.type === "finish",
    }));
  }));
  await page.goto("https://chat.test/");
  await shot(page, "登录");
  await page.getByLabel("访问密钥").fill("a".repeat(64));
  await shot(page, "访问密钥");
  await page.getByText("进入聊天").click();
  await page.getByText("**原文**").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight));
  await shot(page, "聊天记录");
  const openSidebar = page.getByRole("button",{name:"打开侧栏"});
  await openSidebar.click();
  await shot(page,"手机侧栏");
  assert.equal(await page.getByText("导出对话").count(),0);
  await page.getByText("用量与账单").click();
  await page.getByText("余额不足或需续费").waitFor();
  await page.getByText("321 / 54").waitFor();
  await page.getByText("$1.23").waitFor();
  await shot(page, "用量账单");
  await page.getByText("检查模型来源").click();
  await page.getByText(/仓库或路径已变更/).waitFor();
  await page.getByText(/Runpod Worker 异常/).waitFor();
  await shot(page, "模型检查");
  await openSidebar.click();
  await page.getByText("用量与账单").click();
  await page.locator("strong", { hasText: "历史回复" }).waitFor();
  await shot(page, "返回聊天");
  assert.equal(await page.getByText("旧消息0", { exact: true }).count(), 0);
  await page.getByRole("button",{name:"复制回复"}).click();
  await page.getByRole("button",{name:"已复制"}).waitFor();
  await shot(page, "复制回复");
  assert.equal(await page.evaluate(() => window.copiedText), "**历史回复**");
  await page.getByText("加载更早的消息").click();
  await page.getByText("旧消息0", { exact: true }).waitFor();
  await shot(page, "历史分页");
  await openSidebar.click();
  assert.equal(await page.getByText("加载更早的消息").count(), 0);
  await page.getByText("聊天设置").click();
  await shot(page, "聊天设置");
  await page.getByLabel("系统提示词").fill("用中文回答");
  await shot(page, "系统提示词");
  await page.getByLabel("思考模式").check();
  await shot(page, "思考模式");
  const input = page.getByRole("textbox", { name: "消息", exact: true });
  await input.fill("  示例  ");
  await shot(page, "草稿");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.locator("pre code").waitFor();
  await shot(page, "代码回复");
  assert.equal(requests[0].parts[0].text, "示例");
  assert.equal(sizes[0], 1);
  assert.deepEqual(requests[0].metadata, { systemPrompt: "用中文回答", thinking: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: "build/chat-mobile.png" });
  await input.fill("继续");
  await shot(page, "继续输入");
  await input.press("Enter");
  await shot(page, "等待回复");
  await page.getByRole("button", { name: "停止等待" }).click();
  await page.getByRole("button", { name: "发送消息" }).waitFor();
  await shot(page, "停止");
  assert.equal(requests.length, 2);
  assert.ok(canceled);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.locator("aside.sidebar").waitFor();
  await page.getByRole("button",{name:"收起侧栏"}).click();
  await openSidebar.click();
  await shot(page, "桌面布局");
  await page.getByLabel("切换到夜间模式").click();
  await shot(page, "夜间模式");
  await page.getByText("聊天设置").click();
  await shot(page, "关闭设置");
  await input.fill("测试失败提示");
  await shot(page, "输入测试消息");
  await input.press("Enter");
  await page.getByRole("alert").waitFor();
  await shot(page, "请求失败");
  assert.doesNotMatch(await page.getByRole("alert").innerText(), /private diagnostic/);
  await page.getByRole("button",{name:"查看实例状态"}).click();
  await page.getByText("检查模型来源").waitFor();
  await shot(page, "实例状态");
  await page.getByText("用量与账单").click();
  assert.equal(await input.inputValue(), "测试失败提示");
  await shot(page, "恢复草稿");
  await input.press("Enter");
  await page.getByRole("button", { name: "停止等待" }).waitFor();
  await shot(page, "重试");
  await input.fill("新的草稿");
  await shot(page, "新草稿");
  failRequest();
  await page.getByRole("alert").waitFor();
  assert.equal(await input.inputValue(), "新的草稿");
  await shot(page, "保留草稿");
  await page.screenshot({ path: "build/chat-dark.png" });
  await page.getByText("聊天设置").click();
  await shot(page, "隐私设置");
  const clear = page.getByRole("button", { name: "清空全部聊天记录" });
  page.once("dialog", dialog => dialog.dismiss());
  await clear.click();
  await shot(page, "取消清空");
  assert.equal(deletes, 0);
  page.on("dialog", dialog => dialog.accept());
  await clear.click();
  await page.getByText("无法确认记录已清空，请刷新核对。").waitFor();
  await shot(page, "清空失败");
  await page.getByText("旧消息0", { exact: true }).waitFor();
  await clear.click();
  await page.getByText("已清空全部聊天记录").waitFor();
  await page.getByText("今天有什么可以帮你的？").waitFor();
  await page.locator("article").first().waitFor({ state: "detached" });
  await shot(page, "清空成功");
  assert.equal(await page.evaluate(() => localStorage.getItem("systemPrompt")), "用中文回答");
  await page.getByRole("button", { name: "清除本机数据" }).click();
  await page.getByLabel("访问密钥").waitFor();
  await shot(page, "清除本机数据");
  assert.equal(logouts, 1);
  assert.equal(deletes, 2);
  assert.equal(await page.evaluate(() => localStorage.length), 0);
  assert.deepEqual(errors, []);
  console.log("Chat browser checks passed");
} catch (error) {
  await failureScreens(browser);
  throw error;
} finally {
  await browser.close();
}
