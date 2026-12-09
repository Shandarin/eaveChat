import { AIChatAgent } from "@cloudflare/ai-chat";
import { routeAgentRequest } from "agents";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { context, jobAPI, jobID, output } from "./jobs.mjs";
import { page } from "../build/chat-page.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export class ChatAgent extends AIChatAgent {
  async onChatMessage(onFinish, options = {}) {
    const messages = context(this.messages);
    const env = this.env;
    const stream = createUIMessageStream({
      onError: () => "回复未完成。请稍后重试。",
      execute: async ({ writer }) => {
        const id = jobID(
          (await jobAPI(env, "POST", "run", { input: { messages } })).id,
        );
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
          throw new Error("timeout");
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
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' wss:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
      req.method === "POST" &&
      typeof env.VERIFY_KEY === "string" &&
      env.VERIFY_KEY.length === 64 &&
      req.headers.get("Authorization") === "Bearer " + env.VERIFY_KEY
    ) {
      const { id } = await req.json();
      const result = id
        ? output(await jobAPI(env, "GET", "status/" + jobID(id)))
        : await jobAPI(env, "POST", "run", {
            input: {
              messages: [
                { role: "user", content: "Reply with the word Hello." },
              ],
            },
          });
      return Response.json(
        id ? { ready: !!result } : { id: jobID(result.id) },
      );
    }
    if (!cookie || (await digest(cookie)) !== env.OWNER_HASH)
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
      ].includes(pathname.replace(/\/$/, ""))
    )
      return (
        (await routeAgentRequest(req, env)) ||
        new Response(null, { status: 404 })
      );
    return new Response(null, { status: 404 });
  },
};
