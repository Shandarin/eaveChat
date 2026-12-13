import { WORKERS_AI_MODELS } from "../platform/runpod-catalog.mjs";
import { AIChatAgent } from "@cloudflare/ai-chat";
import { routeAgentRequest } from "agents";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { context, jobAPI, jobID, output, submitJob, supportsThinking } from "./jobs.mjs";
import { replyProblems, serverReplyError, terminalRunpodStatuses } from "./errors.mjs";
import { page } from "../build/chat-page.mjs";
import { historyPage, pageSize } from "./history.mjs";

async function directReply(env, messages, prompt, signal) {
  if (typeof prompt !== "string" || prompt.length > 4096) throw new Error("系统提示词无效");
  const cloud = env.PROVIDER === "workers-ai";
  const url = cloud ? "https://api.cloudflare.com/client/v4/accounts/" + env.ENDPOINT + "/ai/run/" + WORKERS_AI_MODELS[env.MODEL_NAME] : env.ENDPOINT + "/v1/chat/completions";
  const response = await fetch(url, {method:"POST", redirect:"manual", signal,
    headers:{Authorization:"Bearer " + env.INFERENCE_KEY, "Content-Type":"application/json"},
    body:JSON.stringify({model:env.MODEL_NAME, messages:[{role:"system",content:prompt.trim() || "You are EaveChat, a helpful assistant."}, ...messages],max_tokens:512})});
  if (!response.ok) throw Object.assign(new Error("推理请求失败 HTTP " + response.status), {providerStatus:response.status});
  const data = await response.json();
  const text = cloud ? data.result?.response : data.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("推理结果为空");
  return text;
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export class ChatAgent extends AIChatAgent {
  async persistMessages(messages, excludeBroadcastIds, options) {
    const history = this.messages;
    // Older tabs submit a snapshot. Only their new turn may enter the current history.
    const page = options?._deleteStaleRows && excludeBroadcastIds?.length && messages.at(-1)?.role === "user"
      ? [...history.slice(1 - pageSize), messages.at(-1)]
      : messages.slice(-pageSize);
    // The SDK matches identical replies by content against unmatched IDs.
    // Only reconcile within this page. The SDK reloads the full history on success.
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
    if (request.method === "DELETE" && url.pathname.endsWith("/history")) {
      // This object only owns one conversation, including its resumable stream buffers.
      this.resetTurnState();
      this.broadcast(JSON.stringify({ type: "cf_agent_chat_clear" }));
      await this.destroy();
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET" && url.pathname.endsWith("/history")) {
      const items = historyPage(this.messages, url.searchParams.get("before"));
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
    return Response.json(url.searchParams.has("page") ? historyPage(this.messages) : this.messages);
  }

  async onChatMessage(onFinish, options = {}) {
    const env = this.env;
    const stream = createUIMessageStream({
      onError: serverReplyError,
      execute: async ({ writer }) => {
        const messages = context(this.messages);
        const { systemPrompt, thinking } = this.messages.at(-1)?.metadata ?? {};
        if (env.PROVIDER) {
          const text = await directReply(env, messages, systemPrompt ?? "", options.abortSignal);
          const part = crypto.randomUUID();
          writer.write({type:"start",messageId:crypto.randomUUID()});
          writer.write({type:"text-start",id:part});
          writer.write({type:"text-delta",id:part,delta:text});
          writer.write({type:"text-end",id:part});
          writer.write({type:"finish",finishReason:"stop"});
          return;
        }
        const id = await submitJob(env, messages, { systemPrompt, thinking });
        const until = Date.now() + 12 * 60_000;
        try {
          while (Date.now() < until && !options.abortSignal?.aborted) {
            const result = output(await jobAPI(env, "GET", "status/" + id));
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
            await sleep(3000);
          }
          throw new Error(options.abortSignal?.aborted ? replyProblems.canceled : replyProblems.timeout);
        } catch (error) {
          await jobAPI(env, "POST", "cancel/" + id).catch(() => {});
          throw error;
        }
      },
    });
    return createUIMessageStreamResponse({ stream });
  }
}
const encoder = new TextEncoder();
async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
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
        (await digest(pass)) !== env.OWNER_HASH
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
        if (env.PROVIDER) return Response.json({source:env.PROVIDER,status:error.providerStatus}, {status:502});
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
    if (!owner || (await digest(owner)) !== env.OWNER_HASH)
      return new Response("Unauthorized", { status: 401 });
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
    if (req.method === "GET" && pathname === "/agents/chat-agent/personal/get-messages" &&
        (req.headers.has("X-EaveChat-Page") || new URL(req.url).searchParams.has("page"))) {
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
