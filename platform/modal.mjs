import { RUNPOD_OPTIONS } from "./runpod-catalog.mjs";

// Accept the service URL or the Chat Completions URL copied from Modal.
export const modalEndpoint = /^https:\/\/(?:[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.)+modal\.(?:direct|run)(?:\/v1(?:\/chat\/completions)?)?\/?$/;
export const modalModel = /^[a-zA-Z0-9][a-zA-Z0-9_.:\/\-]{0,255}$/;
export const modalToken = /^wk-[a-zA-Z0-9_\-]+\.ws-[a-zA-Z0-9_\-]+$/;
export const modalAdmin = /^ak-[a-zA-Z0-9_\-]+\.as-[a-zA-Z0-9_\-]+$/;
// USD per GPU-hour, converted from https://modal.com/pricing
const gpus = {
  L4: { label: "L4 · 24 GB", hourly: 0.7992 },
  L40S: { label: "L40S · 48 GB", hourly: 1.9512 },
  "A100-80GB": { label: "A100 · 80 GB", hourly: 2.4984 },
  H100: { label: "H100 · 80 GB", hourly: 3.9492 },
  B200: { label: "B200 · 180 GB", hourly: 6.2496 },
  B300: { label: "B300 · 288 GB", hourly: 7.0992 },
};
const gpuMap = { ADA_24:"L4", ADA_48_PRO:"L40S", AMPERE_80:"A100-80GB", BLACKWELL_180:"B200", B300:"B300" };
export const MODAL_OPTIONS = {
  models: {
    "Qwen/Qwen3.5-4B": { gpuIds:"L4", gpuCount:1 },
    "Qwen/Qwen3.6-27B-FP8": { gpuIds:"L40S", gpuCount:1 },
    "Qwen/Qwen3.8-27B": { gpuIds:"A100-80GB", gpuCount:1 },
    ...Object.fromEntries(Object.entries(RUNPOD_OPTIONS.models).map(([id, spec]) =>
      [id, {...spec, gpuIds:gpuMap[spec.gpuIds]}])),
  },
  defaults: RUNPOD_OPTIONS.defaults, gpus, managedGPUs:Object.keys(gpus), minIdle:2,
};
export const modalModels = Object.keys(MODAL_OPTIONS.models);

// Long Web Function calls return a same-origin result URL after 150 seconds.
export async function modalFetch(url, options) {
  let response = await fetch(url, {...options, redirect:"manual"});
  for (let i = 0; response.status === 303 && i < 10; i++) {
    const location = response.headers.get("Location");
    if (!location) break;
    const result = new URL(location, url);
    if (result.origin !== new URL(url).origin || result.pathname !== new URL(url).pathname) break;
    response = await fetch(result.href, {headers:options.headers, signal:options.signal, redirect:"manual"});
  }
  return response;
}
