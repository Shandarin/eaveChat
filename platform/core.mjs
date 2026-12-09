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
export function endpointSpec(name, image) {
  if (!/^[\w./:-]+@sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("平台尚未配置发布镜像摘要");
  return {
    name,
    image,
    type: "QUEUE",
    disk: 32,
    gpu: { pools: ["ADA_24"], count: 1 },
    workers: { min: 0, max: 1, idleTimeout: 10 },
    scaling: { type: "QUEUE_DELAY", queueDelay: 4 },
    timeout: 300000,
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
  name: j.name,
  url: j.url,
  message: j.message,
  expires: j.expires,
});
