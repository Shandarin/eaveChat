const enc = new TextEncoder();
const hex = (a) =>
  Array.from(a, (x) => x.toString(16).padStart(2, "0")).join("");
export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async (value) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
export const validKey = (s) =>
  typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function vaultKey(secret) {
  return crypto.subtle.importKey("raw", bytes(secret), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
export async function seal(secret, id, object) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(id) },
    await vaultKey(secret),
    enc.encode(JSON.stringify(object)),
  );
  return b64(iv) + "." + b64(encrypted);
}
export async function unseal(secret, id, blob) {
  const [iv, cipher] = blob.split(".");
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes(iv), additionalData: enc.encode(id) },
        await vaultKey(secret),
        bytes(cipher),
      ),
    ),
  );
}
export const RUNPOD_MODEL = "Qwen/Qwen2.5-3B-Instruct";
export const MODEL_GPUS = {
  [RUNPOD_MODEL]: { gpuIds: "ADA_24", gpuCount: 1 },
  "OpenUncensored/Ergo-Uncensored": { gpuIds: "B300", gpuCount: 4 },
  "alesha-pro/Qwen4-35B-A3B-GSQ-RCO-Uncensored-GGUF": { gpuIds: "ADA_48_PRO", gpuCount: 1 },
  "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF": { gpuIds: "AMPERE_80", gpuCount: 1 },
  "AtomicChat/DeepSeek-V4.1-Flash-1017-Uncensored-GSQ-RCO-GGUF": { gpuIds: "BLACKWELL_180", gpuCount: 2 },
  "MoonMath-ai/DeepSeek-V4.1-Flash-1017-uncensored": { gpuIds: "B300", gpuCount: 4 },
  "0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF": { gpuIds: "ADA_48_PRO", gpuCount: 1 },
  "AtomicChat/Ternary-Bonsai-2.5-27B-Uncensored-GGUF": { gpuIds: "ADA_24", gpuCount: 1 },
  "alesha-pro/Qwen4-35B-A3B-Uncensored-GGUF": { gpuIds: "AMPERE_80", gpuCount: 1 },
};
export const EXTERNAL_MODELS = Object.keys(MODEL_GPUS).filter((model) => model !== RUNPOD_MODEL);
export const GPU_OPTIONS = {
  ADA_24: { label: "RTX 4090 · 24 GB", hourly: 1.116 },
  ADA_48_PRO: { label: "L40 / L40S / RTX 6000 Ada · 48 GB", hourly: 1.908 },
  AMPERE_80: { label: "A100 · 80 GB", hourly: 2.736 },
  BLACKWELL_180: { label: "B200 · 180 GB", hourly: 8.64 },
  B300: { label: "B300 · 288 GB", hourly: null },
};
export const DEFAULT_RUNPOD = { workersMin: 0, workersMax: 1, idleTimeout: 60 };
const managedGPUs = ["ADA_24", "ADA_48_PRO", "AMPERE_80"];
export const RUNPOD_OPTIONS = {
  models: MODEL_GPUS, gpus: GPU_OPTIONS, managedGPUs, defaults: DEFAULT_RUNPOD,
};
export function runpodSettings(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const {
    gpuIds = MODEL_GPUS[RUNPOD_MODEL].gpuIds,
    workersMin = DEFAULT_RUNPOD.workersMin,
    workersMax = DEFAULT_RUNPOD.workersMax,
    idleTimeout = DEFAULT_RUNPOD.idleTimeout,
  } = input;
  if (!managedGPUs.includes(gpuIds) || ![workersMin, workersMax, idleTimeout].every(Number.isSafeInteger)
    || workersMin < 0 || workersMax < 1 || workersMin > workersMax
    || idleTimeout < 1 || idleTimeout > 3600) return null;
  return { gpuIds, workersMin, workersMax, idleTimeout };
}
// The image and Hub release below are the paired values for worker-vllm v2.32.2.
export const VLLM_IMAGE =
  "registry.runpod.net/runpod-workers-worker-vllm-main-dockerfile_661828648_hub:61e9ee75d";

export function endpointSpec(name, settings = runpodSettings()) {
  return {
    name,
    hubReleaseId: "cmx6gry6f00a708lbetmm5azj",
    template: {
      name: name + "-vllm",
      imageName: VLLM_IMAGE,
      containerDiskInGb: 50,
      dockerArgs: "",
      env: [
        { key: "MODEL_NAME", value: RUNPOD_MODEL },
        { key: "OPENAI_SERVED_MODEL_NAME_OVERRIDE", value: RUNPOD_MODEL },
        { key: "MAX_MODEL_LEN", value: "24576" },
        { key: "HF_HUB_CACHE", value: "/runpod-volume/huggingface-cache/hub" },
        { key: "HF_HUB_OFFLINE", value: "1" },
      ],
    },
    modelReferences: ["https://huggingface.co/" + RUNPOD_MODEL + ":main"],
    ...settings,
    gpuCount: 1,
    minCudaVersion: "13.0",
    flashBootType: "FLASHBOOT",
    scalerType: "QUEUE_DELAY",
    scalerValue: 4,
    executionTimeoutMs: 300000,
  };
}
export async function api(url, token, method = "GET", body) {
  const form = body instanceof FormData;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body && !form ? { "Content-Type": "application/json" } : {}),
    },
    body: form ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(new URL(url).hostname + " HTTP " + res.status);
  const payload = await res.text();
  const json = payload ? JSON.parse(payload) : null;
  if (json?.success === false) throw new Error("Cloudflare API 拒绝操作");
  return json?.success === true ? json.result : json;
}
export const publicJob = (j) => ({
  id: j.id,
  phase: j.phase,
  endpoint: j.endpoint,
  model: j.model ?? RUNPOD_MODEL,
  externalEndpoint: !!j.model,
  needsEndpoint: !!j.started_create && !j.endpoint && ["key", "error"].includes(j.phase),
  name: j.name,
  url: j.url,
  message: j.message,
  expires: j.expires,
});
