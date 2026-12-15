import { hash, seal, unseal } from "./core.mjs";
import { run, stepJob } from "./job-store.mjs";
import { MODAL_OPTIONS, modalEndpoint, modalFetch, modalModel, modalToken } from "./modal.mjs";

export const modalConfigured = env =>
  /^https:\/\/[a-z0-9-]+\.modal\.run\/?$/.test(env.MODAL_DEPLOY_URL) &&
  modalToken.test(env.MODAL_DEPLOY_AUTH);

export const modalState = (env, job) =>
  unseal(env.VAULT_KEY, "modal/" + job.id, job.modal_state);

async function request(env, action, job, state, {token = state.token, compute, otherApps} = {}) {
  if (!modalConfigured(env)) throw Error("Modal 自动部署服务尚未配置");
  const response = await modalFetch(env.MODAL_DEPLOY_URL, {
    method: "POST", signal: AbortSignal.timeout(action === "billing" ? 6500 : compute ? 1200_000 : 60_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.MODAL_DEPLOY_AUTH },
    body: JSON.stringify({
      action, token, name: state.name, model: job.model, otherApps,
      environment: state.environment, endpointId: state.endpointId,
      app: !!job.runpod_settings, compute, source: compute && job.model_source ? JSON.parse(job.model_source) : undefined,
      proxyName: state.proxyName, proxyId: state.proxy?.split(".")[0],
    }),
  }).catch(() => null);
  const data = response?.ok && await response.json().catch(() => null);
  if (data?.error === "payment") throw Error("Modal 需要有效的付款方式或可用余额，请在工作区账单页核对后重试。");
  if (data?.error === "quota") throw Error("Modal 已达到预算或用量上限，请在工作区账单页核对后重试。");
  if (data?.error === "access") throw Error("请检查 Modal 管理凭据和环境权限");
  if (data?.error === "ownership") throw Error("Modal 资源与本次部署不匹配");
  if (data?.error === "failed") throw Error("Modal 端点启动失败，请在控制台检查配额和日志");
  if (!data?.ok) throw Error("Modal 部署服务请求失败，请稍后继续");
  if (action === "validate" && job.runpod_settings && !data.apps)
    throw Error("请先更新 Modal 部署服务以支持算力设置");
  return data;
}

// Keep only filtered per-app numbers in a warm isolate. Never reuse client credentials across requests.
const billCache = new Map();
export async function modalBills(env, jobs) {
  const bills = new Map();
  const groups = new Map();
  const month = new Date().toISOString().slice(0, 7);
  await Promise.all(jobs.map(async job => {
    const state = await modalState(env, job).catch(() => null);
    if (!state?.environment || !state.endpointId || !state.token) return;
    const scope = await hash(JSON.stringify([state.token, state.environment, month]));
    const key = [scope, job.id, state.name, state.endpointId].join("/");
    const cached = billCache.get(key);
    if (cached?.expires > Date.now()) return bills.set(job.id, cached.value);
    if (!groups.has(scope)) groups.set(scope, []);
    groups.get(scope).push({job, state, key});
  }));
  await Promise.all(Array.from(groups.values(), async group => {
    const [first, ...rest] = group;
    const otherApps = rest.map(({state:{name, endpointId}}) => ({name, endpointId}));
    const data = await request(env, "billing", first.job, first.state,
      {otherApps: otherApps.length ? otherApps : undefined}).catch(() => null);
    if (!data) return;
    for (const entry of group) {
      const app = entry === first ? data : data.otherApps?.[entry.state.name];
      if (!app) continue;
      const value = {};
      for (const field of ["workspaceBilled","budgetRemaining"])
        if (Number.isFinite(data[field])) value[field] = data[field];
      if (Number.isFinite(app.billed)) value.billed = app.billed;
      if (["idle","active","starting","unhealthy"].includes(app.endpoint)) value.endpoint = app.endpoint;
      bills.set(entry.job.id, value);
      if (value.workspaceBilled === undefined && value.billed === undefined) continue;
      if (billCache.size >= 256) billCache.delete(billCache.keys().next().value);
      billCache.set(entry.key, {value, expires:Date.now()+60_000});
    }
  }));
  return bills;
}

// Checkpoint only booleans in Workflows. Keep tokens in the encrypted job record.
export async function prepareModal(env, id, step, once) {
  await step.do("validate Modal environment", once, async () => {
    const [job, keys] = await stepJob(env, id);
    const state = await modalState(env, job);
    // A candidate token stays in the temporary envelope until the whole install succeeds.
    const { environment } = await request(env, "validate", job, state, {token:keys.rp});
    if (!environment || (state.environment && state.environment !== environment))
      throw Error("Modal 资源与本次部署不匹配");
    state.environment = environment;
    await run(env, "UPDATE jobs SET modal_state=? WHERE id=? AND attempt=?",
      await seal(env.VAULT_KEY, "modal/" + id, state), id, job.attempt);
  });
  for (let i = 0; i < 60; i++) {
    const live = await step.do("provision Modal endpoint " + i, {...once, timeout:"21 minutes"}, async () => {
      const [job, keys] = await stepJob(env, id);
      const state = await modalState(env, job);
      const settings = keys.scale || JSON.parse(job.runpod_settings);
      const compute = settings && {gpuCount:MODAL_OPTIONS.models[job.model].gpuCount, ...settings};
      const data = await request(env, "ensure", job, state, {token:keys.rp, compute});
      if (!data.endpointId || (state.endpointId && data.endpointId !== state.endpointId))
        throw Error("Modal 资源与本次部署不匹配");
      if (data.live) {
        if (!modalEndpoint.test(data.url) || !modalModel.test(data.alias ?? "") ||
            !modalToken.test(data.proxy || state.proxy))
          throw Error("Modal 未返回有效的推理配置");
        state.alias = data.alias;
        state.proxy = data.proxy || state.proxy;
        // A retry of the Cloudflare publish step must not rebuild a healthy GPU app.
        keys.modalReady = true;
        delete keys.scale;
      } else if (state.endpointId) return false;
      state.endpointId = data.endpointId;
      await run(env, "UPDATE jobs SET modal_state=?,endpoint=?,runpod_settings=?,pending_compute=?,envelope=? WHERE id=? AND attempt=?",
        await seal(env.VAULT_KEY, "modal/" + id, state),
        data.live ? new URL(data.url).origin : job.endpoint,
        data.live && settings ? JSON.stringify(settings) : job.runpod_settings,
        data.live ? null : job.pending_compute,
        await seal(env.VAULT_KEY, id, keys), id, job.attempt);
      return !!data.live;
    });
    if (live) return;
    await step.sleep("wait for Modal " + i, "15 seconds");
  }
  throw Error("Modal 端点仍在准备中，请稍后继续");
}

export async function removeModal(env, job, keys) {
  const state = await modalState(env, job);
  if (!state.environment) return;
  await request(env, "cleanup", job, state, {token:keys.rp});
}
