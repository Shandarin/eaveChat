import { MODEL_GPUS, RUNPOD_MODEL } from "./runpod-catalog.mjs";
import { Buffer } from "node:buffer";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { api, endpointSpec, managedEndpoint, seal, VLLM_IMAGE, rp } from "./core.mjs";
import { run, stepJob } from "./job-store.mjs";
import { verifyDeployment } from "./verification.mjs";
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

function bundle(j, keys, vllm, exists) {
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
      INFERENCE_KEY: keys.inference ?? keys.rp,
      VERIFY_KEY: keys.verify,
    }).map(([name, text]) => ({ type: "secret_text", name, text })),
  ];
  if (j.provider && j.provider !== "runpod") bindings.push({type:"plain_text", name:"PROVIDER", text:j.provider});
  if (vllm) bindings.push({ type: "plain_text", name: "MODEL_NAME", text: j.model ?? RUNPOD_MODEL });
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
          if (j.endpoint && managedEndpoint(j)) await remove(rp + "/" + j.endpoint, k.rp);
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
        await step.do("mark deployment removed", () =>
          run(env, "UPDATE jobs SET phase='removed',envelope=NULL,message='' WHERE id=?", id),
        );
        return;
      }
      if (stage === "create") {
        await step.do("validate accounts", async () => {
          const [j, k] = await stepJob(env, id);
          const result = await api(cf(j) + "/subdomain", k.cf).catch(error => {
            if (error.message.endsWith(" HTTP 403")) throw new Error("Cloudflare 拒绝读取 workers.dev 子域。请确认令牌包含目标账户的 Workers Scripts: Edit 权限，并检查账户 ID 与令牌资源范围。");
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
        await step.do("create dedicated endpoint", once, async () => {
          const [j, k] = await stepJob(env, id);
          if (j.endpoint) return;
          const unavailable = MODEL_GPUS[j.model]?.unavailable;
          if (unavailable) throw new Error(unavailable);
          const input = endpointSpec(j.name, j.runpod_settings ? JSON.parse(j.runpod_settings) : undefined,
            j.model ?? RUNPOD_MODEL);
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
            variables: { input },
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
      const [, savedKeys] = await stepJob(env, id);
      if (savedKeys.scale) await step.do("update owned endpoint", once, async () => {
        const [j,k] = await stepJob(env,id);
        const item = await api(rp+"/"+j.endpoint,k.rp);
        if (!managedEndpoint(j) || item.id !== j.endpoint || item.name !== j.name) throw new Error("端点归属校验失败");
        const result = await api("https://api.runpod.io/graphql",k.rp,"POST",{
          query:"mutation UpdateEndpoint($input: EndpointInput!) { saveEndpoint(input:$input) { id } }",
          variables:{input:{id:j.endpoint,name:j.name,...k.scale}}
        });
        if(result?.data?.saveEndpoint?.id !== j.endpoint) throw new Error("Runpod 未确认端点更新");
        const settings = JSON.stringify(k.scale);
        delete k.scale;
        await run(env, "UPDATE jobs SET runpod_settings=?,envelope=? WHERE id=?",
          settings, await seal(env.VAULT_KEY, id, k), id);
      });
      const previousProbe = await step.do("load pending verification", async () => {
        const [, keys] = await stepJob(env, id);
        return keys.pendingProbe || null;
      });
      if (!previousProbe) {
        const vllm = await step.do("identify Runpod worker", async () => {
          const [j, k] = await stepJob(env, id);
          if (j.provider && j.provider !== "runpod") return true;
          const endpoint = await api(rp + "/" + j.endpoint, k.rp);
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
          const settings = await scriptSettings(j, k.cf);
          // An upgrade must never recreate a missing Worker with the original owner key.
          if (!settings && j.uploaded)
            throw new Error("未找到原聊天 Worker，已停止升级，请在 Cloudflare 控制台核对");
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
      await verifyDeployment(env, id, step, once, previousProbe);
      await step.do("revoke verification route", async () => {
        const [j, k] = await stepJob(env, id);
        try {
          await api(cf(j) + "/scripts/" + j.name + "/secrets/VERIFY_KEY", k.cf, "DELETE");
        } catch (error) {
          if (!missing(error)) throw error;
        }
      });
      await step.do("mark deployment ready", () =>
        run(env, "UPDATE jobs SET phase='ready',envelope=NULL,message='' WHERE id=?", id),
      );
    } catch (error) {
      const msg = String(error.message || "部署失败").slice(0, 240);
      // The Workflow can replay after its Durable Object storage resets.
      if (msg.startsWith("Internal error in Durable Object storage caused object to be reset")) throw error;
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
