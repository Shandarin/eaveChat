import { replyProblems, runpodFailureText } from "./errors.mjs";

const safeID = /^[a-zA-Z0-9_-]{1,180}$/;
export async function jobAPI(env, method, path, data) {
  if (!env.ENDPOINT) throw new Error(replyProblems.noEndpoint);
  if (!env.INFERENCE_KEY) throw new Error(replyProblems.noKey);
  const response = await fetch(
    "https://api.runpod.ai/v2/" + env.ENDPOINT + "/" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + env.INFERENCE_KEY,
        "Content-Type": "application/json",
      },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(25000),
    },
  ).catch((error) => {
    if (error instanceof TypeError)
      throw new TypeError(replyProblems.connection, { cause: error });
    throw error;
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw Object.assign(new Error("推理服务请求失败 (" + response.status + ")"), {
      runpodStatus: response.status,
      runpodAction: path.split("/")[0],
      runpodDetail: detail?.error ?? detail?.message,
    });
  }
  return response.json().catch((error) => {
    if (error instanceof SyntaxError) throw new Error(replyProblems.invalidResponse);
    throw error;
  });
}

export async function submitJob(env, messages, maxTokens = 512) {
  const input = env.MODEL_NAME
    ? {
        openai_route: "/v1/chat/completions",
        openai_input: {
          model: env.MODEL_NAME,
          messages: [
            {
              role: "system",
              content: "You are EaveChat, a helpful personal assistant. Answer in the user's language.",
            },
            ...messages,
          ],
          max_tokens: maxTokens,
          temperature: 0,
          stream: false,
        },
      }
    : { messages };
  const job = await jobAPI(env, "POST", "run", { input });
  if (typeof job?.id !== "string" || !safeID.test(job.id))
    throw new Error(runpodFailureText(job?.error) ?? replyProblems.noReceipt);
  return job.id;
}

export function output(job) {
  if (["IN_QUEUE", "IN_PROGRESS"].includes(job?.status)) return null;
  if (job?.status === "COMPLETED") {
    if (typeof job.output?.text === "string" && job.output.text.trim())
      return job.output;
    const reply = Array.isArray(job.output) ? job.output[0] : job.output;
    const text = reply?.choices?.[0]?.message?.content;
    if (!reply?.error && typeof text === "string" && text.trim())
      return { text: text.trim() };
    if (reply?.error) throw new Error(runpodFailureText(reply.error) ?? replyProblems.inference);
  }
  if (job?.status === "FAILED")
    throw new Error(runpodFailureText(job.error ?? job.output?.error) ?? replyProblems.inference);
  if (job?.status === "TIMED_OUT") throw new Error(replyProblems.timeout);
  if (job?.status === "CANCELLED") throw new Error(replyProblems.canceled);
  throw new Error(replyProblems.empty);
}
export function jobID(id) {
  if (typeof id !== "string" || !safeID.test(id))
    throw new Error("无效任务编号");
  return id;
}
export function context(history) {
  let turns = [],
    size = 0;
  for (const m of [...history].reverse()) {
    const text = (m.parts || [])
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    if (!text || !["user", "assistant"].includes(m.role)) continue;
    if (text.length > 4096 && !turns.length)
      throw new Error(replyProblems.tooLong);
    if (size + text.length > 20000 || turns.length >= 21 || text.length > 4096)
      break;
    const expected = turns.length % 2 ? "assistant" : "user";
    if (m.role !== expected) break;
    if (/<\|[^\n]{1,100}\|>/u.test(text)) throw new Error(replyProblems.invalid);
    turns.unshift({ role: m.role, content: text });
    size += text.length;
  }
  if (turns[0]?.role === "assistant") turns.shift();
  if (!turns.length) throw new Error(replyProblems.blank);
  return turns;
}
