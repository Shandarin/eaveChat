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
const mf = new Miniflare(convertV4MiniflareOptions({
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
    },
    // Identical replies across the page boundary must keep distinct message IDs.
    outboundService: () => Response.json({ result: { response: "ok" } }),
  }],
}));

async function call(path, text) {
  const response = await mf.dispatchFetch(base + path, {
    method: text ? "POST" : "GET", headers, body: text && JSON.stringify({ text }),
  });
  assert.equal(response.status, 200);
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
  assert.equal(recent.length, pageSize);
  assert.deepEqual([...earlier, ...recent], all);
  assert.deepEqual(all.map(message => message.parts.at(-1).text), expected);
  assert.equal(new Set(all.map(message => message.id)).size, expected.length);
  const clear = headers => mf.dispatchFetch(base + "history", { method: "DELETE", headers });
  const cookie = { Cookie: "__Host-eave=" + key };
  assert.equal((await clear({})).status, 401);
  assert.equal((await clear(cookie)).status, 403);
  assert.equal((await clear({ ...cookie, Origin: "https://wrong.test" })).status, 403);
  assert.deepEqual(await call("get-messages"), all);
  assert.equal((await clear({ ...cookie, Origin: "https://chat.test" })).status, 204);
  assert.deepEqual(await call("get-messages"), []);
  assert.equal((await call("send?page=1", "new")).length, 2);
  assert.equal((await clear(headers)).status, 204);
  assert.deepEqual(await call("get-messages?page=1"), []);
  console.log("Chat Worker history checks passed");
} finally {
  await mf.dispose();
}
