import { z } from "zod";
import { terminalRunpodStatuses, visibleReplyError } from "../chat/errors.mjs";
import { MODEL_GPUS, RUNPOD_MODEL, RUNPOD_OPTIONS } from "./runpod-catalog.mjs";
export { RUNPOD_MODEL, RUNPOD_OPTIONS } from "./runpod-catalog.mjs";

export const rp = "https://api.runpod.io/v2/serverless";
const enc = new TextEncoder();
const hex = (a) =>
  Array.from(a, (x) => x.toString(16).padStart(2, "0")).join("");
export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async (value) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
export const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
export const validKey = (s) => keySchema.safeParse(s).success;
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
const runpodSchema = z.object({
  gpuIds: z.enum(RUNPOD_OPTIONS.managedGPUs),
  workersMin: z.int().nonnegative().default(RUNPOD_OPTIONS.defaults.workersMin),
  workersMax: z.int().positive().default(RUNPOD_OPTIONS.defaults.workersMax),
  idleTimeout: z.int().min(1).max(3600).default(RUNPOD_OPTIONS.defaults.idleTimeout),
}).refine(settings => settings.workersMin <= settings.workersMax);

export function runpodSettings(input = {}, model = RUNPOD_MODEL) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const result = runpodSchema.safeParse({ gpuIds: MODEL_GPUS[model]?.gpuIds, ...input });
  return result.success ? result.data : null;
}
export const VLLM_IMAGE =
  "registry.runpod.net/runpod-workers-worker-vllm-main-dockerfile_661828648_hub:61e9ee75d";
const runtimes = {
  vllm: { imageName: VLLM_IMAGE, hubReleaseId: "cmx6gry6f00a708lbetmm5azj", minCudaVersion: "13.0" },
  "llama-cpp": {
    imageName: "registry.runpod.net/eniewold-llama-cpp-runpod-master-dockerfile:0365854c9",
    hubReleaseId: "cmvf46hwl00a507jvhxa1eiac",
    minCudaVersion: "12.8",
  },
  // Hub's listed b11723 predates Qwen4 tokenizer support.
  "llama-cpp-qwen4": {
    imageName: "registry.runpod.net/eniewold-llama-cpp-runpod-master-dockerfile_1350389344_hub:5950e2a5c",
    hubReleaseId: "cmxdgl22y00ah07l9579k9e66",
    minCudaVersion: "12.8",
  },
};

export const knownRunpodImage = image => Object.values(runtimes).some(runtime => runtime.imageName === image);
export const managedEndpoint = job => !job.model || (job.provider === "runpod" && !!job.runpod_settings);

export function endpointSpec(name, settings = runpodSettings(), model = RUNPOD_MODEL) {
  const { file, gpuCount, runtime = file ? "llama-cpp" : "vllm" } = MODEL_GPUS[model];
  const { imageName, hubReleaseId, minCudaVersion } = runtimes[runtime];
  return {
    name,
    hubReleaseId,
    template: {
      name: name + "-vllm",
      imageName,
      containerDiskInGb: file ? (gpuCount > 1 ? 400 : 100) : 50,
      dockerArgs: "",
      env: file ? [
        { key: "LLAMA_ARG_HF_REPO", value: model },
        { key: "LLAMA_ARG_HF_FILE", value: file },
        { key: "LLAMA_ARG_ALIAS", value: model },
        { key: "LLAMA_ARG_CTX_SIZE", value: "8192" },
        { key: "LLAMA_ARG_N_PARALLEL", value: "1" },
      ] : [
        { key: "MODEL_NAME", value: model },
        { key: "OPENAI_SERVED_MODEL_NAME_OVERRIDE", value: model },
        ...(gpuCount > 1 ? [{key:"TENSOR_PARALLEL_SIZE",value:String(gpuCount)}] : []),
        { key: "MAX_MODEL_LEN", value: "24576" },
        { key: "HF_HUB_CACHE", value: "/runpod-volume/huggingface-cache/hub" },
        { key: "HF_HUB_OFFLINE", value: "1" },
      ],
    },
    ...(file ? {} : {modelReferences: ["https://huggingface.co/" + model + ":main"]}),
    ...settings,
    gpuCount,
    minCudaVersion,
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
// Existing D1 rows and native clients keep their readable message.
function verificationError(message) {
  const match = message?.match(/^Runpod 验证任务 (\w+)。(.*)$/);
  if (match && terminalRunpodStatuses.has(match[1]))
    return { code: "runpod_verification", status: match[1], detail: visibleReplyError(match[2]) };
}

export const publicJob = (j) => ({
  id: j.id,
  phase: j.phase,
  endpoint: j.provider === "workers-ai" ? null : j.endpoint,
  model: j.model ?? RUNPOD_MODEL,
  runpodSettings: !managedEndpoint(j) ? null : j.runpod_settings ? JSON.parse(j.runpod_settings) : runpodSettings(),
  provider: j.provider || "runpod",
  externalEndpoint: !managedEndpoint(j),
  needsEndpoint: !!j.started_create && !j.endpoint && ["key", "error"].includes(j.phase),
  name: j.name,
  url: j.url,
  message: j.message,
  failure: verificationError(j.message),
  expires: j.expires,
});
