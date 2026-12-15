import { WORKERS_AI_MODELS } from "../platform/runpod-catalog.mjs";
import { hash } from "../platform/keys.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { modalFetch } from "../platform/modal.mjs";
import { checkSource } from "../platform/huggingface.mjs";
import { AIChatAgent } from "@cloudflare/ai-chat";
import { routeAgentRequest } from "agents";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { completionInput, context, jobAPI, jobID, output, submitJob, supportsThinking } from "./jobs.mjs";
import { billingError, replyProblems, serverReplyError, terminalRunpodStatuses } from "./errors.mjs";
import { accumulate, month, runpodBill } from "./usage.mjs";
import { page } from "../build/chat-page.mjs";
import { pageSize } from "./history.mjs";

async function directReply(env, messages, prompt, signal, thinking) {
  const cloud = env.PROVIDER === "workers-ai";
  const url = cloud ? "https://api.cloudflare.com/client/v4/accounts/" + env.ENDPOINT + "/ai/run/" + WORKERS_AI_MODELS[env.MODEL_NAME] : env.ENDPOINT + "/v1/chat/completions";
  const start = Date.now();
  const response = await (cloud ? fetch : modalFetch)(url, {method:"POST", redirect:"manual", signal,
    headers:{Authorization:"Bearer " + env.INFERENCE_KEY, "Content-Type":"application/json"},
    body:JSON.stringify(completionInput(env, messages, prompt, thinking))});
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.success === false || data.error)
    throw Object.assign(new Error("推理请求失败"), {providerStatus:response.status, billing:billingError(response.status, data)});
  const text = cloud ? data.result?.response : data.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("推理结果为空");
  return { text, usage: cloud ? data.result?.usage ?? data.usage : data.usage,
    executionTime: cloud ? undefined : Date.now() - start };
}
export class ChatAgent extends AIChatAgent {
  // AI Chat 0.9.3 calls this on startup and after every write. Its table is the
  // archive; only the newest page belongs in the SDK's working set and diff cache.
  _loadMessagesFromDb() {
    this._persistedMessageCache.clear();
    return this.readPage(null, this._persistedMessageCache);
  }

  readPage(before, cache) {
    const sql = this.ctx.storage.sql;
    // SDK inserts append in rowid order. Edits retain their rowid, even within one second.
    let rows;
    if (before) {
      const [anchor] = sql.exec("SELECT rowid FROM cf_ai_chat_agent_messages WHERE id=?", before);
      if (!anchor) return null;
      rows = sql.exec("SELECT message FROM cf_ai_chat_agent_messages WHERE rowid<? ORDER BY rowid DESC LIMIT ?", anchor.rowid, pageSize);
    } else {
      rows = sql.exec("SELECT message FROM cf_ai_chat_agent_messages ORDER BY rowid DESC LIMIT ?", pageSize);
    }
    const items = [];
    for (const {message} of rows) {
      let item;
      try { item = JSON.parse(message); } catch { continue; }
      if (typeof item?.id !== "string" || !item.id || !["user","assistant","system"].includes(item.role) || !Array.isArray(item.parts)) continue;
      cache?.set(item.id, message);
      items.push(item);
    }
    return items.reverse();
  }

  exportHistory() {
    const rows = this.ctx.storage.sql.exec("SELECT message FROM cf_ai_chat_agent_messages WHERE json_valid(message) ORDER BY rowid");
    let prefix = "[";
    return new Response(new ReadableStream({
      pull(controller) {
        let chunk = "";
        for (let i = 0; i < pageSize; i++) {
          const row = rows.next();
          if (row.done) {
            controller.enqueue(encoder.encode(chunk + (prefix === "[" ? "[]" : "]")));
            controller.close();
            return;
          }
          chunk += prefix + row.value.message;
          prefix = ",";
        }
        controller.enqueue(encoder.encode(chunk));
      },
    }), {headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
  }

  async persistMessages(messages, excludeBroadcastIds, options) {
    const history = this.messages;
    // Older tabs submit a snapshot. Only their new turn may enter the current history.
    const page = options?._deleteStaleRows && excludeBroadcastIds?.length && messages.at(-1)?.role === "user"
      ? [...history.slice(1 - pageSize), messages.at(-1)]
      : messages.slice(-pageSize);
    // The SDK matches identical replies by content against unmatched IDs.
    // Only reconcile within this page.
    if (history.length >= pageSize) {
      const ids = new Set(page.map(message => message.id));
      this.messages = history.filter(message => ids.has(message.id));
    }
    try {
      // Never forward the SDK's stale-row deletion flag for a partial history.
      await super.persistMessages(page, excludeBroadcastIds);
    } catch (error) {
      this.messages = history;
      throw error;
    }
  }

  async onRequest(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/usage")) {
      const period = month();
      const stats = this.ctx.storage.kv.get("usage-" + period);
      const provider = this.env.PROVIDER || "runpod";
      let bill = {};
      if (provider === "runpod") bill = await runpodBill(this.env, period);
      if (provider === "modal" && this.env.BILLING_URL && !url.searchParams.has("local")) {
        const response = await fetch(this.env.BILLING_URL, {
          headers:{Authorization:"Bearer " + this.env.USAGE_KEY},
          redirect:"manual", signal:AbortSignal.timeout(5500),
        }).catch(() => null);
        if (response?.ok) bill = await response.json().catch(() => ({}));
      }
      return Response.json({ period, provider, model: this.env.MODEL_NAME, canCheckModel:!!this.env.MODEL_SOURCE, ...stats, ...bill },
        { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "DELETE" && url.pathname.endsWith("/history")) {
      // This object only owns one conversation, including its resumable stream buffers.
      this.resetTurnState();
      this.broadcast(JSON.stringify({ type: "cf_agent_chat_clear" }));
      await this.destroy();
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET" && url.pathname.endsWith("/history")) {
      if (!url.searchParams.has("page") && !request.headers.has("X-EaveChat-Page")) return this.exportHistory();
      const items = this.readPage(url.searchParams.get("before"));
      return items ? Response.json(items) : new Response(null, { status: 409 });
    }
    if (request.method !== "POST" || !url.pathname.endsWith("/send"))
      return super.onRequest(request);
    const { text, thinking } = await request.json();
    if (typeof text !== "string" || !text.trim() || text.length > 4096)
      return Response.json({ error: "请输入 1 至 4096 字的消息" }, { status: 400 });
    const turn = await this.saveMessages(history => [...history, {
      id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }],
      ...(thinking === true && { metadata: { thinking: true } }),
    }]);
    if (turn.status !== "completed")
      return Response.json({ error: serverReplyError(turn.error) }, { status: 502 });
    return url.searchParams.has("page") ? Response.json(this.messages) : this.exportHistory();
  }

  async onChatMessage(onFinish, options = {}) {
    const env = this.env;
    const stream = createUIMessageStream({
      onError: serverReplyError,
      execute: async ({ writer }) => {
        const messages = context(this.messages);
        const { systemPrompt, thinking } = this.messages.at(-1)?.metadata ?? {};
        let id, raw, failure;
        try {
          if (env.PROVIDER) {
            raw = await directReply(env, messages, systemPrompt ?? "", options.abortSignal, thinking);
          } else {
            id = await submitJob(env, messages, { systemPrompt, thinking });
          }
          const until = Date.now() + 12 * 60_000;
          while (Date.now() < until && !options.abortSignal?.aborted) {
            if (id) raw = await jobAPI(env, "GET", "status/" + id, undefined, options.abortSignal);
            if (options.abortSignal?.aborted) break;
            const result = id ? output(raw) : raw;
            if (result) {
              const part = crypto.randomUUID();
              writer.write({ type: "start", messageId: crypto.randomUUID() });
              writer.write({ type: "text-start", id: part });
              for (const chunk of result.text.match(/[\s\S]{1,120}/gu) || [])
                writer.write({ type: "text-delta", id: part, delta: chunk });
              writer.write({ type: "text-end", id: part });
              writer.write({ type: "finish", finishReason: "stop" });
              return;
            }
            await sleep(3000, undefined, { signal: options.abortSignal });
          }
          throw new Error(options.abortSignal?.aborted ? replyProblems.canceled : replyProblems.timeout);
        } catch (error) {
          failure = options.abortSignal?.aborted ? new Error(replyProblems.canceled) : error;
          if (id) await jobAPI(env, "POST", "cancel/" + id).catch(() => {});
          throw failure;
        } finally {
          const key = "usage-" + month();
          const kv = this.ctx.storage.kv;
          kv.put(key, accumulate(kv.get(key), env, raw, failure));
        }
      },
    });
    return createUIMessageStreamResponse({ stream });
  }
}
const encoder = new TextEncoder();
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' wss:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
export default {
  async fetch(req, env) {
    const { origin, pathname } = new URL(req.url);
    if (req.headers.get("Origin") && req.headers.get("Origin") !== origin)
      return new Response("Forbidden", { status: 403 });
    if (pathname === "/")
      return new Response(page.html, {
        headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
      });
    if (pathname === "/icon.png" || pathname === "/apple-touch-icon.png") {
      const icon = pathname === "/icon.png" ? page.icon : page.touchIcon;
      return new Response(Uint8Array.from(atob(icon), (byte) => byte.charCodeAt(0)), {
        headers: { ...headers, "Content-Type": "image/png" },
      });
    }
    if (pathname === "/app.js")
      return new Response(page.js, {
        headers: {
          ...headers,
          "Content-Type": "text/javascript; charset=utf-8",
        },
      });
    const sessionHeaders = { ...headers, "X-EaveChat-Thinking": supportsThinking(env) ? "1" : "0" };
    if (pathname === "/login" && req.method === "POST") {
      const { pass } = await req.json();
      if (
        typeof pass !== "string" ||
        pass.length !== 64 ||
        (await hash(pass)) !== env.OWNER_HASH
      )
        return new Response("访问密钥无效", { status: 401 });
      return new Response(null, {
        status: 204,
        headers: {
          ...sessionHeaders,
          "Set-Cookie":
            "__Host-eave=" +
            pass +
            "; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000",
        },
      });
    }
    const cookie = req.headers
      .get("Cookie")
      ?.match(/(?:^|; )__Host-eave=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (
      pathname === "/verify" &&
      (req.method === "HEAD" || req.method === "POST") &&
      typeof env.VERIFY_KEY === "string" &&
      env.VERIFY_KEY.length === 64 &&
      req.headers.get("Authorization") === "Bearer " + env.VERIFY_KEY
    ) {
      if (req.method === "HEAD") return new Response(null, { status: 204, headers });
      const { id } = await req.json();
      let runpodJob;
      try {
        if (env.PROVIDER) {
          if (id === "completed") return Response.json({ready:true});
          await directReply(env, [{role:"user",content:"Say Hello."}], "", req.signal);
          return Response.json({id:"completed"});
        }
        if (id) {
          runpodJob = await jobAPI(env, "GET", "status/" + jobID(id));
          return Response.json({ ready: !!output(runpodJob) });
        }
        const receipt = await submitJob(env, [{ role: "user", content: "请用一句中文回答：一盒彩笔有 12 支，用掉 3 支后还剩几支？" }], { verification: true });
        return Response.json({ id: receipt });
      } catch (error) {
        if (env.PROVIDER || error.billing) return Response.json({source:env.PROVIDER || "runpod",status:error.providerStatus,billing:error.billing}, {status:502});
        if (terminalRunpodStatuses.has(runpodJob?.status))
          return Response.json({ ready: false, terminal: runpodJob.status, detail: serverReplyError(error) });
        const runpodStatus = error.runpodStatus;
        const reason = error.name === "TimeoutError" ? "timeout"
          : error instanceof TypeError ? "connection" : "invalid_response";
        return Response.json({ source: "runpod", runpodStatus, reason }, { status: 502 });
      }
    }
    const bearer = req.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const owner = pathname.replace(/\/$/, "").endsWith("/send") ? bearer : bearer || cookie;
    if (pathname === "/usage" && req.method === "GET" && !req.headers.has("Upgrade")) {
      if (!(bearer && bearer === env.USAGE_KEY) && (!owner || await hash(owner) !== env.OWNER_HASH))
        return new Response(null, { status: 401 });
      const local = new URL(req.url).searchParams.get("local") === "1";
      return routeAgentRequest(new Request(origin + "/agents/chat-agent/personal/usage" + (local ? "?local=1" : "")), env);
    }
    if (!owner || (await hash(owner)) !== env.OWNER_HASH)
      return new Response("Unauthorized", { status: 401 });
    if (pathname === "/model-health" && req.method === "GET") {
      const result = env.MODEL_SOURCE ? await checkSource(JSON.parse(env.MODEL_SOURCE)) : {status:"unrecorded"};
      return Response.json(result, {headers:{"Cache-Control":"no-store"}});
    }
    if (pathname === "/agents/chat-agent/personal/history" && req.method === "DELETE") {
      if (!bearer && req.headers.get("Origin") !== origin)
        return new Response("Forbidden", { status: 403 });
      return routeAgentRequest(req, env);
    }
    if (pathname === "/session") return new Response(null, { status: 204, headers: sessionHeaders });
    if (pathname === "/logout" && req.method === "POST")
      return new Response(null, {
        status: 204,
        headers: {
          "Set-Cookie":
            "__Host-eave=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        },
      });
    if (req.method === "GET" && pathname.replace(/\/$/, "") === "/agents/chat-agent/personal/get-messages") {
      const url = new URL(req.url);
      url.pathname = "/agents/chat-agent/personal/history";
      return routeAgentRequest(new Request(url, req), env);
    }
    if (
      [
        "/agents/chat-agent/personal",
        "/agents/chat-agent/personal/get-messages",
        "/agents/chat-agent/personal/send",
      ].includes(pathname.replace(/\/$/, ""))
    )
      return (
        (await routeAgentRequest(req, env)) ||
        new Response(null, { status: 404 })
      );
    return new Response(null, { status: 404 });
  },
};
