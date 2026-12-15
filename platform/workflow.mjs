import { GPU_OPTIONS, MODEL_GPUS, RUNPOD_MODEL } from "./runpod-catalog.mjs";
import { Buffer } from "node:buffer";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { api, endpointSpec, hash, managedEndpoint, seal, VLLM_IMAGE, rp } from "./core.mjs";
import { failJob, find, run, stepJob } from "./job-store.mjs";
import { modalState, prepareModal, removeModal } from "./modal-deploy.mjs";
import { MODAL_OPTIONS } from "./modal.mjs";
import { verifyDeployment } from "./verification.mjs";
import { resolveModel } from "./huggingface.mjs";
import { saveCheck } from "./model-health.mjs";
import { modules } from "../build/tenant-modules.mjs";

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

async function ownedScriptSettings(job, key) {
  const settings = await scriptSettings(job, key);
  if (!settings && job.uploaded)
    throw new Error("未找到原聊天 Worker，已停止升级，请在 Cloudflare 控制台核对");
  if (settings && !settings.tags?.includes(deployTag(job)))
    throw new Error("无法确认同名 Cloudflare Worker 的归属，请在 Cloudflare 控制台核对");
  return settings;
}

function inspectRunpodEndpoint(job, key) {
  return api(rp + "/" + job.endpoint, key).catch(error => {
    if (/ HTTP (401|403)$/.test(error.message))
      throw new Error("Runpod 部署 Key 无法读取 Serverless Endpoints。请检查端点读取权限及资源范围。");
    throw error;
  });
}

async function bundle(j, keys, vllm, exists, modal) {
  const bindings = [
    {
      type: "durable_object_namespace",
      name: "ChatAgent",
      class_name: "ChatAgent",
    },
    { type: "plain_text", name: "ENDPOINT", text: j.endpoint },
    exists ? { type: "inherit", name: "OWNER_HASH" }
      : { type: "secret_text", name: "OWNER_HASH", text: j.owner_hash },
    ...Object.entries({
      INFERENCE_KEY: modal ? modal.proxy : keys.inference ?? keys.rp,
      VERIFY_KEY: keys.verify,
      USAGE_KEY: await hash("usage/" + j.access_hash),
    }).map(([name, text]) => ({ type: "secret_text", name, text })),
  ];
  if (j.provider && j.provider !== "runpod") bindings.push({type:"plain_text", name:"PROVIDER", text:j.provider});
  if (vllm) bindings.push({ type: "plain_text", name: "MODEL_NAME", text: j.model ?? RUNPOD_MODEL });
  if (modal) bindings.push({ type: "plain_text", name: "MODAL_ALIAS", text: modal.alias });
  if (modal?.billingUrl) bindings.push({type:"plain_text", name:"BILLING_URL", text:modal.billingUrl});
  if (j.model_source) bindings.push({ type: "plain_text", name: "MODEL_SOURCE", text: j.model_source });
  if (j.runpod_settings) {
    const settings = JSON.parse(j.runpod_settings);
    const rate = (modal ? MODAL_OPTIONS.gpus : GPU_OPTIONS)[settings.gpuIds]?.hourly;
    const count = settings.gpuCount ?? (modal ? MODAL_OPTIONS.models : MODEL_GPUS)[j.model ?? RUNPOD_MODEL]?.gpuCount;
    if (rate && count) bindings.push({ type: "plain_text", name: "GPU_HOURLY", text: String(rate * count) });
  }
  const meta = {
    main_module: "agent.js",
    observability: { enabled: false },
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

export class Install extends WorkflowEntrypoint {
  async run(event, step) {
    const { id, stage, attempt } = event.payload,
      env = this.env;
    // Workflows queued before attempt numbers were included still carry the instance ID.
    const revision = attempt ?? Number(event.instanceId.split("-").at(-1));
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
          if (j.modal_state) return removeModal(env, j, k);
          if (j.endpoint && managedEndpoint(j)) {
            const url = rp + "/" + j.endpoint;
            if (j.runpod_keys) {
              const item = await api(url, k.rp).catch(error => {
                if (!missing(error)) throw error;
              });
              if (!item) return;
              if (item.id !== j.endpoint || item.name !== j.name) throw Error("端点归属校验失败");
            }
            await remove(url, k.rp);
          }
        });
        await step.do("remove incomplete chat site", async () => {
          const [j, k] = await stepJob(env, id);
          if (!j.url) return;
          try {
            const settings = await scriptSettings(j, k.cf);
            if (!settings) return;
            if (!settings.tags?.includes(deployTag(j))) {
              throw new Error("无法确认同名 Cloudflare Worker 的归属，请在 Cloudflare 控制台核对");
            }
            await remove(script(j), k.cf);
          } catch (error) {
            if (/ HTTP (400|401|403)$/.test(error.message))
              throw new Error("Cloudflare 拒绝清理聊天 Worker。请填写有权限的部署令牌后继续清理。");
            throw error;
          }
        });
        await step.do("mark deployment removed", () =>
          run(env, "UPDATE jobs SET phase='removed',envelope=NULL,modal_state=NULL,runpod_keys=NULL,message='' WHERE id=? AND attempt=? AND phase='cleaning'", id, revision),
        );
        return;
      }
      if (stage === "create") {
        await step.do("validate accounts", async () => {
          const [j, k] = await stepJob(env, id);
          const result = await api(cf(j) + "/subdomain", k.cf).catch(error => {
            if (/ HTTP (400|401|403)$/.test(error.message))
              throw new Error("Cloudflare 拒绝读取 workers.dev 子域。请确认令牌包含目标账户的 Workers Scripts: Edit 权限，并检查账户 ID 与令牌资源范围。");
            throw error;
          });
          if (!result?.subdomain || !/^[a-z0-9-]+$/.test(result.subdomain))
            throw new Error("请先在 Cloudflare 启用 workers.dev 子域名");
          const existing = await scriptSettings(j,k.cf).catch(error => {
            if (error.message.endsWith(" HTTP 403")) throw new Error("无法读取 Worker 设置。请核对目标账户 Workers Scripts: Edit 权限和资源范围。");
            throw error;
          });
          if (existing && !existing.tags?.includes(deployTag(j))) throw new Error("同名 Worker 已存在，部署已停止");
          if (managedEndpoint(j)) await api(rp, k.rp).catch(error => {
            if (error.message.endsWith(" HTTP 403")) throw new Error("Runpod 部署 Key 无法读取 Serverless Endpoints。请检查端点读取权限及资源范围。");
            throw error;
          });
          await run(
            env,
            "UPDATE jobs SET url=? WHERE id=?",
            "https://" + j.name + "." + result.subdomain + ".workers.dev",
            id,
          );
        });
        const createModal = await step.do("create dedicated endpoint", once, async () => {
          const [j, k] = await stepJob(env, id);
          if (j.modal_state && (!MODEL_GPUS[j.model] || j.model_source)) return true;
          if (j.endpoint) return;
          const unavailable = MODEL_GPUS[j.model]?.unavailable;
          if (unavailable) throw new Error(unavailable);
          const model = j.model ?? RUNPOD_MODEL;
          const source = await resolveModel(model);
          const snapshot = JSON.stringify(source);
          await saveCheck(env, snapshot, {status:"ok", checked:Date.now()});
          if (j.modal_state) {
            await run(env, "UPDATE jobs SET model_source=? WHERE id=?",snapshot,id);
            return true;
          }
          const input = endpointSpec(j.name, j.runpod_settings ? JSON.parse(j.runpod_settings) : undefined,
            model, source);
          // After an uncertain POST, never create another billable endpoint automatically.
          const claim = await run(
            env,
            "UPDATE jobs SET started_create=1,model_source=NULL WHERE id=? AND started_create=0",
            id,
          );
          if (!claim.meta.changes)
            throw new Error(
              "请在 Runpod 按实例名称核对端点，并在向导中关联已有端点",
            );
          // The Runpod CLI uses GraphQL because REST v2 does not accept modelReferences.
          const result = await api("https://api.runpod.io/graphql", k.rp, "POST", {
            query: "mutation SaveEndpoint($input: EndpointInput!) { saveEndpoint(input: $input) { id } }",
            variables: { input },
          });
          const e = result?.data?.saveEndpoint;
          if (typeof e?.id !== "string" || !/^[a-zA-Z0-9_-]{3,100}$/.test(e.id))
            throw new Error("Runpod 未确认端点创建，请核对部署 Key 权限和端点状态");
          await run(env, "UPDATE jobs SET endpoint=?,model_source=? WHERE id=?", e.id, snapshot, id);
        });
        if (createModal) await prepareModal(env, id, step, once);
        const phase = await step.do("select publish phase", async () => {
          await run(env, "UPDATE jobs SET phase='publishing',message='' WHERE id=? AND attempt=? AND phase='creating'", id, revision);
          return "publishing";
        });
        // Older workflow instances can replay the previous step result.
        if (phase === "key") return;
      }
      const [current, savedKeys] = await stepJob(env, id);
      if (current.attempt !== revision || current.phase !== "publishing") return;
      const prepareManagedModal = stage === "publish" && current.modal_state && !savedKeys.modalReady;
      if (current.uploaded && (prepareManagedModal || savedKeys.scale)) {
        await step.do("check original Worker before updating compute", async () => {
          const [j, k] = await stepJob(env, id);
          await ownedScriptSettings(j, k.cf);
        });
      }
      if (prepareManagedModal)
        await prepareModal(env, id, step, once);
      if (savedKeys.scale && !current.modal_state) await step.do("update owned endpoint", once, async () => {
        const [j,k] = await stepJob(env,id);
        const item = await inspectRunpodEndpoint(j,k.rp);
        if (!managedEndpoint(j) || item.id !== j.endpoint || item.name !== j.name) throw new Error("端点归属校验失败");
        const {gpuCount, ...scale} = k.scale;
        const template = gpuCount && gpuCount !== (JSON.parse(j.runpod_settings || "{}").gpuCount ?? MODEL_GPUS[j.model ?? RUNPOD_MODEL].gpuCount)
          ? endpointSpec(j.name,k.scale,j.model ?? RUNPOD_MODEL,JSON.parse(j.model_source || "null") ?? undefined).template : undefined;
        const result = await api("https://api.runpod.io/graphql",k.rp,"POST",{
          query:"mutation UpdateEndpoint($input: EndpointInput!) { saveEndpoint(input:$input) { id } }",
          variables:{input:{id:j.endpoint,name:j.name,...scale,gpuCount,template}}
        });
        if(result?.data?.saveEndpoint?.id !== j.endpoint) throw new Error("Runpod 未确认端点更新");
        const settings = JSON.stringify(k.scale);
        delete k.scale;
        await run(env, "UPDATE jobs SET runpod_settings=?,pending_compute=NULL,envelope=? WHERE id=? AND attempt=?",
          settings, await seal(env.VAULT_KEY, id, k), id, revision);
      });
      const previousProbe = await step.do("load pending verification", async () => {
        const [, keys] = await stepJob(env, id);
        return keys.pendingProbe || null;
      });
      if (!previousProbe) {
        const vllm = await step.do("identify Runpod worker", async () => {
          const [j, k] = await stepJob(env, id);
          if (j.provider && j.provider !== "runpod") return true;
          const endpoint = await inspectRunpodEndpoint(j,k.rp);
          if (j.model) {
            if (endpoint?.id !== j.endpoint)
              throw new Error("Runpod 未确认所选端点，请检查部署 Key 和端点 ID");
            if (managedEndpoint(j) && MODEL_GPUS[j.model]?.runtime &&
                endpoint.image !== endpointSpec(j.name, undefined, j.model).template.imageName)
              throw new Error("Runpod 端点的镜像版本与所选模型的配置不符，请更新端点镜像后继续部署");
            return true;
          }
          return endpoint.image === VLLM_IMAGE;
        });
        await step.do("publish private worker", once, async () => {
          const [j, k] = await stepJob(env, id);
          // Recheck immediately before upload, in case the Worker changed during the compute update.
          const settings = await ownedScriptSettings(j, k.cf);
          const upload = await bundle(j, k, vllm, !!settings, j.modal_state && await modalState(env, j));
          await api(script(j), k.cf, "PUT", upload).catch(error => {
            if (/ HTTP (400|401|403)$/.test(error.message))
              throw new Error("Cloudflare 未能发布聊天网站。请检查部署令牌的权限后继续。");
            throw error;
          });
        });
        await step.do("enable user address", async () => {
          const [j, k] = await stepJob(env, id);
          await api(cf(j) + "/scripts/" + j.name + "/subdomain", k.cf, "POST", {
            enabled: true,
            previews_enabled: false,
          });
        });
      }
      await verifyDeployment(env, id, step, once, previousProbe);
      await step.do("revoke verification route", async () => {
        const [j, k] = await stepJob(env, id);
        try {
          await api(cf(j) + "/scripts/" + j.name + "/secrets/VERIFY_KEY", k.cf, "DELETE");
        } catch (error) {
          if (!missing(error)) throw error;
        }
      });
      await step.do("mark deployment ready", async () => {
        const saved = current.runpod_keys ? await seal(env.VAULT_KEY, "runpod/" + id,
          {rp:savedKeys.rp, inference:savedKeys.inference}) : null;
        let modal = null;
        if (current.modal_state && savedKeys.rp) {
          // Provisioning may have changed the proxy and endpoint since the start of the upgrade.
          const state = await modalState(env, await find(env, id));
          modal = await seal(env.VAULT_KEY, "modal/" + id, {...state, token:savedKeys.rp});
        }
        return run(env, `UPDATE jobs SET phase='ready',envelope=NULL,runpod_keys=?,
          modal_state=COALESCE(?,modal_state),message='' WHERE id=? AND attempt=? AND phase='publishing'`,
          saved,modal,id,revision);
      });
    } catch (error) {
      const msg = String(error.message || "部署失败").slice(0, 240);
      // The Workflow can replay after its Durable Object storage resets.
      if (msg.startsWith("Internal error in Durable Object storage caused object to be reset")) throw error;
      await failJob(env,id,revision,msg);
      throw error;
    }
  }
}
