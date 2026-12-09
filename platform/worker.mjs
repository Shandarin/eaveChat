import { Buffer } from "node:buffer";
import { WorkflowEntrypoint } from "cloudflare:workers";
import {
  seal,
  unseal,
  hash,
  validKey,
  randomKey,
  endpointSpec,
  api,
  publicJob,
} from "./core.mjs";
import { modules } from "../build/tenant-modules.mjs";


const rp = "https://api.runpod.io/v2/serverless";
const auth = (r) =>
  (r.headers.get("Authorization") || "").replace(/^Bearer /, "");
const cred = (s) => typeof s === "string" && s.length >= 8 && s.length <= 512;
const optionalCred = (s) => s === undefined || s === "" || cred(s);
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const cf = (j) =>
  "https://api.cloudflare.com/client/v4/accounts/" + j.account + "/workers";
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
function bundle(j, keys) {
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
  const meta = {
    main_module: "agent.js",
    compatibility_date: "2026-06-11",
    compatibility_flags: ["nodejs_compat"],
    bindings,
  };
  if (!j.uploaded)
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
            if (!e.message.endsWith(" HTTP 404")) throw e;
          }
        };
        await step.do("delete confirmed Runpod endpoint", async () => {
          const [j, k] = await stepJob(env, id);
          if (j.endpoint) await remove(rp + "/" + j.endpoint, k.rp);
        });
        await step.do("remove incomplete chat site", async () => {
          const [j, k] = await stepJob(env, id);
          if (j.url) await remove(cf(j) + "/scripts/" + j.name, k.cf);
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
          await api(rp, k.rp);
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
          const spec = endpointSpec(j.name, env.GPU_IMAGE);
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
          const e = await api(rp, k.rp, "POST", spec);
          if (!e?.id) throw new Error("端点创建结果待核实");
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
        await step.do("publish private worker", once, async () => {
          const [j, k] = await stepJob(env, id);
          await api(cf(j) + "/scripts/" + j.name, k.cf, "PUT", bundle(j, k));
          await run(env, "UPDATE jobs SET uploaded=1 WHERE id=?", id);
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
        const res = await fetch(j.url + "/verify", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + k.verify,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(data),
          signal: AbortSignal.timeout(35000),
        });
        if (!res.ok) throw new Error("聊天网站验证失败 (" + res.status + ")");
        return res.json();
      };
      const probeID = previousProbe || await step.do(
        "send harmless chat probe",
        { retries: { limit: 2, delay: "10 seconds" }, timeout: "1 minute" },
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
async function launch(env, j, stage, revision) {
  const instance = j.id + "-" + revision;
  try {
    await env.INSTALL.create({ id: instance, params: { id: j.id, stage } });
  } catch {
    // Reconcile a lost create response before rolling the row back.
    try {
      await (await env.INSTALL.get(instance)).status();
    } catch {
      await run(
        env,
        "UPDATE jobs SET phase='error',message='部署任务未启动，可以重试' WHERE id=? AND attempt=?",
        j.id,
        revision,
      );
    }
  }
}
async function handle(req, env) {
  const u = new URL(req.url);
  if (req.method === "POST" && req.headers.get("Origin") !== u.origin)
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
    endpointSpec("check", env.GPU_IMAGE);
    const id = (await hash("job/" + auth(req))).slice(0, 32),
      name = "eave-" + id.slice(0, 16);
    const before = await find(env, id);
    if (before) return json(publicJob(before));
    const expires = Date.now() + 3600000;
    const box = await seal(env.VAULT_KEY, id, {
      cf: b.cf,
      rp: b.rp,
      inference: b.inference || undefined,
      verify: randomKey(),
    });
    const ins = await run(
      env,
      "INSERT OR IGNORE INTO jobs(id,access_hash,owner_hash,account,name,phase,envelope,expires) VALUES(?,?,?,?,?,'creating',?,?)",
      id,
      await hash(auth(req)),
      b.ownerHash,
      b.account,
      name,
      box,
      expires,
    );
    if (ins.meta.changes) await launch(env, { id }, "create", 0);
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
  if (req.method === "GET" && !match[2]) return json(publicJob(j));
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
    if (!/^[a-zA-Z0-9_-]{3,100}$/.test(b.endpoint))
      return json({ error: "端点 ID 无效" }, 400);
    const item = await api(rp + "/" + b.endpoint, k.rp);
    if (item.name !== j.name || item.image !== env.GPU_IMAGE)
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
    if (change.meta.changes) await launch(env, j, "cleanup", attempt);
    return json(publicJob(await find(env, j.id)));
  }
  if (cred(b.inference)) k.inference = b.inference;
  if ((k.inference ?? k.rp) !== previousInference)
    delete k.pendingProbe;
  const stage = endpoint ? "publish" : "create",
    attempt = j.attempt + 1;
  const change = await run(
    env,
    "UPDATE jobs SET phase=?,attempt=?,endpoint=?,expires=?,envelope=?,message='' WHERE id=? AND attempt=? AND phase=?",
    endpoint ? "publishing" : "creating",
    attempt,
    endpoint,
    Date.now() + 3600000,
    await seal(env.VAULT_KEY, j.id, k),
    j.id,
    j.attempt,
    j.phase,
  );
  if (change.meta.changes) await launch(env, j, stage, attempt);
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
