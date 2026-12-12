export const RUNPOD_MODEL = "Qwen/Qwen2.5-3B-Instruct";
export const MODEL_GPUS = {
  "OpenUncensored/Ergo-Uncensored": { gpuIds: "B300", gpuCount: 4 },
  "MoonMath-ai/DeepSeek-V4.1-Flash-1017-uncensored": { gpuIds: "B300", gpuCount: 4 },
  "alesha-pro/Qwen4-35B-A3B-GSQ-RCO-Uncensored-GGUF": {
    gpuIds: "ADA_48_PRO", gpuCount: 1, file: "Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00001-of-00002.gguf",
    unavailable: "此模型需要手动配置共享 GGUF 分片",
  },
  "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF": {
    gpuIds: "AMPERE_80", gpuCount: 1, runtime: "llama-cpp-qwen4",
    file: "v2/Qwen4-35B-A3B-Uncensored-Heretic-v2-UD-Q4_K_XL-00001-of-00002.gguf",
    thinkingBudget: 1024,
  },
  "AtomicChat/DeepSeek-V4.1-Flash-1017-Uncensored-GSQ-RCO-GGUF": { gpuIds: "BLACKWELL_180", gpuCount: 2, file: "DeepSeek-V4.1-Flash-1017-GSQ-RCO-IQ2_XS-00001-of-00004.gguf" },
  "0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF": { gpuIds: "ADA_48_PRO", gpuCount: 1, file: "Qwen3.8-27B-Heretic-Q4_K_M.gguf" },
  "AtomicChat/Ternary-Bonsai-2.5-27B-Uncensored-GGUF": {
    gpuIds: "ADA_24", gpuCount: 1, file: "Ternary-Bonsai-2.5-27B-Uncensored-PTQ1_0.gguf",
    unavailable: "此模型需要支持 PTQ1_0 的 PrismML 运行时",
  },
  "alesha-pro/Qwen4-35B-A3B-Uncensored-GGUF": {
    gpuIds: "AMPERE_80", gpuCount: 1, file: "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf",
    unavailable: "此模型需要 Strata 运行时和独立控制向量",
  },
  [RUNPOD_MODEL]: { gpuIds: "ADA_24", gpuCount: 1 },
};
export const GPU_OPTIONS = {
  ADA_24: { label: "RTX 4090 · 24 GB", hourly: 1.116 },
  ADA_48_PRO: { label: "L40 / L40S / RTX 6000 Ada · 48 GB", hourly: 1.908 },
  AMPERE_80: { label: "A100 · 80 GB", hourly: 2.736 },
  BLACKWELL_180: { label: "B200 · 180 GB", hourly: 8.64 },
  B300: { label: "B300 · 288 GB", hourly: null },
};
export const DEFAULT_RUNPOD = { workersMin: 0, workersMax: 1, idleTimeout: 60 };
const managedGPUs = Object.keys(GPU_OPTIONS);
export const RUNPOD_OPTIONS = {
  models: Object.fromEntries(Object.entries(MODEL_GPUS).filter(([, model]) => !model.unavailable)),
  gpus: GPU_OPTIONS, managedGPUs, defaults: DEFAULT_RUNPOD,
};

export const WORKERS_AI_MODELS = {
  "meta-llama/Llama-3.1-8B-Instruct": "@cf/meta/llama-3.1-8b-instruct",
  "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B": "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
};
