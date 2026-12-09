const safeID = /^[a-zA-Z0-9_-]{1,180}$/;
export async function jobAPI(env, method, path, data) {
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
  );
  if (!response.ok)
    throw new Error("推理服务请求失败 (" + response.status + ")");
  return response.json();
}
export function output(job) {
  if (
    job.status === "COMPLETED" &&
    typeof job.output?.text === "string" &&
    job.output.text.trim()
  )
    return job.output;
  if (["IN_QUEUE", "IN_PROGRESS"].includes(job.status)) return null;
  throw new Error("推理未返回有效回复");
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
      throw new Error("单条消息请控制在 4096 字内");
    if (size + text.length > 20000 || turns.length >= 21 || text.length > 4096)
      break;
    const expected = turns.length % 2 ? "assistant" : "user";
    if (m.role !== expected) break;
    turns.unshift({ role: m.role, content: text });
    size += text.length;
  }
  if (turns[0]?.role === "assistant") turns.shift();
  if (!turns.length) throw new Error("请输入文字");
  return turns;
}
