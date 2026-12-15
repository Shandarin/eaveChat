import { replyProblems, serverReplyError } from "./errors.mjs";

// USD per million tokens, before free allowances. https://developers.cloudflare.com/workers-ai/platform/pricing/
const rates = {
  "meta-llama/Llama-3.1-8B-Instruct": [0.282, 0.827],
  "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B": [0.497, 4.881],
};
const count = n => Number.isSafeInteger(n) && n >= 0;
export const month = () => new Date().toISOString().slice(0, 7);

export function accumulate(previous, env, result, error) {
  const data = result?.result ?? (Array.isArray(result?.output) ? result.output[0] : result?.output) ?? result;
  const usage = data?.usage ?? result?.usage;
  const input = usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.input;
  const output = usage?.completion_tokens ?? usage?.output_tokens ?? usage?.output;
  const ms = result?.executionTime;
  const stats = previous ?? { requests:0, failed:0, input:0, output:0, measured:0, priced:0, estimate:0 };
  stats.requests++;
  stats.updated = Date.now();
  const reason = serverReplyError(error);
  stats.status = !error ? "ok" : reason === replyProblems.payment ? "payment"
    : reason === replyProblems.quota ? "quota" : reason === replyProblems.access ? "access"
    : (error.runpodStatus ?? error.providerStatus) === 429 ? "limited" : "failed";
  if (error) stats.failed++;
  const tokens = count(input) && count(output);
  if (tokens) {
    stats.input += input;
    stats.output += output;
    stats.measured++;
  }
  const rate = env.PROVIDER === "workers-ai" && rates[env.MODEL_NAME];
  if (tokens && rate) {
    stats.estimate += (input * rate[0] + output * rate[1]) / 1e6;
    stats.priced++;
  } else if (count(ms) && Number(env.GPU_HOURLY) > 0) {
    stats.estimate += ms * Number(env.GPU_HOURLY) / 3600000;
    stats.priced++;
  }
  return stats;
}

export async function runpodBill(env, period) {
  const read = async (url, query) => {
    const res = await fetch(url, {
      method: query ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(4000),
      headers: { Authorization: "Bearer " + env.INFERENCE_KEY, "Content-Type": "application/json" },
      body: query && JSON.stringify({ query }),
    });
    return res.ok ? res.json() : null;
  };
  const params = new URLSearchParams({ endpointId: env.ENDPOINT, grouping: "endpointId", bucketSize: "day",
    startTime: period + "-01T00:00:00Z", endTime: new Date().toISOString() });
  const [rows, account, health] = await Promise.all([
    read("https://rest.runpod.io/v1/billing/endpoints?" + params).catch(() => null),
    read("https://api.runpod.io/graphql", "query { myself { clientBalance } }").catch(() => null),
    read("https://api.runpod.ai/v2/" + encodeURIComponent(env.ENDPOINT) + "/health").catch(() => null),
  ]);
  const balance = account?.data?.myself?.clientBalance;
  const valid = Array.isArray(rows) && rows.length > 0 && rows.every(row => row?.endpointId === env.ENDPOINT &&
    Number.isFinite(row.amount) && typeof row.time === "string" && row.time.slice(0,7) === period);
  const w = health?.workers;
  const endpoint = w && [w.ready, w.running, w.idle, w.initializing, w.unhealthy].some(Number.isFinite)
    ? w.ready > 0 || w.running > 0 || w.idle > 0 ? "active" : w.initializing > 0 ? "starting" :
      w.unhealthy > 0 ? "unhealthy" : "idle" : "unknown";
  return { endpoint, balance: Number.isFinite(balance) ? balance : null,
    billed: valid ? rows.reduce((sum, row) => sum + row.amount, 0) : null };
}
