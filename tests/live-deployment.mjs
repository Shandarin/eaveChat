import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { hash } from "../platform/keys.mjs";
import { api, rp, RUNPOD_MODEL, seal } from "../platform/core.mjs";
import { modalState } from "../platform/modal-deploy.mjs";

const args = process.argv.slice(2);
const mode = args[0];
const recovery = mode === "--cleanup";
const preflight = mode === "--preflight";
const browserMode = mode === "--browser";
const scenario = browserMode ? args[2] : undefined;
const allProviders = ["runpod","modal"];
const providers = recovery || !mode || (browserMode && !args[1]) ? allProviders : [browserMode ? args[1] : mode];
const expectedErrors = {
  payment:"Modal 需要有效的付款方式或可用余额，请在工作区账单页核对后重试。",
  quota:"Modal 已达到预算或用量上限，请在工作区账单页核对后重试。",
  "model-missing":"Hugging Face 找不到此模型或版本。请检查模型来源，或选择其他模型。",
  "model-restricted":"Hugging Face 模型访问受限。请选择公开且可下载的模型。",
  "model-restricted-edge":"Hugging Face 模型访问受限。请选择公开且可下载的模型。",
  "model-connection":"无法连接 Hugging Face，请稍后重试。",
  "worker-missing":"未找到原聊天 Worker，已停止升级，请在 Cloudflare 控制台核对",
  "worker-precheck":"未找到原聊天 Worker，已停止升级，请在 Cloudflare 控制台核对",
  "credential-replacement":"请检查 Modal 管理凭据和环境权限",
  "publish-retry":"Cloudflare 未能发布聊天网站。请检查部署令牌的权限后继续。",
  "probe-resume":"查询验证任务：聊天网站 /verify 连接失败",
  "tab-conflict":"部署状态已变化，请查看当前状态后重试。",
  "worker-cleanup-retry":"Cloudflare 拒绝清理聊天 Worker。请填写有权限的部署令牌后继续清理。",
  "cleanup-interrupted":"Cloudflare 拒绝清理聊天 Worker。请填写有权限的部署令牌后继续清理。",
  "worker-access":"Cloudflare 拒绝读取 workers.dev 子域。请确认令牌包含目标账户的 Workers Scripts: Edit 权限，并检查账户 ID 与令牌资源范围。",
  "runpod-access":"Runpod 部署 Key 无法读取 Serverless Endpoints。请检查端点读取权限及资源范围。",
};
if (!recovery && !preflight && providers.some(p => !["runpod", "modal"].includes(p)))
  throw Error("Use runpod, modal, --preflight, --browser PROVIDER [SCENARIO] or --cleanup RUN_ID");
if (scenario && (!Object.hasOwn(expectedErrors,scenario) || !args[1] ||
    (["payment","quota","credential-replacement"].includes(scenario) && args[1] !== "modal") ||
    (["runpod-access","probe-resume"].includes(scenario) && args[1] !== "runpod")))
  throw Error("Invalid provider or browser scenario");
const runId = recovery ? args[1] : randomBytes(8).toString("hex");
const cloudflareFixture = ["worker-precheck","worker-cleanup-retry","credential-replacement","tab-conflict"].includes(scenario);
assert.match(runId ?? "", /^[a-f0-9]{16}$/);
const values = parseEnv(readFileSync(process.env.EAVE_SMOKE_ENV ??
  new URL("../../eaveChat-credentials/.env", import.meta.url), "utf8"));
const required = name => {
  if (!values[name]) throw Error("Missing " + name);
  return values[name];
};
const account = required("cloudflare_accountID");
assert.ok(/^[a-f0-9]{32}$/.test(account), "Invalid Cloudflare account ID format");
const cf = required("cloudflare_token");
const runpodKey = required("runpod_develop_key");
const modalKey = required("modalTokenId") + "." + required("modalTokenSecret");
const apiBase = "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers";
const origin = "https://installer-smoke.invalid";
const bridge = "https://eavechat-smoke-bridge.modal.run";
const realFetch = globalThis.fetch;

function modal(job) {
  return new Promise(resolve => {
    const child = spawn(process.env.EAVE_SMOKE_PYTHON || "python",
      ["-B", "tests/live-modal.py"], {stdio:["pipe", "pipe", "ignore"], windowsHide:true});
    const timeout = job.action === "ensure" ? 22*60_000 : 50_000;
    const timer = setTimeout(() => { child.kill(); resolve({error:"timeout"}); }, timeout);
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", value => { output += value; });
    child.stdin.on("error", () => {});
    child.on("error", () => { clearTimeout(timer); resolve({error:"python"}); });
    child.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(output)); } catch { resolve({error:"bridge"}); }
    });
    child.stdin.end(JSON.stringify(job));
  });
}

const secrets = [cf, runpodKey, modalKey, values.modalTokenSecret];
function safe(error) {
  let message = String(error?.message ?? error);
  for (const secret of secrets.filter(Boolean)) message = message.replaceAll(secret, "[redacted]");
  return message.replace(/\b(?:Bearer\s+)?(?:[a-f0-9]{64}|[aw][ks]-[\w-]+\.[aw]s-[\w-]+)\b/gi,"[redacted]").slice(0, 260);
}
async function cloudflareCheck() {
  let subdomain;
  for (let attempt=0; attempt<3; attempt++) {
    try { subdomain = await api(apiBase+"/subdomain", cf); break; } catch (error) {
      if (!error.cause || attempt === 2) throw error;
      await delay(2000);
    }
  }
  assert.ok(subdomain?.subdomain, "Cloudflare workers.dev is not configured");
  console.log("Cloudflare workers.dev read OK");
  return subdomain.subdomain;
}
async function checks(selected) {
  if (selected.includes("runpod")) {
    const response = await realFetch(rp,{headers:{Authorization:"Bearer "+runpodKey},signal:AbortSignal.timeout(30_000)});
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      throw Error("Runpod management HTTP "+response.status+(problem?.detail ? " "+problem.detail : ""));
    }
    console.log("Runpod endpoint list read OK");
  }
  if (selected.includes("modal")) {
    const result = await modal({action:"preflight",token:modalKey});
    if (!result.ok) throw Error("Modal preflight failed: "+ safe(result.error ?? "no default environment")+
      (result.cause ? " ("+result.cause+")" : ""));
    console.log("Modal environment read OK");
  }
}
if (preflight) {
  try { await cloudflareCheck(); } catch (error) { console.error(safe(error)); process.exitCode = 1; }
  for (const provider of ["runpod","modal"]) {
    try { await checks([provider]); } catch (error) {
      console.error(provider,safe(error),error.cause?.code ?? "");
      process.exitCode = 1;
    }
  }
} else {
  try { await runTests(); } catch (error) {
    console.error(safe(error), error.cause?.code ?? "");
    process.exitCode = 1;
  }
}

async function runTests() {
  const subdomain = await cloudflareCheck();
  const dir = new URL("../.wrangler/live-smoke/", import.meta.url);
  mkdirSync(dir, {recursive:true});
  const database = new URL(runId+".sqlite",dir);
  if (recovery && !existsSync(database)) throw Error("Smoke run database not found");
  const db = new DatabaseSync(database, {allowExtension:false});
  const derive = purpose => createHmac("sha256", cf).update("eavechat-smoke/"+runId+"/"+purpose);
  const env = {
    VAULT_KEY: derive("vault").digest("base64"),
    MODAL_DEPLOY_URL: bridge,
    MODAL_DEPLOY_AUTH: "wk-local.ws-local",
    NEW_INSTALLS: {limit:async () => ({success:true})},
    DB:{prepare:sql => ({bind:(...args) => ({
      first:async () => db.prepare(sql).get(...args),
      run:async () => ({meta:db.prepare(sql).run(...args)}),
    })})},
  };
  console.log("Smoke run", runId);
  async function jobFor(provider) {
    const key = derive(provider+"/manager").digest("hex");
    const owner = derive(provider+"/owner").digest("hex");
    secrets.push(key, owner);
    return {key, owner, id:(await hash("job/"+key)).slice(0,32)};
  }
  const owned = new Set();
  const tasks = [];
  for (const provider of providers) {
    const task = await jobFor(provider);
    owned.add("eave-"+task.id.slice(0,16));
    tasks.push({provider,task});
  }
  const uploads = new Map();
  const credentialCalls = [];
  let cleanupGate;
  let rejectNextPublish = false;
  let countScale = false;
  let scaleCalls = 0;
  let modelEdge;
  const gatedSource = "https://huggingface.co/api/models/meta-llama/Llama-3.1-8B-Instruct/revision/main?blobs=true";
  let blockProbe = scenario === "probe-resume";
  let probeSubmissions = 0;
  const probeIDs = new Set();
  let unexpectedGpuCalls = 0;
  registerHooks({resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return {url:"data:text/javascript,export class WorkflowEntrypoint {}",shortCircuit:true};
    return next(specifier, context);
  }});
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    if (scenario === "model-restricted-edge" && target.origin !== "https://api.cloudflare.com") {
      assert.equal(target.href,gatedSource,"Unexpected remote request in model preflight");
      assert.ok(modelEdge,"Missing model validation Worker");
      for (let attempt=0; attempt<8; attempt++) {
        try {
          const response = await realFetch(modelEdge.url,{headers:{Authorization:"Bearer "+modelEdge.key},
            signal:AbortSignal.timeout(14_000)});
          if (response.headers.get("X-Eave-Model-Fixture") === "1") {
            console.log("Model metadata HTTP",response.status);
            return response;
          }
          console.log("Model validation Worker HTTP",response.status);
          if (response.status !== 404) throw Error("Model validation Worker did not reach Hugging Face");
        } catch (error) {
          console.error("Model validation Worker request failed",error.cause?.code ?? error.name);
          throw error;
        }
        await delay(2000);
      }
      throw Error("Model validation Worker is not reachable");
    }
    const credentialCheck = scenario === "credential-replacement" && target.origin === bridge;
    if (cloudflareFixture && target.origin !== "https://api.cloudflare.com" && !credentialCheck) {
      unexpectedGpuCalls++;
      throw Error("Unexpected provider request during Worker ownership check");
    }
    if (target.origin === bridge) {
      const payload = JSON.parse(init.body);
      if (countScale && payload.action === "ensure") scaleCalls++;
      if (credentialCheck) {
        assert.ok(["validate","cleanup"].includes(payload.action),"Credential test cannot create GPU resources");
        credentialCalls.push({action:payload.action,original:payload.token === modalKey});
      }
      const result = await modal(payload);
      if (result.error) console.error("Modal",payload.action,safe(result.error),result.cause ?? "",safe(result.detail ?? ""));
      return Response.json(result);
    }
    const script = target.pathname.match(/\/workers\/scripts\/([^/]+)/)?.[1];
    if (target.origin === "https://api.cloudflare.com" && init?.method !== "GET" &&
        (!owned.has(script) || !target.href.startsWith(apiBase+"/scripts/")))
      throw Error("Cloudflare mutation outside this smoke run");
    if (countScale && target.href === "https://api.runpod.io/graphql" &&
        JSON.parse(init.body).query.includes("mutation UpdateEndpoint")) scaleCalls++;
    if (scenario === "probe-resume" && target.hostname.endsWith("." + subdomain + ".workers.dev") &&
        owned.has(target.hostname.split(".")[0]) && target.pathname === "/verify" && init?.method === "POST") {
      const {id} = JSON.parse(init.body);
      if (id) {
        probeIDs.add(id);
        if (blockProbe) throw new TypeError("Test disconnected the validation status request");
      } else probeSubmissions++;
    }
    if (rejectNextPublish && script && target.href === apiBase+"/scripts/"+script && init?.method === "PUT") {
      rejectNextPublish = false;
      init = {...init,headers:{...init.headers,Authorization:"Bearer "+randomBytes(30).toString("hex")}};
    }
    const response = await realFetch(url, init);
    if (script && init?.method === "PUT" && response.ok)
      uploads.set(script, (uploads.get(script) ?? 0)+1);
    return response;
  };
  try {
    db.exec(readFileSync(new URL("../platform/schema.sql",import.meta.url),"utf8"));
    db.exec("CREATE TABLE IF NOT EXISTS cleanup_checks (id TEXT PRIMARY KEY, modal TEXT)");
    db.exec("CREATE TABLE IF NOT EXISTS model_test_workers (id TEXT PRIMARY KEY)");
    if (recovery) {
      const known = new Set(tasks.map(({task}) => task.id));
      assert.ok(db.prepare("SELECT id FROM jobs UNION SELECT id FROM model_test_workers").all().every(({id}) => known.has(id)),
        "Task IDs do not match the original Cloudflare Token");
    }
    const {default:worker, Install} = await import("../platform/worker.mjs");
    const {modules} = await import("../build/tenant-modules.mjs");
    const main = modules.find(item => item.name === "agent.js");
    const original = main.data;
    const oldTitle = "EaveChat smoke "+runId;
    const source = Buffer.from(original,"base64").toString();
    assert.ok(source.includes("EaveChat</title>"),"Cannot mark the initial chat page");
    const baseline = Buffer.from(source.replace("EaveChat</title>",oldTitle+"</title>")).toString("base64");
    const workflows = new Map();
    const active = new Set();
    env.INSTALL = {
      get:async id => {
        if (!workflows.has(id)) throw Error("No workflow");
        return {status:async () => ({status:workflows.get(id).status})};
      },
      create:async ({id,params}) => {
        if (workflows.has(id)) return;
        workflows.set(id,{params,status:"queued"});
      },
    };
    const step = {sleep:(_, duration) => delay(Number.parseInt(duration,10)*1000), async do(name, options, callback) {
      const operation = callback ?? options;
      const retries = callback ? options.retries?.limit ?? 0 : 2;
      if (name.startsWith("provision Modal") || ["create dedicated endpoint","update owned endpoint",
        "publish private worker","send harmless chat probe","mark deployment removed"].includes(name))
        console.log(" ",name);
      for (let attempt=0; ; attempt++) {
        try { return await operation(); } catch (error) {
          if (attempt >= retries) throw error;
          await delay(5000);
        }
      }
    }};
    const row = task => db.prepare("SELECT * FROM jobs WHERE id=?").get(task.id);
    async function call(task, action, body) {
      const url = origin+"/jobs"+(action === "create" ? "" : "/"+task.id+(action ? "/"+action : ""));
      const response = await worker.fetch(new Request(url,{
        method:body ? "POST" : "GET", body:body && JSON.stringify(body),
        headers:{Authorization:"Bearer "+task.key,Origin:origin,"Content-Type":"application/json"},
      }),env);
      const data = await response.json();
      if (!response.ok) throw Error((action || "status")+" HTTP "+response.status+" "+data.error);
      return data;
    }
    async function complete(task, expected) {
      await runWorkflow(task);
      const result = await call(task);
      assert.equal(result.phase, expected);
      return result;
    }
    async function runWorkflow(task) {
      const current = row(task);
      const entry = workflows.get(task.id+"-"+current.attempt);
      assert.ok(entry?.status === "queued", "Expected a queued workflow");
      entry.status = "running";
      const runner = new Install();
      runner.env = env;
      try {
        if (entry.params.stage === "cleanup" && cleanupGate) await cleanupGate;
        await runner.run({payload:entry.params},step);
        entry.status = "complete";
      } catch (error) {
        entry.status = "errored";
        throw error;
      }
    }
    async function browserDispatch(request, task) {
      const {pathname} = new URL(request.url);
      if (request.method === "POST") {
        const body = await request.clone().json();
        const compute = body.compute ?? body.runpod;
        assert.equal(request.headers.get("Authorization"), "Bearer "+task.key);
        if (pathname === "/jobs") assert.equal(body.account,account);
        if (compute) assert.equal(compute.workersMin,0);
      }
      const response = await worker.fetch(request,env);
      const current = row(task);
      if (current && workflows.get(task.id+"-"+current.attempt)?.status === "queued") {
        const running = runWorkflow(task).catch(error => console.error(safe(error)));
        active.add(running);
        void running.finally(() => active.delete(running));
      }
      return response;
    }
    async function cloud(task, path, body) {
      const current = row(task);
      const expected = "https://"+current.name+"."+subdomain+".workers.dev";
      assert.equal(current.url,expected);
      const response = await realFetch(expected+path,{
        method:body ? "POST" : "GET", redirect:"manual",
        body:body && JSON.stringify(body),
        headers:{Authorization:"Bearer "+task.owner,"Content-Type":"application/json"},
        signal:AbortSignal.timeout(14*60_000),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw Error("Chat "+path+" HTTP "+response.status+" "+(data.error ?? ""));
      }
      return response;
    }
    const chatPath = "/agents/chat-agent/personal/";
    async function send(task, prompt) {
      const reply = await (await cloud(task,chatPath+"send?page=1",{text:prompt})).json();
      assert.equal(reply.at(-2)?.parts?.[0]?.text,prompt,"User message not stored");
      const answer = reply.at(-1);
      assert.equal(answer?.role,"assistant","Assistant message not delivered");
      const text = answer.parts.map(part => part.text ?? "").join("").trim();
      assert.ok(text,"Empty assistant answer");
      return {reply,text};
    }
    const absent = async (url, key) => {
      for (let attempt=0; attempt<4; attempt++) {
        const response = await realFetch(url,{headers:{Authorization:"Bearer "+key},signal:AbortSignal.timeout(25_000)});
        if (response.status === 404) return;
        if (response.status !== 200) break;
        await delay(2500);
      }
      throw Error("Resource deletion is not confirmed at "+new URL(url).hostname);
    };
    async function putTestWorker(task, scriptUrl, source, bindings = []) {
      await absent(scriptUrl+"/script-settings",cf);
      const form = new FormData();
      form.set("metadata",new Blob([JSON.stringify({
        main_module:"test.js",compatibility_date:"2026-06-11",tags:["eavechat-"+task.id],bindings,
      })],{type:"application/json"}));
      form.set("test.js",new Blob([source],{type:"application/javascript+module"}),"test.js");
      await api(scriptUrl,cf,"PUT",form);
      const settings = await api(scriptUrl+"/script-settings",cf);
      assert.ok(settings.tags?.includes("eavechat-"+task.id),"Test Worker ownership not confirmed");
    }
    async function removeModelTestWorker(task) {
      if (!db.prepare("SELECT id FROM model_test_workers WHERE id=?").get(task.id)) return;
      const url = apiBase+"/scripts/eave-"+task.id.slice(0,16);
      const settings = await api(url+"/script-settings",cf).catch(error => {
        if (!error.message.endsWith(" HTTP 404")) throw error;
      });
      if (settings?.tags?.includes("eavechat-"+task.id)) await api(url,cf,"DELETE");
      await absent(url+"/script-settings",cf);
      db.prepare("DELETE FROM model_test_workers WHERE id=?").run(task.id);
    }
    async function verifyCompute(provider, current, workersMax, idleTimeout) {
      const config = provider === "runpod" ? await api(rp+"/"+current.endpoint,runpodKey)
        : await modal({...await modalState(env,current),action:"check-compute"});
      for (const [key,value] of Object.entries({workersMin:0,workersMax,idleTimeout}))
        assert.equal(config[key],value,provider+" cloud setting "+key);
    }
    async function providerGone(provider, endpoint, state) {
      if (provider === "runpod" && endpoint) await absent(rp+"/"+endpoint,runpodKey);
      if (state?.environment) {
        const result = await modal({...state,action:"check-clean",token:modalKey});
        assert.ok(result.ok,"Modal App or Proxy Token deletion unconfirmed: "+safe(result.error ?? "still present"));
      }
    }
    async function clean(provider, task, ui) {
      let current = row(task);
      if (!current) return;
      if (["creating","publishing","cleaning"].includes(current.phase))
        db.prepare("UPDATE jobs SET phase=? WHERE id=?").run(current.phase === "cleaning" ? "cleanup_error" : "error",task.id);
      const saved = db.prepare("SELECT modal FROM cleanup_checks WHERE id=?").get(task.id);
      const state = current.modal_state ? await modalState(env,current) : JSON.parse(saved?.modal ?? "null");
      if (state && !saved) {
        const {name,endpointId,environment,proxyName} = state;
        db.prepare("INSERT INTO cleanup_checks VALUES(?,?)").run(task.id,JSON.stringify({name,endpointId,environment,proxyName}));
      }
      let endpoint = current.endpoint;
      let endpointInput;
      if (provider === "runpod" && current.started_create && !endpoint) {
        const listed = await api(rp,runpodKey);
        const matches = (Array.isArray(listed) ? listed : listed.endpoints ?? []).filter(item => item.name === current.name);
        assert.equal(matches.length,1,"Runpod creation result uncertain; no unique exact-name match");
        endpoint = endpointInput = matches[0].id;
      }
      if (current.phase !== "removed") {
        if (ui && !endpointInput && current.phase !== "cleanup_error") {
          try { await ui.cleanup(current.name,cf); }
          catch (error) { console.error("Browser cleanup:",safe(error)); process.exitCode = 1; }
          await Promise.all(active);
        }
        if (row(task).phase !== "removed") {
          await call(task,"cleanup",{confirm:current.name,cf,rp:provider === "runpod" ? runpodKey : modalKey,endpoint:endpointInput});
          await complete(task,"removed");
        }
      }
      await absent(apiBase+"/scripts/"+current.name+"/script-settings",cf);
      await providerGone(provider,endpoint,state);
      console.log(provider,"cleanup verified");
    }
    if (browserMode) {
      const {openDeployment} = await import("./live-browser.mjs");
      const {pins} = await import("../platform/huggingface.mjs");
      for (const {provider,task} of tasks) {
        const pinnedModel = "0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF";
        const model = provider === "runpod" || scenario?.startsWith("model-") ? pinnedModel : "Qwen/Qwen3.5-4B";
        const gpu = provider === "runpod" ? "ADA_48_PRO" : "L4";
        const pin = pins[model];
        let ui;
        try {
          if (cloudflareFixture) {
            await call(task,"create",{account,cf,ownerHash:await hash(task.owner),provider,model,
              rp:provider === "runpod" ? runpodKey : modalKey,saveCredentials:true});
            workflows.delete(task.id+"-0");
            const job = row(task);
            const scriptUrl = apiBase+"/scripts/"+job.name;
            db.prepare("UPDATE jobs SET url=? WHERE id=?").run("https://"+job.name+"."+subdomain+".workers.dev",task.id);
            await putTestWorker(task,scriptUrl,'export default { fetch() { return new Response("smoke"); } }');
            if (scenario === "tab-conflict") {
              db.prepare("UPDATE jobs SET phase='ready',envelope=NULL WHERE id=?").run(task.id);
              const config = {origin,task,resume:true,dispatch:request => browserDispatch(request,task)};
              ui = await openDeployment(config);
              const other = await openDeployment(config);
              let release;
              cleanupGate = new Promise(resolve => { release = resolve; });
              const cleaning = ui.cleanup(job.name,cf);
              void cleaning.catch(() => {});
              try {
                await ui.page.locator("#panel-title",{hasText:"正在清理部署"}).waitFor();
                const conflict = other.page.waitForResponse(response => response.url().endsWith("/upgrade"));
                await other.upgrade(cf,{conflict:true});
                assert.equal((await conflict).status(),409);
                assert.equal(await other.page.getByRole("button",{name:"保存、升级并验证"}).count(),0);
                assert.equal(row(task).attempt,1);
              } finally {
                release();
                cleanupGate = undefined;
                await cleaning.finally(() => other.close());
              }
              await absent(scriptUrl+"/script-settings",cf);
              assert.equal(uploads.get(job.name),1);
              assert.equal(unexpectedGpuCalls,0);
              console.log("Two tabs shared the real deployment state; only cleanup ran");
              continue;
            }
            if (scenario === "credential-replacement") {
              const result = await modal({action:"preflight",token:modalKey});
              assert.ok(result.ok && result.environment,"Modal preflight failed: "+safe(result.error ?? "no environment"));
              const state = await modalState(env,row(task));
              state.environment = result.environment;
              db.prepare("UPDATE jobs SET phase='ready',endpoint=?,envelope=NULL,modal_state=? WHERE id=?").run(
                "https://test-without-gpu.modal.run",await seal(env.VAULT_KEY,"modal/"+task.id,state),task.id);
              ui = await openDeployment({origin,task,resume:true,dispatch:request => browserDispatch(request,task)});
              const invalid = "ak-"+randomBytes(14).toString("hex")+".as-"+randomBytes(21).toString("hex");
              secrets.push(invalid);
              await ui.upgrade(cf,{rp:invalid});
              assert.equal(await ui.stage(),"部署需要处理");
              await ui.error(expectedErrors[scenario]);
              assert.ok((await modalState(env,row(task))).token === modalKey,"Saved Modal token changed");
              await ui.cleanup(job.name,cf);
              assert.deepEqual(credentialCalls,[{action:"validate",original:false},{action:"cleanup",original:true}]);
              await providerGone(provider,null,state);
              await absent(scriptUrl+"/script-settings",cf);
              assert.equal(uploads.get(job.name),1);
              console.log("Modal rejected the replacement credential; browser cleanup used the original credential");
              continue;
            }
            if (scenario === "worker-cleanup-retry") {
              db.prepare("UPDATE jobs SET phase='ready',envelope=NULL WHERE id=?").run(task.id);
              ui = await openDeployment({origin,task,resume:true,dispatch:request => browserDispatch(request,task)});
              await ui.cleanup(job.name,randomBytes(30).toString("hex"),{expected:"清理未完成"});
              await ui.error(expectedErrors[scenario]);
              assert.equal(await ui.page.locator("form.setup").count(),0);
              assert.equal(await ui.page.getByRole("button",{name:"保存、升级并验证"}).count(),0);
              assert.ok((await api(scriptUrl+"/script-settings",cf)).tags.includes("eavechat-"+task.id));
              await ui.cleanup(job.name,cf,{resume:true});
              await absent(scriptUrl+"/script-settings",cf);
              assert.equal(unexpectedGpuCalls,0);
              console.log(provider,"real Cloudflare token rejection and resumed Worker cleanup verified");
              continue;
            }
            await api(scriptUrl,cf,"DELETE");
            await absent(scriptUrl+"/script-settings",cf);
            db.prepare("UPDATE jobs SET phase='ready',endpoint=?,envelope=NULL WHERE id=?").run(
              provider === "runpod" ? "test-endpoint-without-gpu" : "https://test-without-gpu.modal.run",task.id);
            ui = await openDeployment({origin,task,resume:true,dispatch:request => browserDispatch(request,task)});
            const before = JSON.parse(row(task).runpod_settings);
            const changedGPU = provider === "runpod" ? "ADA_24" : "L40S";
            await ui.upgrade(cf,{gpu:changedGPU,gpuCount:2,idleTimeout:90});
            assert.equal(await ui.stage(),"部署需要处理");
            await ui.error(expectedErrors[scenario]);
            assert.deepEqual(JSON.parse(row(task).runpod_settings),before);
            assert.deepEqual(JSON.parse(row(task).pending_compute),
              {...before,gpuIds:changedGPU,gpuCount:2,workersMin:0,workersMax:2,idleTimeout:90});
            assert.equal(unexpectedGpuCalls,0);
            assert.equal(uploads.get(job.name),1);
            console.log(provider,"real Cloudflare Worker missing; upgrade blocked before calling GPU provider");
            continue;
          }
          if (scenario === "model-missing") pins[model] = {repo:RUNPOD_MODEL,revision:"0".repeat(40)};
          if (scenario === "model-restricted" || scenario === "model-restricted-edge")
            pins[model] = {repo:"meta-llama/Llama-3.1-8B-Instruct",revision:"main"};
          if (scenario === "model-restricted-edge") {
            const name = "eave-"+task.id.slice(0,16);
            const scriptUrl = apiBase+"/scripts/"+name;
            const key = randomBytes(32).toString("hex");
            secrets.push(key);
            modelEdge = {key,url:"https://"+name+"."+subdomain+".workers.dev"};
            db.prepare("INSERT INTO model_test_workers VALUES(?)").run(task.id);
            await putTestWorker(task,scriptUrl,`
              export default { async fetch(request, env) {
                if (request.headers.get("Authorization") !== "Bearer " + env.SMOKE_KEY)
                  return new Response(null,{status:404});
                const response = await fetch(${JSON.stringify(gatedSource)}, {signal:AbortSignal.timeout(12000)});
                return new Response(response.body, {status:response.status,
                  headers:{"Content-Type":"application/json","X-Eave-Model-Fixture":"1"}});
              } };
            `,[{type:"secret_text",name:"SMOKE_KEY",text:key}]);
            await api(scriptUrl+"/subdomain",cf,"POST",{enabled:true,previews_enabled:false});
          }
          main.data = baseline;
          ui = await openDeployment({origin,task,dispatch:request => browserDispatch(request,task)});
          await ui.create({provider,model,gpu,account,
            cf:scenario === "worker-access" ? randomBytes(30).toString("hex") : cf,
            rp:provider === "runpod" ? runpodKey : modalKey});
          let initial = await ui.stage();
          if (scenario === "probe-resume") {
            assert.equal(initial,"部署需要处理",row(task)?.message);
            await ui.error(expectedErrors[scenario]);
            assert.equal(probeSubmissions,1);
            assert.equal(probeIDs.size,1);
            blockProbe = false;
            await ui.resumeDeploy(cf);
            initial = await ui.stage();
            assert.equal(probeSubmissions,1);
            assert.equal(probeIDs.size,1);
          }
          if (scenario && !["worker-missing","cleanup-interrupted","publish-retry","probe-resume"].includes(scenario)) {
            assert.equal(initial,"部署需要处理");
            await ui.error(expectedErrors[scenario]);
            console.log(provider,scenario,"verified in Playwright");
          } else {
            assert.equal(initial,"聊天网站已就绪",row(task)?.message || initial);
            const created = row(task);
            await verifyCompute(provider,created,1,30);
            const chat = await ui.chat(created.url,task.owner);
            const code = "SMOKE"+randomBytes(3).toString("hex").toUpperCase();
            await chat.send("Remember this exact code for later: "+code+". Reply only OK.");
            assert.ok((await chat.send("Repeat only the exact code from the first message.")).includes(code));
            const history = await chat.history();
            main.data = original;
            if (scenario === "worker-missing") {
              await api(apiBase+"/scripts/"+created.name,cf,"DELETE");
              await absent(apiBase+"/scripts/"+created.name+"/script-settings",cf);
            }
            if (scenario === "publish-retry") {
              rejectNextPublish = true;
              countScale = true;
            }
            await ui.upgrade(cf);
            if (scenario === "publish-retry") {
              assert.equal(await ui.stage(),"部署需要处理",row(task)?.message);
              await ui.error(expectedErrors[scenario]);
              await ui.page.getByText("下方是供应商已确认的算力设置。可以按当前设置继续部署。",{exact:true}).waitFor();
              await verifyCompute(provider,row(task),2,45);
              assert.equal(scaleCalls,1);
              assert.equal(uploads.get(created.name),1);
              await ui.resumeDeploy(cf);
            }
            if (scenario === "worker-missing") {
              assert.equal(await ui.stage(),"部署需要处理");
              await ui.error(expectedErrors[scenario]);
              assert.equal(uploads.get(created.name),1);
              await verifyCompute(provider,row(task),1,30);
            } else {
              assert.equal(await ui.stage(),"聊天网站已就绪",row(task)?.message);
              if (scenario === "publish-retry") assert.equal(scaleCalls,1);
              await verifyCompute(provider,row(task),2,45);
              assert.equal(uploads.get(created.name),2);
              assert.ok((await (await cloud(task,"/")).text()).includes("<title>EaveChat</title>"));
              await chat.reload(history.length);
              assert.deepEqual(await chat.history(),history);
              assert.ok((await chat.send("Output only the exact code I asked you to remember.")).includes(code));
            }
            if (scenario === "cleanup-interrupted") {
              const state = created.modal_state && await modalState(env,created);
              await ui.cleanup(created.name,randomBytes(30).toString("hex"),{expected:"清理未完成"});
              await ui.error(expectedErrors[scenario]);
              await providerGone(provider,created.endpoint,state);
              assert.ok((await api(apiBase+"/scripts/"+created.name+"/script-settings",cf)).tags.includes("eavechat-"+task.id));
              assert.equal(await ui.page.locator("form.setup").count(),0);
              assert.equal(await ui.page.getByRole("button",{name:"保存、升级并验证"}).count(),0);
              await ui.cleanup(created.name,cf,{resume:true});
              await providerGone(provider,created.endpoint,state);
            }
            console.log(provider,scenario ?? "deployment, chat and upgrade","verified in Playwright");
          }
        } catch (error) {
          console.error(provider,safe(error),error.cause?.code ?? "",row(task)?.message ? safe(row(task).message) : "");
          process.exitCode = 1;
        } finally {
          if (scenario === "model-missing" || scenario === "model-restricted" || scenario === "model-restricted-edge") pins[model] = pin;
          countScale = false;
          rejectNextPublish = false;
          await Promise.all(active);
          // This fixture reserves a database slot and a Cloudflare Worker only.
          if (cloudflareFixture && row(task)) {
            db.prepare("UPDATE jobs SET endpoint=NULL WHERE id=?").run(task.id);
            await ui?.close();
            ui = undefined;
          }
          try { await clean(provider,task,ui); } catch (error) {
            console.error(provider,"cleanup pending",safe(error));
            process.exitCode = 1;
          } finally {
            try {
              await removeModelTestWorker(task);
            } catch (error) {
              console.error("Model validation Worker cleanup pending",safe(error));
              process.exitCode = 1;
            }
            await ui?.close();
          }
        }
      }
      return;
    }
    for (const {provider,task} of tasks) {
      if (!recovery) {
        try {
          await checks([provider]);
          const gpu = provider === "runpod" ? "ADA_24" : "L4";
          const option = provider === "runpod" ? "runpod" : "compute";
          const compute = {gpuIds:gpu,gpuCount:1,workersMin:0,workersMax:1,idleTimeout:30};
          main.data = baseline;
          await call(task,"create",{account,cf,ownerHash:await hash(task.owner),provider,
            model:provider === "runpod" ? RUNPOD_MODEL : "Qwen/Qwen3.5-4B",
            rp:provider === "runpod" ? runpodKey : modalKey,saveCredentials:true,[option]:compute});
          const created = await complete(task,"ready");
          await verifyCompute(provider,row(task),1,30);
          console.log(provider,"deployed",created.name);
          assert.ok((await (await cloud(task,"/")).text()).includes(oldTitle));
          const code = "SMOKE"+randomBytes(3).toString("hex").toUpperCase();
          await send(task,"Remember this exact code for later: "+code+". Reply only OK.");
          const before = await send(task,"Repeat the exact code I gave you in the previous message. Output only that code.");
          assert.ok(before.text.includes(code),"Second reply did not recover the first turn");
          console.log(provider,"two turns received and context verified");
          main.data = original;
          await call(task,"upgrade",{cf,[option]:{workersMin:0,workersMax:2,idleTimeout:45}});
          const upgraded = await complete(task,"ready");
          assert.equal(upgraded.computeSettings.workersMin,0);
          assert.equal(upgraded.computeSettings.workersMax,2);
          assert.equal(upgraded.computeSettings.idleTimeout,45);
          await verifyCompute(provider,row(task),2,45);
          assert.equal(upgraded.endpoint,created.endpoint);
          assert.equal(uploads.get(created.name),2);
          assert.ok((await (await cloud(task,"/")).text()).includes("<title>EaveChat</title>"));
          const history = await (await cloud(task,chatPath+"get-messages")).json();
          assert.deepEqual(history,before.reply);
          const after = await send(task,"What exact code did I ask you to remember? Output only the code.");
          assert.ok(after.text.includes(code),"Reply after upgrade lost conversation context");
          console.log(provider,"update and post-update conversation verified");
        } catch (error) {
          console.error(provider,safe(error),error.cause?.code ?? "");
          process.exitCode = 1;
        }
      }
      try { await clean(provider,task); } catch (error) {
        console.error(provider,"cleanup pending",safe(error));
        process.exitCode = 1;
      } finally {
        try { await removeModelTestWorker(task); } catch (error) {
          console.error("Model validation Worker cleanup pending",safe(error));
          process.exitCode = 1;
        }
      }
    }
  } finally {
    db.close();
    globalThis.fetch = realFetch;
  }
}
