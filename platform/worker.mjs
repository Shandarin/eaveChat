import { Buffer } from "node:buffer";
import { WorkflowEntrypoint } from "cloudflare:workers";
import {
  seal,
  unseal,
  hash,
  validKey,
  randomKey,
  endpointSpec,
  RUNPOD_MODEL,
  EXTERNAL_MODELS,
  RUNPOD_OPTIONS,
  runpodSettings,
  VLLM_IMAGE,
  api,
  publicJob,
} from "./core.mjs";
import { modules } from "../build/tenant-modules.mjs";


const rp = "https://api.runpod.io/v2/serverless";
const auth = (r) =>
  (r.headers.get("Authorization") || "").replace(/^Bearer /, "");
const cred = (s) => typeof s === "string" && s.length >= 8 && s.length <= 512;
const optionalCred = (s) => s === undefined || s === "" || cred(s);
const endpointID = /^[a-zA-Z0-9_-]{3,100}$/;
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const cf = (j) =>
  "https://api.cloudflare.com/client/v4/accounts/" + j.account + "/workers";
const script = (j) => cf(j) + "/scripts/" + j.name;
const deployTag = (j) => "eavechat-" + j.id;
const missing = (error) => error.message.endsWith(" HTTP 404");
async function scriptSettings(j, key) {
  try {
    const settings = await api(script(j) + "/script-settings", key);
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      throw new Error("Cloudflare 未返回有效的 Worker 设置");
    return settings;
  } catch (error) {
    if (!missing(error)) throw error;
    return null;
  }
}
const find = (env, id) =>
  env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
const run = (env, sql, ...args) =>
  env.DB.prepare(sql)
    .bind(...args)
    .run();
async function secrets(env, j) {
  if (!j.envelope || j.expires <= Date.now())
    throw new Error("临时部署凭据已过期，请重新授权");
  return unseal(env.VAULT_KEY, j.id, j.envelope);
}
function bundle(j, keys, vllm, exists) {
  const bindings = [
    {
      type: "durable_object_namespace",
      name: "ChatAgent",
      class_name: "ChatAgent",
    },
    { type: "plain_text", name: "ENDPOINT", text: j.endpoint },
    ...Object.entries({
      OWNER_HASH: j.owner_hash,
      INFERENCE_KEY: keys.inference ?? keys.rp,
      VERIFY_KEY: keys.verify,
    }).map(([name, text]) => ({ type: "secret_text", name, text })),
  ];
  if (vllm) bindings.push({ type: "plain_text", name: "MODEL_NAME", text: j.model ?? RUNPOD_MODEL });
  const meta = {
    main_module: "agent.js",
    compatibility_date: "2026-06-11",
    compatibility_flags: ["nodejs_compat"],
    tags: [deployTag(j)],
    bindings,
  };
  if (!exists)
    meta.migrations = {
      new_tag: "v1",
      steps: [{ new_sqlite_classes: ["ChatAgent"] }],
    };
  const form = new FormData();
  form.set(
    "metadata",
    new Blob([JSON.stringify(meta)], { type: "application/json" }),
  );
  for (const mod of modules) {
    const raw = Buffer.from(mod.data, "base64");
    form.set(mod.name, new Blob([raw], { type: mod.type }), mod.name);
  }
  return form;
}
async function stepJob(env, id) {
  const j = await find(env, id);
  const keys = await secrets(env, j);
  return [j, keys];
}
export class Install extends WorkflowEntrypoint {
  async run(event, step) {
    const { id, stage } = event.payload,
      env = this.env;
    const once = {
      retries: { limit: 0, delay: "1 second" },
      timeout: "2 minutes",
    };
    try {
      if (stage === "cleanup") {
        const remove = async (url, key) => {
          try {
            await api(url, key, "DELETE");
          } catch (e) {
            if (!missing(e)) throw e;
          }
        };
        await step.do("delete confirmed Runpod endpoint", async () => {
          const [j, k] = await stepJob(env, id);
          if (j.endpoint && !j.model) await remove(rp + "/" + j.endpoint, k.rp);
        });
        await step.do("remove incomplete chat site", async () => {
          const [j, k] = await stepJob(env, id);
          if (!j.url) return;
          const settings = await scriptSettings(j, k.cf);
          if (!settings) return;
          if (!settings.tags?.includes(deployTag(j))) {
            throw new Error("无法确认同名 Cloudflare Worker 的归属，请在 Cloudflare 控制台核对");
          }
          await remove(script(j), k.cf);
        });
        await run(
          env,
          "UPDATE jobs SET phase='removed',envelope=NULL,message='' WHERE id=?",
          id,
        );
        return;
      }
      if (stage === "create") {
        await step.do("validate accounts", async () => {
          const [j, k] = await stepJob(env, id);
          const result = await api(cf(j) + "/subdomain", k.cf);
          if (!result?.subdomain || !/^[a-z0-9-]+$/.test(result.subdomain))
            throw new Error("请先在 Cloudflare 启用 workers.dev 子域名");
          if (!j.model) await api(rp, k.rp);
          await run(
            env,
            "UPDATE jobs SET url=? WHERE id=?",
            "https://" + j.name + "." + result.subdomain + ".workers.dev",
            id,
          );
        });
        await step.do("create dedicated endpoint", once, async () => {
          const [j, k] = await stepJob(env, id);
          if (j.endpoint) return;
          // After an uncertain POST, never create another billable endpoint automatically.
          const claim = await run(
            env,
            "UPDATE jobs SET started_create=1 WHERE id=? AND started_create=0",
            id,
          );
          if (!claim.meta.changes)
            throw new Error(
              "请在 Runpod 按实例名称核对端点，并在向导中关联已有端点",
            );
          // The Runpod CLI uses GraphQL because REST v2 does not accept modelReferences.
          const result = await api("https://api.runpod.io/graphql", k.rp, "POST", {
            query: "mutation SaveEndpoint($input: EndpointInput!) { saveEndpoint(input: $input) { id } }",
            variables: { input: endpointSpec(j.name, j.runpod_settings ? JSON.parse(j.runpod_settings) : undefined) },
          });
          const e = result?.data?.saveEndpoint;
          if (typeof e?.id !== "string" || !/^[a-zA-Z0-9_-]{3,100}$/.test(e.id))
            throw new Error("Runpod 未确认端点创建，请核对部署 Key 权限和端点状态");
          await run(env, "UPDATE jobs SET endpoint=? WHERE id=?", e.id, id);
        });
        const phase = await step.do("select publish phase", async () => {
          await run(env, "UPDATE jobs SET phase='publishing',message='' WHERE id=?", id);
          return "publishing";
        });
        // Older workflow instances can replay the previous step result.
        if (phase === "key") return;
      }
      const previousProbe = await step.do("load pending verification", async () => {
        const [, keys] = await stepJob(env, id);
        return keys.pendingProbe || null;
      });
      if (!previousProbe) {
        const vllm = await step.do("identify Runpod worker", async () => {
          const [j, k] = await stepJob(env, id);
          const endpoint = await api(rp + "/" + j.endpoint, k.rp);
          if (j.model) {
            if (endpoint?.id !== j.endpoint)
              throw new Error("Runpod 未确认所选端点，请检查部署 Key 和端点 ID");
            return true;
          }
          return endpoint.image === VLLM_IMAGE;
        });
        await step.do("publish private worker", once, async () => {
          const [j, k] = await stepJob(env, id);
          const settings = await scriptSettings(j, k.cf);
          if (settings && !settings.tags?.includes(deployTag(j)))
            throw new Error("无法确认同名 Cloudflare Worker 的归属，请在 Cloudflare 控制台核对");
          await api(
            script(j),
            k.cf,
            "PUT",
            bundle(j, k, vllm, !!settings),
          );
        });
        await step.do("enable user address", async () => {
          const [j, k] = await stepJob(env, id);
          await api(cf(j) + "/scripts/" + j.name + "/subdomain", k.cf, "POST", {
            enabled: true,
            previews_enabled: false,
          });
        });
      }
      const probe = async (data) => {
        const [j, k] = await stepJob(env, id);
        const action = !data ? "等待聊天网站就绪" : data.id ? "查询验证任务" : "提交验证任务";
        const uncertain = data && !data.id ? "。提交结果未知，继续部署可能产生 GPU 费用" : "";
        const res = await fetch(j.url + "/verify", {
          method: data ? "POST" : "HEAD",
          headers: {
            Authorization: "Bearer " + k.verify,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(data),
          signal: AbortSignal.timeout(data ? 35000 : 5000),
        }).catch((error) => {
          const cause = error.name === "TimeoutError" ? "等待响应超时" : "连接失败";
          throw new Error(action + "：聊天网站 /verify " + cause + uncertain);
        });
        if (!data) {
          if (res.status !== 204)
            throw new Error(action + "：聊天网站 /verify 返回 HTTP " + res.status);
          return;
        }
        const reply = await res.json().catch(() => null);
        if (!res.ok) {
          if (res.status === 502 && reply?.source === "runpod") {
            const status = reply.runpodStatus;
            if (status === 401 || status === 403)
              throw new Error(action + "：Runpod 拒绝访问 (HTTP " + status + ")，请检查用于推理的 Key 是否有效并有权调用此端点");
            const reason = Number.isInteger(status) ? "HTTP " + status
              : reply.reason === "timeout" ? "等待响应超时"
              : reply.reason === "connection" ? "连接失败" : "未返回有效结果";
            throw new Error(action + "：Runpod " + reason + uncertain);
          }
          throw new Error(action + "：聊天网站 /verify 返回 HTTP " + res.status + uncertain);
        }
        if (data.id ? typeof reply?.ready !== "boolean"
          : typeof reply?.id !== "string" || !/^[a-zA-Z0-9_-]{1,180}$/.test(reply.id))
          throw new Error(action + "：聊天网站返回的验证回执无效" + uncertain);
        return reply;
      };
      if (!previousProbe) {
        await step.do("wait for chat address", {
          retries: { limit: 4, delay: "5 seconds", backoff: "constant" },
          timeout: "10 seconds",
        }, async () => { await probe(); });
      }
      const probeID = previousProbe || await step.do(
        "send harmless chat probe",
        once,
        async () => (await probe({})).id,
      );
      let ready = false;
      for (let i = 0; i < 32; i++) {
        await step.sleep("wait for GPU " + i, Math.min(60, 10 + i * 5) + " seconds");
        ready = await step.do(
          "check chat reply " + i,
          async () => (await probe({ id: probeID })).ready,
        );
        if (ready) break;
      }
      if (!ready) {
        const [, keys] = await stepJob(env, id);
        keys.pendingProbe = probeID;
        await run(env, "UPDATE jobs SET envelope=? WHERE id=?",
          await seal(env.VAULT_KEY, id, keys), id);
        throw new Error("GPU 仍在启动。继续部署会检查原推理任务。");
      }
      await step.do("revoke verification route", async () => {
        const [j, k] = await stepJob(env, id);
        await api(
          cf(j) + "/scripts/" + j.name + "/secrets/VERIFY_KEY",
          k.cf,
          "DELETE",
        );
      });
      await run(
        env,
        "UPDATE jobs SET phase='ready',envelope=NULL,message='' WHERE id=?",
        id,
      );
    } catch (error) {
      const msg = String(error.message || "部署失败").slice(0, 240);
      await run(
        env,
        "UPDATE jobs SET phase='error',message=? WHERE id=? AND phase IN ('creating','publishing','cleaning')",
        msg,
        id,
      );
      throw error;
    }
  }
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
    return json({ defaultModel: RUNPOD_MODEL, externalModels: EXTERNAL_MODELS, runpod: RUNPOD_OPTIONS });
  const native = !req.headers.has("Origin") && req.headers.get("X-EaveChat-Client") === "ios";
  if (req.method === "POST" && !native && req.headers.get("Origin") !== u.origin)
    return json({ error: "来源无效" }, 403);
  if (
    req.method === "POST" &&
    !req.headers.get("content-type")?.startsWith("application/json")
  )
    return json({ error: "需要 JSON" }, 415);
  if (Number(req.headers.get("content-length")) > 8192)
    return json({ error: "表单过大" }, 413);
  const read = async () => {
    const t = await req.text();
    if (t.length > 8192) throw new Error("invalid");
    return JSON.parse(t);
  };
  if (u.pathname === "/jobs" && req.method === "POST") {
    const b = await read();
    if (
      !/^[a-f0-9]{32}$/.test(b.account) ||
      !cred(b.cf) ||
      !cred(b.rp) ||
      !optionalCred(b.inference) ||
      !validKey(b.ownerHash) ||
      !validKey(auth(req))
    )
      return json({ error: "请检查凭据和账户 ID" }, 400);
    const model = b.model ?? RUNPOD_MODEL;
    if (model !== RUNPOD_MODEL && !EXTERNAL_MODELS.includes(model))
      return json({ error: "请选择列表中的模型" }, 400);
    const external = model !== RUNPOD_MODEL;
    const settings = external ? null : runpodSettings(b.runpod);
    if (!external && !settings)
      return json({ error: "请检查 GPU、Worker 数量及空闲超时设置" }, 400);
    if (external && (typeof b.endpoint !== "string" || !endpointID.test(b.endpoint)))
      return json({ error: "请输入有效的 Runpod Serverless 端点 ID" }, 400);
    const id = (await hash("job/" + auth(req))).slice(0, 32),
      name = "eave-" + id.slice(0, 16);
    const before = await find(env, id);
    if (before) {
      await launch(env, before, true);
      return json(publicJob(await find(env, id)));
    }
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
      "INSERT OR IGNORE INTO jobs(id,access_hash,owner_hash,account,name,phase,envelope,expires,model,endpoint,runpod_settings) VALUES(?,?,?,?,?,'creating',?,?,?,?,?)",
      id,
      await hash(auth(req)),
      b.ownerHash,
      b.account,
      name,
      box,
      expires,
      external ? model : null,
      external ? b.endpoint : null,
      settings ? JSON.stringify(settings) : null,
    );
    if (ins.meta.changes) await launch(env, { id, phase: "creating", attempt: 0 });
    return json(publicJob(await find(env, id)), 201);
  }
  const match = u.pathname.match(
    /^\/jobs\/([a-f0-9]{32})(?:\/(advance|cleanup))?$/,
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
    !["advance", "cleanup"].includes(match[2]) ||
    !["key", "error"].includes(j.phase)
  )
    return json({ error: "当前步骤不可提交" }, 409);
  const b = await read();
  if (match[2] === "advance" && !optionalCred(b.inference))
    return json({ error: "请检查 Runpod 独立推理 Key" }, 400);
  const k =
    j.envelope && j.expires > Date.now()
      ? await secrets(env, j)
      : { verify: randomKey() };
  const previousInference = k.inference ?? k.rp;
  if (cred(b.cf)) k.cf = b.cf;
  if (cred(b.rp)) k.rp = b.rp;
  if (!cred(k.cf) || !cred(k.rp))
    return json({ error: "部署凭据已过期，请重新输入" }, 400);
  let endpoint = j.endpoint;
  if (!endpoint && j.started_create && !b.endpoint)
    return json(
      {
        error:
          "创建结果待核实，请按实例名称在 Runpod 查找并填写端点 ID；若确认未创建，请新建部署。",
      },
      409,
    );
  if (!endpoint && b.endpoint) {
    if (!endpointID.test(b.endpoint))
      return json({ error: "端点 ID 无效" }, 400);
    const item = await api(rp + "/" + b.endpoint, k.rp);
    if (
      item.id !== b.endpoint ||
      item.name !== j.name ||
      (item.image !== VLLM_IMAGE && !(env.GPU_IMAGE && item.image === env.GPU_IMAGE))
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
  if (cred(b.inference)) k.inference = b.inference;
  if ((k.inference ?? k.rp) !== previousInference)
    delete k.pendingProbe;
  const phase = endpoint && j.url ? "publishing" : "creating",
    attempt = j.attempt + 1;
  const change = await run(
    env,
    "UPDATE jobs SET phase=?,attempt=?,endpoint=?,expires=?,envelope=?,message='' WHERE id=? AND attempt=? AND phase=?",
    phase,
    attempt,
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
    } catch {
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
