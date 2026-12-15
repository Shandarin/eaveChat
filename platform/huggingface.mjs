// Keep public model IDs stable across upstream renames. GGUF hashes are ordered by shard.
export const pins = {
  "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF": {
    repo: "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v3-GGUF",
    revision: "a31d2884817f3a887bf3df014d9ac4106a287b18",
    hashes: [
      "813130b3bc4ced01bb48cd3957d357d50d9c8643c1d0eb450013bc221cd59c26",
      "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
    ],
  },
  "AtomicChat/DeepSeek-V4.1-Flash-1017-Uncensored-GSQ-RCO-GGUF": {
    revision: "15a1bbebf3dfdd2213ea889c748c2f245e812e3c",
    hashes: [
      "4c65307992ab586c527ca1f6f64062aa96a33b23c02b7fed103f45f75e854798",
      "933461a974fcccee741bf2f9798201e72ab4aa3f8a952be56f849896ca6ea30e",
      "bbf91fa346a85ebaf32dd4fd5c456b534d780d381e54f46ac90783a481373240",
      "18305a5afbf8087e1f88a9f2978cc74650357f482629d346349ed374cb7c8451",
    ],
  },
  "0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF": {
    revision: "ab8d7bd81d03117501e4da60cccdff4c80f0eea0",
    hashes: ["5ae89d6720ba0a27f643e6fbb0d1b557870d17aeff23156e5981e863ec16985c"],
  },
  "OpenUncensored/Ergo-Uncensored": { revision: "08f6ad674ad89958c5145822ac13c776da0a968e" },
  "MoonMath-ai/DeepSeek-V4.1-Flash-1017-uncensored": { revision: "2d64120eee6db1904a2394cd158d1d9470a42e10" },
  "Qwen/Qwen2.5-3B-Instruct": { revision: "aa8e72537993ba99e69dfaafa59ed015b17504d1" },
};

function completeSet(files, first, hashes) {
  const split = first.match(/-00001-of-(\d{5})\.(gguf|safetensors)$/);
  const count = Number(split?.[1]);
  if (!count || count > files.size || (hashes && hashes.length !== count)) return false;
  for (let i = 1; i <= count; i++) {
    const path = first.slice(0, -split[0].length) + `-${String(i).padStart(5, "0")}-of-${split[1]}.${split[2]}`;
    if (!files.has(path) || (hashes && files.get(path) !== hashes[i - 1])) return false;
  }
  return true;
}

class ModelIssue extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function ggufPath(files, hashes, preferred) {
  if (files.get(preferred) === hashes[0] && (hashes.length === 1 || completeSet(files, preferred, hashes)))
    return preferred;
  for (const [path, digest] of files) {
    if (digest !== hashes[0] || !path.endsWith(".gguf") ||
        !path.split("/").every(part => /^[\w-][\w.-]*$/.test(part))) continue;
    if (hashes.length === 1 && !/-\d{5}-of-\d{5}\.gguf$/.test(path)) return path;
    if (completeSet(files, path, hashes)) return path;
  }
  throw new ModelIssue("weights", "Hugging Face 模型分片缺失或权重已变化，已停止创建端点。");
}

export async function resolveModel(model, source = pins[model]) {
  const { repo = model, revision, hashes } = source;
  const base = "https://huggingface.co/api/models/" + repo;
  const read = async url => {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(12000) });
    } catch {
      throw new Error("无法连接 Hugging Face，请稍后重试。");
    }
  };
  let response = await read(base + "/revision/" + revision + "?blobs=true");
  // Only GGUF can be recovered from another commit by verifying every weight.
  const recover = response.status === 404 && !!hashes;
  if (recover) response = await read(base + "?blobs=true");
  if (response.status === 404)
    throw new ModelIssue("missing", "Hugging Face 找不到此模型或版本。请检查模型来源，或选择其他模型。");
  if ([401,403].includes(response.status))
    throw new ModelIssue("restricted", "Hugging Face 模型访问受限。请选择公开且可下载的模型。");
  if (!response.ok) throw new ModelIssue("unknown", "Hugging Face 模型预检失败 HTTP " + response.status);
  const info = await response.json().catch(() => null);
  if (info?.gated || info?.private)
    throw new ModelIssue("restricted", "Hugging Face 模型访问受限。请选择公开且可下载的模型。");
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(info?.id) || !/^[a-f0-9]{40}$/.test(info.sha) ||
      (!recover && info.sha !== revision) || !Array.isArray(info.siblings))
    throw new Error("Hugging Face 未返回公开的指定模型版本。");
  const files = new Map(info.siblings.map(f => [f.rfilename, f.lfs?.sha256]));
  if (hashes) return { repo: info.id, revision: info.sha, file: ggufPath(files, hashes, source.file), hashes };
  const first = [...files.keys()].find(name => /^model-00001-of-\d{5}\.safetensors$/.test(name));
  if (!files.has("config.json") || !first || !completeSet(files, first))
    throw new ModelIssue("weights", "Hugging Face 模型配置或权重分片缺失。");
  return { repo: info.id, revision };
}

export async function checkSource(source) {
  try {
    const next = await resolveModel(source.repo, source);
    const moved = next.repo !== source.repo || next.revision !== source.revision || next.file !== source.file;
    return { status: moved ? "moved" : "ok", checked: Date.now() };
  } catch (error) {
    return { status: error instanceof ModelIssue ? error.status : "unknown", checked: Date.now() };
  }
}
