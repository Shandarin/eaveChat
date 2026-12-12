import { z } from "zod";
import { MODEL_GPUS, WORKERS_AI_MODELS } from "./runpod-catalog.mjs";
import {
  api, hash, keySchema, knownRunpodImage, managedEndpoint, publicJob, randomKey,
  rp, RUNPOD_MODEL, RUNPOD_OPTIONS, runpodSettings, seal, validKey,
} from "./core.mjs";
import { find, run, secrets } from "./job-store.mjs";
export { Install } from "./workflow.mjs";

const auth = (r) =>
  (r.headers.get("Authorization") || "").replace(/^Bearer /, "");
const providerModels = {
  runpod: z.enum(Object.keys(RUNPOD_OPTIONS.models)),
  "workers-ai": z.enum(Object.keys(WORKERS_AI_MODELS)),
};
const credential = z.string().min(8).max(512);
const optionalCredential = credential.or(z.literal("")).optional();
const cloudToken = z.string().min(8).max(8192);
const deploymentKeys = z.object({ cf: cloudToken, rp: credential });
const createInput = deploymentKeys.extend({
  provider: z.enum(Object.keys(providerModels)).default("runpod"),
  account: z.string().regex(/^[a-f0-9]{32}$/),
  ownerHash: keySchema,
  inference: optionalCredential,
  model: z.string().default(RUNPOD_MODEL),
  runpod: z.unknown().optional(),
  endpoint: z.string().optional(),
});
const actionInput = z.object({
  cf: cloudToken.or(z.literal("")).optional(),
  rp: optionalCredential,
  inference: optionalCredential,
  endpoint: z.string().optional(),
  model: z.string().optional(),
  runpod: z.unknown().optional(),
  confirm: z.string().optional(),
});
const endpointID = z.string().regex(/^[a-zA-Z0-9_-]{3,100}$/);
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const stages = { creating: "create", publishing: "publish", cleaning: "cleanup" };
async function launch(env, j, check = false) {
  const stage = stages[j.phase];
  if (!stage) return;
  const id = j.id + "-" + j.attempt;
  if (check) {
    try {
      const { status } = await (await env.INSTALL.get(id)).status();
      if (["errored", "terminated"].includes(status)) {
        await run(env,
          "UPDATE jobs SET phase='error',message='部署任务已中断，可以继续部署或清理' WHERE id=? AND attempt=? AND phase=?",
          j.id, j.attempt, j.phase);
      }
      return;
    } catch {
      // Creating with the same ID also covers an unavailable status response.
    }
  }
  try {
    await env.INSTALL.create({ id, params: { id: j.id, stage } });
  } catch {
    // Keep the attempt so a retry can reconcile missing or already-created instances.
  }
}
async function handle(req, env) {
  const u = new URL(req.url);
  if (u.pathname === "/jobs/models" && req.method === "GET")
    return json({ defaultModel: RUNPOD_MODEL, externalModels: [], directModels:Object.keys(WORKERS_AI_MODELS), runpod: RUNPOD_OPTIONS });
  const native = !req.headers.has("Origin") && req.headers.get("X-EaveChat-Client") === "ios";
  if (req.method === "POST" && !native && req.headers.get("Origin") !== u.origin)
    return json({ error: "来源无效" }, 403);
  if (
    req.method === "POST" &&
    !req.headers.get("content-type")?.startsWith("application/json")
  )
    return json({ error: "需要 JSON" }, 415);
  if (Number(req.headers.get("content-length")) > 16384)
    return json({ error: "表单过大" }, 413);
  const read = async () => {
    const t = await req.text();
    if (t.length > 16384) throw new Error("invalid");
    return JSON.parse(t);
  };
  if (u.pathname === "/jobs" && req.method === "POST") {
    const input = createInput.safeParse(await read());
    if (!input.success || !validKey(auth(req))) {
      const field = input.error?.issues[0].path[0];
      if (field === "provider") return json({ error: "未知供应商" }, 400);
      if (field === "model") return json({ error: "请选择列表中的模型" }, 400);
      return json({ error: "请检查凭据和账户 ID" }, 400);
    }
    const b = input.data;
    const { provider, model } = b;
    const id = (await hash("job/" + auth(req))).slice(0, 32),
      name = "eave-" + id.slice(0, 16);
    const before = await find(env, id);
    if (before) {
      await launch(env, before, true);
      return json(publicJob(await find(env, id)));
    }
    if (provider === "runpod" && Object.hasOwn(MODEL_GPUS, model) && MODEL_GPUS[model].unavailable)
      return json({ error: MODEL_GPUS[model].unavailable }, 400);
    if (!providerModels[provider].safeParse(model).success)
      return json({ error: "请选择列表中的模型" }, 400);
    const external = provider !== "runpod";
    if (external && b.runpod !== undefined) return json({ error: "此端点不支持调整算力" }, 400);
    const settings = external ? null : runpodSettings(b.runpod, model);
    if (!external && !settings)
      return json({ error: "请检查 GPU、Worker 数量及空闲超时设置" }, 400);
    if (b.endpoint) return json({error:"新部署不接受已有端点"},400);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.NEW_INSTALLS.limit({ key: ip });
    if (!success) return json({ error: "部署提交过于频繁，请稍后再试" }, 429);
    const expires = Date.now() + 3600000;
    const box = await seal(env.VAULT_KEY, id, {
      cf: b.cf,
      rp: b.rp,
      inference: b.inference || undefined,
      verify: randomKey(),
    });
    const ins = await run(
      env,
      "INSERT INTO jobs(id,access_hash,owner_hash,account,name,phase,envelope,expires,model,endpoint,runpod_settings,provider) VALUES(?,?,?,?,?,'creating',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
      id,
      await hash(auth(req)),
      b.ownerHash,
      b.account,
      name,
      box,
      expires,
      model === RUNPOD_MODEL ? null : model,
      external ? b.account : null,
      settings ? JSON.stringify(settings) : null,
      provider,
    );
    if (ins.meta.changes) await launch(env, { id, phase: "creating", attempt: 0 });
    return json(publicJob(await find(env, id)), ins.meta.changes ? 201 : 200);
  }
  const match = u.pathname.match(
    /^\/jobs\/([a-f0-9]{32})(?:\/(advance|cleanup|upgrade))?$/,
  );
  if (!match || !validKey(auth(req))) return json({ error: "未找到任务" }, 404);
  const j = await find(env, match[1]);
  if (j && req.method === "GET" && !match[2] &&
      auth(req) === await hash("progress/" + j.access_hash))
    return json(publicJob(j));
  if (!j || j.access_hash !== (await hash(auth(req))))
    return json({ error: "未找到任务" }, 404);
  if (req.method === "GET" && !match[2]) {
    if (!stages[j.phase]) return json(publicJob(j));
    await launch(env, j, true);
    return json(publicJob(await find(env, j.id)));
  }
  if (
    req.method !== "POST" ||
    !["advance", "cleanup", "upgrade"].includes(match[2]) ||
    (match[2] === "upgrade" ? j.phase !== "ready" : !["key", "error"].includes(j.phase))
  )
    return json({ error: "当前步骤不可提交" }, 409);
  const input = actionInput.safeParse(await read());
  if (!input.success) {
    if (input.error.issues.some(issue => issue.path[0] === "inference"))
      return json({ error: "请检查 Runpod 独立推理 Key" }, 400);
    return json({ error: "请求未完成，请核对凭据、授权和任务状态" }, 400);
  }
  const b = input.data;
  if (match[2] === "upgrade" && j.provider === "runpod" && !b.inference)
    return json({ error: "请输入端点专用推理 Key" }, 400);
  const k =
    j.envelope && j.expires > Date.now()
      ? await secrets(env, j)
      : {};
  const previousInference = k.inference ?? k.rp;
  if (b.cf) k.cf = b.cf;
  if (b.rp) k.rp = b.rp;
  const cloudOnlyCleanup = match[2] === "cleanup" && !managedEndpoint(j);
  if (!(cloudOnlyCleanup ? cloudToken.safeParse(k.cf) : deploymentKeys.safeParse(k)).success)
    return json({ error: "部署凭据已过期，请重新输入" }, 400);
  let endpoint = j.endpoint;
  let model = j.model;
  if (match[2] === "upgrade" && b.runpod !== undefined) {
    if (!managedEndpoint(j)) return json({error:"此端点不支持调整算力"},400);
    const scale = runpodSettings(b.runpod,model ?? RUNPOD_MODEL);
    if (!scale) return json({error:"算力配置无效"},400);
    if (JSON.stringify(scale) !== JSON.stringify(publicJob(j).runpodSettings)) k.scale = scale;
  }
  if (match[2] === "upgrade" && b.model && b.model !== model) {
    if (j.provider !== "workers-ai" || !providerModels["workers-ai"].safeParse(b.model).success) return json({error:"模型不受支持"},400);
    model = b.model;
  }
  if (!endpoint && j.started_create && !b.endpoint)
    return json(
      {
        error:
          "创建结果待核实，请按实例名称在 Runpod 查找并填写端点 ID；若确认未创建，请新建部署。",
      },
      409,
    );
  if (!endpoint && b.endpoint) {
    if (!endpointID.safeParse(b.endpoint).success)
      return json({ error: "端点 ID 无效" }, 400);
    const item = await api(rp + "/" + b.endpoint, k.rp);
    if (
      item.id !== b.endpoint ||
      item.name !== j.name ||
      (!knownRunpodImage(item.image) && !(env.GPU_IMAGE && item.image === env.GPU_IMAGE))
    )
      return json({ error: "端点与本次部署不匹配" }, 400);
    endpoint = item.id;
  }
  if (match[2] === "cleanup") {
    if (b.confirm !== j.name)
      return json({ error: "请输入完整实例名称确认删除" }, 400);
    const attempt = j.attempt + 1;
    const change = await run(
      env,
      "UPDATE jobs SET phase='cleaning',attempt=?,endpoint=?,expires=?,envelope=? WHERE id=? AND attempt=? AND phase=?",
      attempt,
      endpoint,
      Date.now() + 3600000,
      await seal(env.VAULT_KEY, j.id, k),
      j.id,
      j.attempt,
      j.phase,
    );
    if (change.meta.changes) await launch(env, { ...j, phase: "cleaning", attempt });
    return json(publicJob(await find(env, j.id)));
  }
  if (b.inference) k.inference = b.inference;
  if ((k.inference ?? k.rp) !== previousInference)
    delete k.pendingProbe;
  // A stale Worker must not authorize the probe for a newly uploaded script.
  if (!k.pendingProbe) k.verify = randomKey();
  const phase = endpoint && j.url ? "publishing" : "creating",
    attempt = j.attempt + 1;
  const change = await run(
    env,
    "UPDATE jobs SET uploaded=CASE WHEN phase='ready' THEN 1 ELSE uploaded END,phase=?,attempt=?,model=?,endpoint=?,expires=?,envelope=?,message='' WHERE id=? AND attempt=? AND phase=?",
    phase,
    attempt,
    model,
    endpoint,
    Date.now() + 3600000,
    await seal(env.VAULT_KEY, j.id, k),
    j.id,
    j.attempt,
    j.phase,
  );
  if (change.meta.changes) await launch(env, { ...j, phase, attempt });
  return json(publicJob(await find(env, j.id)));
}
export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (error) {
      if (/\b(?:table jobs has no column named|no such column:) (?:model|runpod_settings|provider)\b/i.test(String(error?.message)))
        return json({ error: "部署服务的数据库尚未完成迁移，请联系管理员" }, 503);
      return json({ error: "请求未完成，请核对凭据、授权和任务状态" }, 400);
    }
  },
  async scheduled(_, env) {
    await run(
      env,
      "UPDATE jobs SET envelope=NULL WHERE envelope IS NOT NULL AND expires<=?",
      Date.now(),
    );
  },
};
