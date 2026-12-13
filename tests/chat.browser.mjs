// Run after npm run build. All requests stay inside the browser fixture.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { page as bundle } from "../build/chat-page.mjs";
import { historyPage, pageSize } from "../chat/history.mjs";

const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL });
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
      const paged = query.has("page") || route.request().headers()["x-eavechat-page"];
      return route.fulfill({ json: paged ? historyPage(history, query.get("before")) : history });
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
  await page.getByLabel("访问密钥").fill("a".repeat(64));
  await page.getByText("进入聊天").click();
  await page.getByText("**原文**").waitFor();
  await page.locator("strong", { hasText: "历史回复" }).waitFor();
  assert.equal(await page.getByText("旧消息0", { exact: true }).count(), 0);
  await page.getByText("复制回复").click();
  await page.getByText("已复制").waitFor();
  assert.equal(await page.evaluate(() => window.copiedText), "**历史回复**");
  const download = page.waitForEvent("download");
  await page.getByText("导出对话").click();
  const file = await download;
  assert.deepEqual(JSON.parse(await readFile(await file.path(), "utf8")), history);
  await page.getByText("加载更早的消息").click();
  await page.getByText("旧消息0", { exact: true }).waitFor();
  assert.equal(await page.getByText("加载更早的消息").count(), 0);
  await page.getByText("聊天设置").click();
  await page.getByLabel("系统提示词").fill("用中文回答");
  await page.getByLabel("思考模式").check();
  const input = page.getByRole("textbox", { name: "消息", exact: true });
  await input.fill("  示例  ");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.locator("pre code").waitFor();
  assert.equal(requests[0].parts[0].text, "示例");
  assert.equal(sizes[0], 1);
  assert.deepEqual(requests[0].metadata, { systemPrompt: "用中文回答", thinking: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: "build/chat-mobile.png" });
  await input.fill("继续");
  await input.press("Enter");
  await page.getByRole("button", { name: "停止等待" }).click();
  await page.getByRole("button", { name: "发送消息" }).waitFor();
  assert.equal(requests.length, 2);
  assert.ok(canceled);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.getByLabel("切换到夜间模式").click();
  await page.getByText("聊天设置").click();
  await input.fill("测试失败提示");
  await input.press("Enter");
  await page.getByRole("alert").waitFor();
  assert.doesNotMatch(await page.getByRole("alert").innerText(), /private diagnostic/);
  assert.equal(await input.inputValue(), "测试失败提示");
  await input.press("Enter");
  await page.getByRole("button", { name: "停止等待" }).waitFor();
  await input.fill("新的草稿");
  failRequest();
  await page.getByRole("alert").waitFor();
  assert.equal(await input.inputValue(), "新的草稿");
  await page.screenshot({ path: "build/chat-dark.png" });
  await page.getByText("聊天设置").click();
  const clear = page.getByRole("button", { name: "清空全部聊天记录" });
  page.once("dialog", dialog => dialog.dismiss());
  await clear.click();
  assert.equal(deletes, 0);
  page.on("dialog", dialog => dialog.accept());
  await clear.click();
  await page.getByText("无法确认记录已清空，请刷新核对。").waitFor();
  await page.getByText("旧消息0", { exact: true }).waitFor();
  await clear.click();
  await page.getByText("已清空全部聊天记录").waitFor();
  await page.locator("article").first().waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("systemPrompt")), "用中文回答");
  await page.getByRole("button", { name: "清除本机数据" }).click();
  await page.getByLabel("访问密钥").waitFor();
  assert.equal(logouts, 1);
  assert.equal(deletes, 2);
  assert.equal(await page.evaluate(() => localStorage.length), 0);
  assert.deepEqual(errors, []);
  console.log("Chat browser checks passed");
} finally {
  await browser.close();
}
