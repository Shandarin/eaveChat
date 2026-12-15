import { z } from "zod";
import { MODEL_GPUS, WORKERS_AI_MODELS } from "./runpod-catalog.mjs";
import { MODAL_OPTIONS, modalAdmin, modalEndpoint, modalModel, modalModels, modalToken } from "./modal.mjs";
import { modalBills, modalConfigured, modalState } from "./modal-deploy.mjs";
import {
  api, canForgetCredentials, hash, keySchema, knownRunpodImage, managedEndpoint, publicJob, randomKey,
  rp, RUNPOD_MODEL, RUNPOD_OPTIONS, computeSettings, seal, unseal, validKey, verificationError,
} from "./core.mjs";
import { failJob, find, run, secrets } from "./job-store.mjs";
import { accountUsage } from "./usage.mjs";
import { refreshModels } from "./model-health.mjs";
export { Install } from "./workflow.mjs";

const auth = (r) =>
  (r.headers.get("Authorization") || "").replace(/^Bearer /, "");
const providerModels = {
  runpod: z.enum(Object.keys(RUNPOD_OPTIONS.models)),
  "workers-ai": z.enum(Object.keys(WORKERS_AI_MODELS)),
  modal: z.string().regex(modalModel),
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
  model: z.string().optional(),
  runpod: z.unknown().optional(),
  compute: z.unknown().optional(),
  saveCredentials: z.boolean().optional(),
  endpoint: z.string().optional(),
});
const actionInput = z.object({
  cf: cloudToken.or(z.literal("")).optional(),
  rp: optionalCredential,
  inference: optionalCredential,
  endpoint: z.string().optional(),
  model: z.string().optional(),
  runpod: z.unknown().optional(),
  compute: z.unknown().optional(),
  confirm: z.string().optional(),
});
const endpointID = z.string().regex(/^[a-zA-Z0-9_-]{3,100}$/);
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function modalError(endpoint, model, token, inference) {
  if (!modalEndpoint.test(endpoint) || !providerModels.modal.safeParse(model).success)
    return json({ error: "请检查 Modal 服务地址和模型 ID" }, 400);
  if (inference || !modalToken.test(token))
    return json({ error: "请填写格式为 wk-….ws-… 的 Modal Proxy Token" }, 400);
}

// Older clients omit the recommended GPU count. A form round trip must not invalidate a live probe.
function sameCompute(a, b, defaults) {
  if (!a || !b) return a === b;
  return (a.gpuCount ?? defaults?.gpuCount) === (b.gpuCount ?? defaults?.gpuCount) &&
    ["gpuIds","workersMin","workersMax","idleTimeout"].every(key => a[key] === b[key]);
}

const stages = { creating: "create", publishing: "publish", cleaning: "cleanup" };
async function launch(env, j, check = false) {
  const stage = stages[j.phase];
  if (!stage) return;
  const id = j.id + "-" + j.attempt;
  if (check) {
    try {
      const { status } = await (await env.INSTALL.get(id)).status();
      if (["errored", "terminated"].includes(status)) {
        await failJob(env, j.id, j.attempt, stage === "cleanup"
          ? "清理已中断，请继续清理。" : "部署任务已中断，可以继续部署或清理");
      }
      return;
    } catch {
      // Creating with the same ID also covers an unavailable status response.
    }
  }
  try {
    await env.INSTALL.create({ id, params: { id: j.id, stage, attempt:j.attempt } });
  } catch {
    // Keep the attempt so a retry can reconcile missing or already-created instances.
  }
}
async function handle(req, env) {
  const u = new URL(req.url);
  if (u.pathname === "/jobs/models" && req.method === "GET")
    return json({ defaultModel: RUNPOD_MODEL, externalModels: [], directModels:Object.keys(WORKERS_AI_MODELS),
      runpod: RUNPOD_OPTIONS, modal: true, modalOptions: modalConfigured(env) ? MODAL_OPTIONS : null,
      modalModels: modalConfigured(env) ? modalModels : [] });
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
  if (u.pathname === "/jobs/usage" && ["POST", "GET"].includes(req.method)) {
    if (req.method === "POST" && req.headers.get("Origin") !== u.origin) return json({},403);
    return await accountUsage(req, env, req.method === "POST" ? await read() : null, json);
  }
  if (u.pathname === "/jobs" && req.method === "POST") {
    const input = createInput.safeParse(await read());
    if (!input.success || !validKey(auth(req))) {
      const field = input.error?.issues[0].path[0];
      if (field === "provider") return json({ error: "未知供应商" }, 400);
      if (field === "model") return json({ error: "请选择列表中的模型" }, 400);
      return json({ error: "请检查凭据和账户 ID" }, 400);
    }
    const b = input.data;
    const { provider, model = provider === "runpod" ? RUNPOD_MODEL : undefined } = b;
    const id = (await hash("job/" + auth(req))).slice(0, 32),
      name = "eave-" + id.slice(0, 16);
    if (provider === "runpod" && Object.hasOwn(MODEL_GPUS, model) && MODEL_GPUS[model].unavailable)
      return json({ error: MODEL_GPUS[model].unavailable }, 400);
    const autoModal = provider === "modal" && !b.endpoint;
    if (autoModal) {
      if (!modalModels.includes(model)) return json({error:"请选择列表中的模型"},400);
      if (!modalAdmin.test(b.rp) || b.inference)
        return json({error:"请填写格式为 ak-….as-… 的 Modal 管理凭据"},400);
    } else if (provider === "modal") {
      const error = modalError(b.endpoint, model, b.rp, b.inference);
      if (error) return error;
    } else if (!providerModels[provider].safeParse(model).success)
      return json({ error: "请选择列表中的模型" }, 400);
    const catalog = autoModal ? MODAL_OPTIONS : provider === "runpod" ? RUNPOD_OPTIONS : null;
    if ((provider !== "runpod" && b.runpod !== undefined) || (!autoModal && b.compute !== undefined))
      return json({ error: "此端点不支持调整算力" }, 400);
    const settings = catalog && computeSettings(autoModal ? b.compute : b.runpod, model, catalog);
    if (catalog && !settings)
      return json({ error: "请检查 GPU、Worker 数量及空闲超时设置" }, 400);
    if (provider !== "modal" && b.endpoint) return json({error:"新部署不接受已有端点"},400);
    const endpoint = b.endpoint ? new URL(b.endpoint).origin : provider === "workers-ai" ? b.account : null;
    const resume = async existing => {
      const job = publicJob(existing);
      if (job.provider !== provider || job.model !== model || existing.account !== b.account ||
          existing.owner_hash !== b.ownerHash || job.managedModal !== autoModal ||
          (b.endpoint && job.endpoint !== endpoint) ||
          (provider === "runpod" && job.savedCredentials !== !!b.saveCredentials) ||
          !sameCompute(job.pendingCompute ?? job.computeSettings ?? job.runpodSettings, settings, catalog?.models[model])) {
        return json({error:"已有部署与本次配置不同。请恢复原任务或另建部署。",
          existing:{id, name:job.name, provider:job.provider, model:job.model}},409);
      }
      await launch(env, existing, true);
      return json(publicJob(await find(env, id)));
    };
    const before = await find(env, id);
    if (before) return resume(before);
    if (autoModal && !modalConfigured(env)) return json({error:"Modal 自动部署服务尚未配置"}, 503);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.NEW_INSTALLS.limit({ key: ip });
    if (!success) return json({ error: "部署提交过于频繁，请稍后再试" }, 429);
    const expires = Date.now() + 3600000;
    const box = await seal(env.VAULT_KEY, id, {
      cf: b.cf,
      rp: autoModal ? undefined : b.rp,
      inference: b.inference || undefined,
      verify: randomKey(),
    });
    const ins = await run(
      env,
      "INSERT INTO jobs(id,access_hash,owner_hash,account,name,phase,envelope,expires,model,endpoint,runpod_settings,provider,modal_state,runpod_keys,pending_compute) VALUES(?,?,?,?,?,'creating',?,?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING",
      id,
      await hash(auth(req)),
      b.ownerHash,
      b.account,
      name,
      box,
      expires,
      provider === "runpod" && model === RUNPOD_MODEL ? null : model,
      endpoint,
      settings ? JSON.stringify(settings) : null,
      provider,
      autoModal ? await seal(env.VAULT_KEY, "modal/" + id, {
        billingUrl: u.origin + "/jobs/" + id + "/billing",
        token: b.rp, name: "eave-" + randomKey().slice(0, 24), proxyName: "eave-" + randomKey().slice(0, 24),
      }) : null,
      provider === "runpod" && b.saveCredentials ? await seal(env.VAULT_KEY, "runpod/" + id,
        {rp:b.rp, inference:b.inference || undefined}) : null,
    );
    if (!ins.meta.changes) return resume(await find(env, id));
    await launch(env, { id, phase: "creating", attempt: 0 });
    return json(publicJob(await find(env, id)), 201);
  }
  const match = u.pathname.match(
    /^\/jobs\/([a-f0-9]{32})(?:\/(advance|cleanup|upgrade|billing|forget-credentials))?$/,
  );
  if (!match || !validKey(auth(req))) return json({ error: "未找到任务" }, 404);
  const j = await find(env, match[1]);
  if (match[2] === "billing") {
    if (!j?.modal_state || j.phase !== "ready" || req.method !== "GET" ||
        auth(req) !== await hash("usage/" + j.access_hash)) return json({},404);
    return json((await modalBills(env, [j])).get(j.id) ?? {});
  }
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
  if (match[2] === "forget-credentials") {
    if (req.method !== "POST" || !canForgetCredentials(j))
      return json({ error: "当前步骤不可提交" }, 409);
    const body = await read();
    if (body?.confirm !== j.name || body.noEndpoint !== true || body.endpoint)
      return json({error:"请核实 Runpod 未创建端点，并输入完整实例名称。"},400);
    // No cloud calls here. Never claim to have deleted a resource we could not identify.
    const change = await run(env, `UPDATE jobs SET phase='forgotten',attempt=attempt+1,
      envelope=NULL,runpod_keys=NULL,expires=0,message=''
      WHERE id=? AND phase=? AND attempt=? AND endpoint IS NULL AND uploaded=0`,
      j.id,j.phase,j.attempt);
    if (!change.meta.changes) return json({error:"当前步骤不可提交"},409);
    return json(publicJob(await find(env,j.id)));
  }
  const allowed = j.phase === "cleanup_error" ? match[2] === "cleanup"
    : j.phase === "ready" ? match[2] === "upgrade" || (match[2] === "cleanup" && (j.modal_state || j.runpod_keys))
    : ["key", "error"].includes(j.phase) && ["advance", "cleanup"].includes(match[2]);
  if (req.method !== "POST" || !allowed)
    return json({ error: "当前步骤不可提交" }, 409);
  const input = actionInput.safeParse(await read());
  if (!input.success) {
    if (input.error.issues.some(issue => issue.path[0] === "inference"))
      return json({ error: "请检查 Runpod 独立推理 Key" }, 400);
    return json({ error: "请求未完成，请核对凭据、授权和任务状态" }, 400);
  }
  const b = input.data;
  if (match[2] === "upgrade" && j.provider === "runpod" && !j.runpod_keys && !b.inference)
    return json({ error: "请输入端点专用推理 Key" }, 400);
  const hasTemporaryKeys = j.envelope && j.expires > Date.now();
  const k =
    hasTemporaryKeys
      ? await secrets(env, j)
      : j.runpod_keys ? await unseal(env.VAULT_KEY, "runpod/" + j.id, j.runpod_keys) : {};
  const previousInference = k.inference ?? k.rp;
  if (b.cf) k.cf = b.cf;
  if (b.rp) {
    k.rp = b.rp;
  } else if (match[2] === "cleanup" && j.runpod_keys && hasTemporaryKeys) {
    // A failed upgrade may have left an unverified replacement in the temporary envelope.
    k.rp = (await unseal(env.VAULT_KEY, "runpod/" + j.id, j.runpod_keys)).rp;
  }
  if (j.modal_state) {
    if (b.endpoint || b.inference || b.runpod || (b.model && b.model !== j.model))
      return json({error:"自动部署的 Modal 端点与模型由部署器管理"},400);
    if (b.rp && !modalAdmin.test(b.rp))
      return json({error:"请填写格式为 ak-….as-… 的 Modal 管理凭据"},400);
    if (b.rp) delete k.modalReady;
    const pending = match[2] === "advance" && k.modalReady && k.rp;
    k.rp = b.rp || pending || (await modalState(env, j)).token;
  }
  const cloudOnlyCleanup = match[2] === "cleanup" && !managedEndpoint(j) && !j.modal_state;
  if (!(cloudOnlyCleanup ? cloudToken.safeParse(k.cf) : deploymentKeys.safeParse(k)).success)
    return json({ error: "部署凭据已过期，请重新输入" }, 400);
  let endpoint = j.endpoint;
  let model = j.model;
  if (j.pending_compute) k.scale = JSON.parse(j.pending_compute);
  if (match[2] !== "cleanup" && (b.runpod !== undefined || b.compute !== undefined)) {
    const catalog = j.modal_state && j.runpod_settings ? MODAL_OPTIONS : managedEndpoint(j) ? RUNPOD_OPTIONS : null;
    if (!j.endpoint || !catalog || (j.modal_state ? b.runpod : b.compute) !== undefined)
      return json({error:"此端点不支持调整算力"},400);
    const applied = JSON.parse(j.runpod_settings);
    const scale = computeSettings(j.modal_state ? b.compute : b.runpod,model ?? RUNPOD_MODEL,catalog,
      k.scale ?? applied);
    if (!scale) return json({error:"算力配置无效"},400);
    // A failed update may already have reached the provider, even when reverting to the old values.
    if (k.scale || !sameCompute(scale,applied,catalog.models[model ?? RUNPOD_MODEL])) k.scale = scale;
  }
  if (j.provider === "modal" && !j.modal_state && !cloudOnlyCleanup) {
    const token = b.endpoint && b.endpoint !== endpoint ? b.rp : k.rp;
    const error = modalError(b.endpoint ?? endpoint, b.model ?? model, token, b.inference);
    if (error) return error;
    endpoint = new URL(b.endpoint ?? endpoint).origin;
    model = b.model ?? model;
    if (endpoint !== j.endpoint || model !== j.model) delete k.pendingProbe;
  } else if (match[2] === "upgrade" && b.model && b.model !== model) {
    if (j.provider !== "workers-ai" || !providerModels["workers-ai"].safeParse(b.model).success) return json({error:"模型不受支持"},400);
    model = b.model;
  }
  if (!endpoint && j.started_create && !b.endpoint)
    return json(
      {
        error:
          "请按实例名称在 Runpod 查找并填写端点 ID。确认未创建端点后，可仅删除凭据。",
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
      "UPDATE jobs SET phase='cleaning',attempt=?,endpoint=?,expires=?,envelope=?,pending_compute=NULL,message='' WHERE id=? AND attempt=? AND phase=?",
      attempt,
      endpoint,
      Date.now() + 3600000,
      await seal(env.VAULT_KEY, j.id, k),
      j.id,
      j.attempt,
      j.phase,
    );
    if (!change.meta.changes) return json({error:"部署状态已变化，请查看当前状态后重试。"},409);
    await launch(env, { ...j, phase: "cleaning", attempt });
    return json(publicJob(await find(env, j.id)));
  }
  if (b.inference) k.inference = b.inference;
  if (k.scale) delete k.modalReady;
  if (k.scale || verificationError(j.message)?.code === "missing_probe" || (k.inference ?? k.rp) !== previousInference)
    delete k.pendingProbe;
  // A stale Worker must not authorize the probe for a newly uploaded script.
  if (!k.pendingProbe) k.verify = randomKey();
  const phase = endpoint && j.url ? "publishing" : "creating",
    attempt = j.attempt + 1;
  const change = await run(
    env,
    "UPDATE jobs SET uploaded=CASE WHEN phase='ready' THEN 1 ELSE uploaded END,phase=?,attempt=?,model=?,endpoint=?,expires=?,envelope=?,pending_compute=?,message='' WHERE id=? AND attempt=? AND phase=?",
    phase,
    attempt,
    model,
    endpoint,
    Date.now() + 3600000,
    await seal(env.VAULT_KEY, j.id, k),
    k.scale ? JSON.stringify(k.scale) : null,
    j.id,
    j.attempt,
    j.phase,
  );
  if (!change.meta.changes) return json({error:"部署状态已变化，请查看当前状态后重试。"},409);
  await launch(env, { ...j, phase, attempt });
  return json(publicJob(await find(env, j.id)));
}
export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (error) {
      if (/\b(?:table jobs has no column named|no such column:) (?:j\.)?(?:model|runpod_settings|provider|model_source|modal_state|runpod_keys|pending_compute)\b|no such table: (?:model_checks|usage_links)\b/i.test(String(error?.message)))
        return json({ error: "部署服务的数据库尚未完成迁移，请联系管理员" }, 503);
      return json({ error: "请求未完成，请核对凭据、授权和任务状态" }, 400);
    }
  },
  async scheduled(event, env) {
    await run(
      env,
      "UPDATE jobs SET envelope=NULL WHERE envelope IS NOT NULL AND expires<=?",
      Date.now(),
    );
    if (event.scheduledTime % (6 * 3600000) < 60000) await refreshModels(env);
  },
};
