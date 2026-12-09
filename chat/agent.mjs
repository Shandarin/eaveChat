import { AIChatAgent } from "@cloudflare/ai-chat";
import { routeAgentRequest } from "agents";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { context, jobAPI, jobID, output, submitJob } from "./jobs.mjs";
import { replyProblems, serverReplyError } from "./errors.mjs";
import { page } from "../build/chat-page.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export class ChatAgent extends AIChatAgent {
  async onRequest(request) {
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/send"))
      return super.onRequest(request);
    const { text } = await request.json();
    if (typeof text !== "string" || !text.trim() || text.length > 4096)
      return Response.json({ error: "请输入 1 至 4096 字的消息" }, { status: 400 });
    const turn = await this.saveMessages(history => [...history, {
      id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }]
    }]);
    if (turn.status !== "completed")
      return Response.json({ error: serverReplyError(turn.error) }, { status: 502 });
    return Response.json(this.messages);
  }

  async onChatMessage(onFinish, options = {}) {
    const env = this.env;
    const stream = createUIMessageStream({
      onError: serverReplyError,
      execute: async ({ writer }) => {
        const messages = context(this.messages);
        const id = await submitJob(env, messages);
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
          ...headers,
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
      try {
        const result = id
          ? output(await jobAPI(env, "GET", "status/" + jobID(id)))
          : await submitJob(env, [{ role: "user", content: "Reply with the word Hello." }], 16);
        return Response.json(id ? { ready: !!result } : { id: result });
      } catch (error) {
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
    if (pathname === "/session") return new Response(null, { status: 204 });
    if (pathname === "/logout" && req.method === "POST")
      return new Response(null, {
        status: 204,
        headers: {
          "Set-Cookie":
            "__Host-eave=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        },
      });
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
