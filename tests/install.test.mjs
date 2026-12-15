// Exercise the real HTTP handlers and workflow against SQLite and virtual cloud accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { pins, resolveModel } from "../platform/huggingface.mjs";
import { readFileSync } from "node:fs";
import { randomKey, hash, seal, unseal, endpointSpec, RUNPOD_MODEL, VLLM_IMAGE } from "../platform/core.mjs";
registerHooks({
  resolve(url, ctx, next) {
    if (url === "cloudflare:workers")
      return {
        url: "data:text/javascript,export class WorkflowEntrypoint {}",
        shortCircuit: true,
      };
    if (url.includes("/build/tenant-modules"))
      return {
        url: "data:text/javascript,export const modules=[]",
        shortCircuit: true,
      };
    if (url.includes("/build/site-page"))
      return {
        url: "data:text/javascript,export const page={}",
        shortCircuit: true,
      };
    return next(url, ctx);
  },
});
const { default: site, Install } = await import("../platform/worker.mjs");
const origin = "https://install.example";
const ggufModel = "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF";
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(
    readFileSync(new URL("../platform/schema.sql", import.meta.url), "utf8"),
  );
  const queued = [];
  const instances = new Set();
  const env = {
    VAULT_KEY: btoa("k".repeat(32)),
    DB: {
      prepare: (s) => ({
        bind: (...args) => ({
          first: async () => db.prepare(s).get(...args),
          all: async () => ({results:db.prepare(s).all(...args)}),
          run: async () => ({ meta: db.prepare(s).run(...args) }),
        }),
      }),
    },
    NEW_INSTALLS: { limit: async () => ({ success: true }) },
    INSTALL: {
      create: async (job) => {
        if (instances.has(job.id)) throw Error("already exists");
        instances.add(job.id);
        queued.push(job);
      },
      get: async (id) => ({
        status: async () => {
          if (!instances.has(id)) throw Error("not found");
          return { status: "queued" };
        },
      }),
    },
  };
  const headers = {
    Authorization: "Bearer " + randomKey(),
    Origin: origin,
    "Content-Type": "application/json",
  };
  const http = async (path, body, override = {}) =>
    site.fetch(
      new Request(origin + path, {
        method: body ? "POST" : "GET",
        headers: { ...headers, ...override },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
  const advance = async (step = { do: (_, a, b) => (b || a)(), sleep: async () => {} }) => {
    const runner = new Install();
    runner.env = env;
    return runner.run(
      { payload: queued.shift().params },
      step,
    );
  };
  return { http, advance, db, queued, headers, env };
}
const credentials = {
  account: "a".repeat(32),
  ownerHash: randomKey(),
  cf: "cf-token-1",
  rp: "rp-token-1",
};
const okay = (body) => Response.json(body);
const vllmCatalog = () => okay({
  id: RUNPOD_MODEL, sha: pins[RUNPOD_MODEL].revision,
  siblings: ["config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"]
    .map(rfilename => ({ rfilename })),
});
const movedFiles = pins[ggufModel].hashes.map((sha256, i) => ({
  rfilename: `moved/weights-0000${i+1}-of-00002.gguf`, lfs: { sha256 },
}));
test("vLLM requires the pinned commit and a complete safetensors set", async t => {
  const info = await vllmCatalog().json();
  let missing = false;
  t.mock.method(globalThis, "fetch", async () => missing ? new Response(null,{status:404}) : okay(info));
  info.sha = "0".repeat(40);
  await assert.rejects(resolveModel(RUNPOD_MODEL), /指定模型版本/);
  info.sha = pins[RUNPOD_MODEL].revision;
  info.siblings.pop();
  await assert.rejects(resolveModel(RUNPOD_MODEL), /分片缺失/);
  missing = true;
  await assert.rejects(resolveModel(RUNPOD_MODEL), {
    status:"missing", message:"Hugging Face 找不到此模型或版本。请检查模型来源，或选择其他模型。",
  });
});
test("recover moved GGUF shards only with identical weights, pin the new canonical URL", async t => {
  const sha = "b".repeat(40);
  const id = "OS-Software/renamed";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers, undefined);
    if (url.includes("/revision/")) return new Response(null, {status:404});
    return okay({id, sha, siblings:movedFiles});
  });
  const source = await resolveModel(ggufModel);
  const spec = endpointSpec("test", undefined, ggufModel, source);
  const env = Object.fromEntries(spec.template.env.map(({key,value}) => [key,value]));
  assert.equal(env.LLAMA_ARG_MODEL_URL, `https://huggingface.co/${id}/resolve/${sha}/${movedFiles[0].rfilename}`);
  assert.equal(env.LLAMA_ARG_ALIAS, ggufModel);
});
test("preflight failures leave the Runpod creation claim available for retry", async t => {
  const {http,advance,db} = setup();
  t.after(() => db.close());
  const {id} = await (await http("/jobs", {...credentials, model:ggufModel})).json();
  let siblings = movedFiles.slice(0,1);
  let creates = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return new Response(null,{status:404});
    if (url.startsWith("https://huggingface.co/")) {
      if (!siblings) throw Error("timeout");
      return okay({id:ggufModel,sha:pins[ggufModel].revision,siblings});
    }
    if (url.endsWith("/graphql")) creates++;
    return okay([]);
  });
  await assert.rejects(advance(), /分片缺失/);
  siblings = [movedFiles[0], {...movedFiles[1], lfs:{sha256:"a".repeat(64)}}];
  await http("/jobs/"+id+"/advance",credentials);
  await assert.rejects(advance(), /权重已变化/);
  siblings = null;
  await http("/jobs/"+id+"/advance",credentials);
  await assert.rejects(advance(), /无法连接 Hugging Face/);
  assert.equal(creates,0);
  assert.equal(db.prepare("SELECT started_create FROM jobs").get().started_create,0);
});

test("model access and moved weight mismatches leave the GPU creation claim unused", async t => {
  const {http,advance,db,env} = setup();
  t.after(() => db.close());
  env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
  env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
  const {id} = await (await http("/jobs",{
    ...credentials,provider:"modal",model:ggufModel,rp:"ak-test.as-secret",
  })).json();
  let restricted = true;
  t.mock.method(globalThis,"fetch",async url => {
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return new Response(null,{status:404});
    assert.ok(url.startsWith("https://huggingface.co/"),"Unexpected provisioning call");
    if (restricted) return new Response(null,{status:403});
    if (url.includes("/revision/")) return new Response(null,{status:404});
    return okay({id:"OS-Software/renamed",sha:"b".repeat(40),siblings:movedFiles.map((file,index) =>
      index ? {...file,lfs:{sha256:"0".repeat(64)}} : file)});
  });
  await assert.rejects(advance(),/模型访问受限/);
  restricted = false;
  assert.equal((await http("/jobs/"+id+"/advance",{})).status,200);
  await assert.rejects(advance(),/模型分片缺失或权重已变化/);
  assert.deepEqual({...db.prepare("SELECT endpoint,started_create,phase FROM jobs").get()},
    {endpoint:null,started_create:0,phase:"error"});
});
test("GGUF deployment, scheduled source drift and recovery reach the linked account without redeployment", async t => {
  const {http,db,env,headers,advance} = setup();
  t.after(()=>db.close());
  env.SUPABASE_URL = "https://auth.test";
  env.SUPABASE_PUBLISHABLE_KEY = "public";
  const job = await (await http("/jobs",{...credentials,model:ggufModel})).json();
  const pin = pins[ggufModel];
  const source = {repo:pin.repo,revision:pin.revision,file:movedFiles[0].rfilename,hashes:pin.hashes};
  let files = movedFiles;
  let creates = 0;
  let uploaded;
  let modelURL;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if (url.startsWith("https://huggingface.co/api/models/")) {
      if (!url.includes(pin.repo)) return new Response(null,{status:503});
      return okay({id:pin.repo,sha:pin.revision,siblings:files});
    }
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return new Response(null,{status:404});
    if (url.endsWith("/v2/serverless")) return okay([]);
    if (url.endsWith("/graphql")) {
      creates++;
      const {template} = JSON.parse(init.body).variables.input;
      modelURL = template.env.find(e=>e.key==="LLAMA_ARG_MODEL_URL").value;
      return okay({data:{saveEndpoint:{id:"gpu-demo"}}});
    }
    if (url.endsWith("/v2/serverless/gpu-demo"))
      return okay({id:"gpu-demo",name:job.name,image:endpointSpec(job.name,undefined,ggufModel).template.imageName});
    if (init.method==="PUT") {
      const {bindings} = JSON.parse(await init.body.get("metadata").text());
      uploaded = JSON.parse(bindings.find(b=>b.name==="MODEL_SOURCE").text);
    }
    if (url.endsWith("/verify")) {
      if (init.method==="HEAD") return new Response(null,{status:204});
      return okay(JSON.parse(init.body).id ? {ready:true} : {id:"probe-demo"});
    }
    if (url.endsWith("/auth/v1/user")) return okay({id:"user",email_confirmed_at:"confirmed"});
    if (url.endsWith("/usage")) return okay({period:"2026-12",endpoint:"idle",balance:0,status:"payment"});
    return okay({success:true,result:{}});
  });
  await advance();
  assert.deepEqual(uploaded,source);
  assert.equal(modelURL,`https://huggingface.co/${source.repo}/resolve/${source.revision}/${source.file}`);
  const account = body=>http("/jobs/usage",body,{Authorization:"Bearer test-user"});
  assert.equal((await account({id:job.id,key:headers.Authorization.slice(7)})).status,200);
  for (const [status,siblings] of [
    ["ok",movedFiles],["moved",movedFiles.map(f=>({...f,rfilename:"archive/"+f.rfilename}))],
    ["weights",movedFiles.slice(0,1)],["ok",movedFiles],
  ]) {
    files = siblings;
    await site.scheduled({scheduledTime:Date.UTC(2026,11,1,6)},env);
    const [item] = (await (await account()).json()).items;
    assert.equal(item.phase,"ready");
    assert.equal(item.health.status,status);
    assert.equal(item.health.file,source.file);
    assert.equal(item.health.revision,source.revision);
    assert.equal(item.usage.status,"payment");
    assert.equal(item.usage.endpoint,"idle");
  }
  assert.equal(creates,1);
});
test("scheduled checks deduplicate snapshots, preserve cleanup and isolate upstream failures", async t => {
  const {env,db,http} = setup();
  t.after(() => db.close());
  await http("/jobs",credentials);
  await http("/jobs",credentials,{Authorization:"Bearer "+randomKey()});
  const source = JSON.stringify({repo:"example/older",revision:"b".repeat(40),
    file:"old/weights-00001-of-00002.gguf",hashes:pins[ggufModel].hashes});
  db.prepare("UPDATE jobs SET model_source=?,endpoint='test',expires=0").run(source);
  let calls = 0;
  t.mock.method(globalThis,"fetch",async (url,init) => {
    calls++;
    assert.ok(url.startsWith("https://huggingface.co/api/models/"));
    assert.equal(init.headers,undefined);
    if (url.includes("example/older")) return okay({id:"example/older",sha:"b".repeat(40),siblings:movedFiles});
    if (url.includes(RUNPOD_MODEL)) return vllmCatalog();
    return new Response(null,{status:503});
  });
  await site.scheduled({scheduledTime:Date.UTC(2026,11,1,5,45)},env);
  assert.equal(calls,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE envelope IS NOT NULL").get().n,0);
  await site.scheduled({scheduledTime:Date.UTC(2026,11,1,6)},env);
  assert.equal(calls,Object.keys(pins).length+1);
  const rows = db.prepare("SELECT * FROM model_checks").all();
  assert.equal(rows.length,calls);
  assert.equal(rows.find(row=>row.source===source).status,"moved");
  assert.equal(rows.find(row=>row.source.includes(RUNPOD_MODEL)).status,"ok");
  assert.ok(rows.some(row=>row.status==="unknown"));
});
test("account usage requires verified identity and management proof, never returns secrets", async t => {
  const {http,db,env,headers} = setup();
  t.after(() => db.close());
  const {id} = await (await http("/jobs", credentials)).json();
  db.exec("UPDATE jobs SET phase='ready', url='https://demo.example.workers.dev'");
  env.SUPABASE_URL = "https://auth.test";
  env.SUPABASE_PUBLISHABLE_KEY = "public";
  const key = headers.Authorization.slice(7);
  t.mock.method(globalThis, "fetch", async (url,init) => {
    if (url === "https://auth.test/auth/v1/user") {
      if (init.headers.Authorization === "Bearer invalid") return new Response(null,{status:401});
      return okay({id:init.headers.Authorization,email_confirmed_at:"confirmed"});
    }
    assert.equal(url,"https://demo.example.workers.dev/usage");
    assert.equal(init.headers.Authorization,"Bearer " + await hash("usage/" + await hash(key)));
    return okay({period:"2026-12",input:10,output:5,status:"ok",private:"secret"});
  });
  const account = (token,body) => http("/jobs/usage",body,{ Authorization:"Bearer "+token });
  assert.equal((await account("invalid")).status,401);
  assert.equal((await account("one",{id,key:randomKey()})).status,403);
  assert.equal((await account("one",{id,key})).status,200);
  assert.equal((await account("two",{id,key})).status,409);
  assert.deepEqual((await (await account("two")).json()).items,[]);
  const {items} = await (await account("one")).json();
  assert.deepEqual(items[0].usage,{period:"2026-12",input:10,output:5,status:"ok"});
  assert.equal(items[0].access_hash,undefined);
  assert.equal(items[0].health,undefined);
  const source = JSON.stringify({...pins[ggufModel],file:"v2/demo.gguf"});
  db.prepare("UPDATE jobs SET model_source=?").run(source);
  db.prepare("INSERT INTO model_checks VALUES(?,?,?)").run(source,"moved",Date.now());
  const current = (await (await account("one")).json()).items[0].health;
  assert.equal(current.status,"moved");
  assert.equal(current.shards,2);
  assert.equal(current.hashes,undefined);
  db.exec("UPDATE model_checks SET checked=1");
  assert.equal((await (await account("one")).json()).items[0].health.status,"stale");
  await account("one",{id,unlink:true});
  assert.deepEqual((await (await account("one")).json()).items,[]);
});
test("account usage batches eight Modal apps, caches per app and isolates credentials and environments", async t => {
  const {http, db, env} = setup();
  t.after(() => db.close());
  env.SUPABASE_URL = "https://auth.test";
  env.SUPABASE_PUBLISHABLE_KEY = "public";
  env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
  env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
  const uid = await hash(env.SUPABASE_URL+"/user");
  const states = [];
  async function provision(i, token = "ak-test.as-main", environment = "en-main") {
    const {id, state} = states[i];
    const blob = await seal(env.VAULT_KEY,"modal/"+id,{...state,token,environment});
    db.prepare("UPDATE jobs SET phase='ready',url=?,modal_state=? WHERE id=?")
      .run("https://demo-"+i+".example.workers.dev",blob,id);
  }
  for (let i=0; i<8; i++) {
    const job = await (await http("/jobs",{...credentials,provider:"modal",model:"Qwen/Qwen3.5-4B",rp:"ak-test.as-main"},
      {Authorization:"Bearer "+randomKey()})).json();
    states.push({id:job.id,state:{name:"eave-"+randomKey().slice(0,24),endpointId:"ap-"+i}});
    await provision(i);
    db.prepare("INSERT INTO usage_links(job_id,user_id) VALUES(?,?)").run(job.id,uid);
  }
  const batches = [];
  let now = Date.now();
  t.mock.method(Date,"now",()=>now);
  t.mock.method(globalThis,"fetch",async (url,init) => {
    if (url === env.SUPABASE_URL+"/auth/v1/user") return okay({id:"user",email_confirmed_at:"yes"});
    if (url !== env.MODAL_DEPLOY_URL) {
      assert.ok(url.endsWith("/usage?local=1"));
      return okay({period:"2026-12",input:23});
    }
    const body = JSON.parse(init.body);
    const apps = [body,...(body.otherApps ?? [])];
    batches.push(apps.length);
    if (body.token !== "ak-test.as-main") return okay({error:"access"});
    const bill = app => ({billed:Number(app.endpointId.slice(3)),endpoint:"idle",private:"hidden"});
    return okay({ok:true,workspaceBilled:body.environment === "en-main" ? 25 : 30,...bill(body),
      otherApps:Object.fromEntries(apps.slice(1).map(app => [app.name,bill(app)]))});
  });
  const usage = async () => (await (await http("/jobs/usage")).json()).items.map(item => item.usage);
  const first = await usage();
  assert.deepEqual(first.map(row => row.billed),[0,1,2,3,4,5,6,7]);
  assert.ok(first.every(row => row.workspaceBilled === 25 && row.input === 23 && !row.private));
  assert.deepEqual(await usage(),first);
  assert.deepEqual(batches,[8]);
  await provision(1,"ak-test.as-rotated");
  await provision(3,"ak-test.as-main","en-other");
  const changed = await usage();
  assert.equal(changed[1].billed,undefined);
  assert.equal(changed[1].input,23);
  assert.equal(changed[3].workspaceBilled,30);
  assert.deepEqual(batches,[8,1,1]);
  now += 61000;
  await usage();
  assert.deepEqual(batches.slice(3).sort(),[1,1,6]);
});

test("continuing Qwen4 waits for the new Worker before verifying the existing Hub endpoint", async () => {
  const { http, db, advance, queued, env } = setup();
  const previous = globalThis.fetch;
  try {
    const job = await (await http("/jobs", { ...credentials, model: ggufModel })).json();
    const { envelope } = db.prepare("SELECT envelope FROM jobs WHERE id=?").get(job.id);
    const oldKeys = await unseal(env.VAULT_KEY, job.id, envelope);
    queued.shift();
    db.prepare("UPDATE jobs SET phase='error',endpoint='original',url='https://chat.example' WHERE id=?").run(job.id);
    const image = endpointSpec(job.name, undefined, ggufModel).template.imageName;
    let probes = 0;
    let headChecks = 0;
    let newKey;
    globalThis.fetch = async (url, request) => {
      if (url.endsWith("/v2/serverless/original")) {
        assert.equal(request.method, "GET");
        return okay({ id: "original", name: job.name, image });
      }
      if (url.endsWith("/script-settings")) return new Response(null, { status: 404 });
      if (request.method === "PUT") {
        const metadata = JSON.parse(await request.body.get("metadata").text());
        newKey = metadata.bindings.find(binding => binding.name === "VERIFY_KEY").text;
        assert.notEqual(newKey, oldKeys.verify);
      }
      if (url.endsWith("/verify")) {
        assert.equal(request.headers.Authorization, "Bearer " + newKey);
        if (request.method === "HEAD") return new Response(null, { status: ++headChecks === 1 ? 401 : 204 });
        assert.equal(headChecks, 2);
        if (JSON.parse(request.body).id) return okay({ ready: true });
        probes++;
        return okay({ id: "probe-existing-image" });
      }
      assert.doesNotMatch(url, /runpod/);
      return okay({});
    };
    assert.equal((await http("/jobs/" + job.id + "/advance", credentials)).status, 200);
    await advance({
      async do(name, options, operation) {
        if (name !== "wait for chat address") return (operation || options)();
        assert.ok(options.retries.limit > 0);
        await assert.rejects(operation(), /HTTP 401/);
        return operation();
      },
      sleep: async () => {},
    });
    const resumed = await (await http("/jobs/" + job.id)).json();
    assert.equal(resumed.endpoint, "original");
    assert.equal(resumed.phase, "ready");
    assert.equal(probes, 1);
  } finally {
    globalThis.fetch = previous;
    db.close();
  }
});
test("a Durable Object storage reset leaves an in-flight deployment recoverable", async () => {
  const { http, db, advance } = setup();
  const reset = "Internal error in Durable Object storage caused object to be reset; reference = test";
  try {
    const job = await (await http("/jobs", credentials)).json();
    await assert.rejects(advance({ async do() { throw new Error(reset); } }), /object to be reset/);
    assert.equal(db.prepare("SELECT phase FROM jobs WHERE id=?").get(job.id).phase, "creating");
  } finally {
    db.close();
  }
});
test("a missing installer migration reports a service error before starting a workflow", async () => {
  const { http, db, queued } = setup();
  try {
    db.exec("ALTER TABLE jobs DROP COLUMN provider");
    const result = await http("/jobs", credentials);
    assert.equal(result.status, 503);
    assert.match((await result.json()).error, /数据库尚未完成迁移/);
    assert.equal(queued.length, 0);
  } finally {
    db.close();
  }
});
test("pending compute migration preserves existing jobs and is required before new installs", async t => {
  const { http, db, queued } = setup();
  t.after(() => db.close());
  const original = await (await http("/jobs", credentials)).json();
  const before = db.prepare("SELECT envelope,runpod_settings FROM jobs").get();
  db.exec("ALTER TABLE jobs DROP COLUMN pending_compute");
  const header = {Authorization:"Bearer "+randomKey()};
  assert.equal((await http("/jobs",credentials,header)).status,503);
  assert.equal(queued.length,1);
  db.exec(readFileSync(new URL("../platform/add-pending-compute.sql",import.meta.url),"utf8"));
  assert.deepEqual(db.prepare("SELECT envelope,runpod_settings FROM jobs").get(),before);
  assert.equal((await (await http("/jobs/"+original.id)).json()).pendingCompute,null);
  assert.equal((await http("/jobs",credentials,header)).status,201);
});
test("concurrent deployment submissions and a retry share one job and workflow", async () => {
  const { http, db, queued } = setup();
  const responses = await Promise.all(Array.from({ length: 4 }, () => http("/jobs", credentials)));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 200, 201]);
  const jobs = await Promise.all(responses.map(response => response.json()));
  const retry = await http("/jobs", credentials);
  assert.equal(retry.status, 200);
  const { id } = await retry.json();
  assert.ok(jobs.every(job => job.id === id));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 1);
  assert.equal(queued.length, 1);
});
test("simultaneous cleanup and upgrade start only one workflow and the other request gets a conflict", async t => {
  const {http,db,queued} = setup();
  t.after(() => db.close());
  const {id,name} = await (await http("/jobs",{...credentials,saveCredentials:true})).json();
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready',endpoint='demo',url='https://chat.example',envelope=NULL");
  const path = "/jobs/"+id;
  const results = await Promise.all([
    http(path+"/upgrade",{cf:credentials.cf,runpod:{workersMax:2}}),
    http(path+"/cleanup",{cf:credentials.cf,confirm:name}),
  ]);
  assert.deepEqual(results.map(response => response.status).sort(),[200,409]);
  assert.equal(queued.length,1);
  const status = await (await http(path)).json();
  assert.equal(status.phase,results[0].ok ? "publishing" : "cleaning");
  assert.equal(queued[0].params.stage,results[0].ok ? "publish" : "cleanup");
});
test("a lost create response cannot silently switch provider, model, account or settings", async t => {
  const { http, db, queued, env } = setup();
  t.after(() => db.close());
  env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
  env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
  const original = await (await http("/jobs", credentials)).json();
  const equivalent = {...credentials, provider:"runpod", model:RUNPOD_MODEL, runpod:{workersMax:1,gpuCount:1}};
  assert.equal((await http("/jobs", equivalent)).status,200);
  for (const change of [
    {provider:"modal", model:"Qwen/Qwen3.5-4B", rp:"ak-owner.as-secret"},
    {model:ggufModel}, {account:"b".repeat(32)}, {runpod:{workersMax:3}}, {saveCredentials:true},
  ]) {
    const response = await http("/jobs", {...credentials,...change});
    assert.equal(response.status,409);
    const {existing} = await response.json();
    assert.deepEqual(existing,{id:original.id, name:original.name, provider:"runpod", model:RUNPOD_MODEL});
  }
  assert.equal(queued.length,1);
  const race = setup();
  t.after(() => race.db.close());
  const results = await Promise.all([1,3].map(workersMax => race.http("/jobs",{...credentials,runpod:{workersMax}})));
  assert.deepEqual(results.map(r => r.status).sort(),[201,409]);
  assert.equal(race.queued.length,1);
});
test("iOS can recover the deterministic job after a lost create response", async t => {
  const { env, headers, db } = setup();
  t.after(() => db.close());
  const native = new Headers(headers);
  native.delete("Origin");
  native.set("X-EaveChat-Client", "ios");
  const post = () => site.fetch(new Request(origin + "/jobs", {
    method: "POST", headers: native, body: JSON.stringify(credentials)
  }), env);
  assert.equal((await post()).status, 201);
  const id = (await hash("job/" + headers.Authorization.slice(7))).slice(0, 32);
  const recovered = await site.fetch(new Request(origin + "/jobs/" + id, { headers: native }), env);
  assert.equal((await recovered.json()).id, id);
  native.set("Origin", "https://other.example");
  assert.equal((await post()).status, 403);
});
test("iOS cleanup requires the instance name, reconciles unknown endpoints and retries only cleanup", async t => {
  const {env,headers,db,queued,advance} = setup();
  t.after(() => db.close());
  const native = new Headers(headers);
  native.delete("Origin");
  native.set("X-EaveChat-Client","ios");
  const call = (path,body) => site.fetch(new Request(origin+path,{
    headers:native, method:body ? "POST" : "GET", body:JSON.stringify(body),
  }),env);
  const job = await (await call("/jobs",credentials)).json();
  queued.shift();
  const path = "/jobs/"+job.id;
  const cleanup = body => call(path+"/cleanup",body);
  db.exec("UPDATE jobs SET phase='error',started_create=1,expires=0,envelope=NULL");
  const body = {confirm:job.name,cf:credentials.cf,rp:credentials.rp,endpoint:"gpu-test"};
  assert.equal((await cleanup({...body,cf:"",rp:""})).status,400);
  assert.equal((await cleanup({...body,endpoint:""})).status,409);
  let deletes = 0;
  t.mock.method(globalThis,"fetch",async (url,init) => {
    assert.ok(url.endsWith("/serverless/gpu-test"));
    if (init.method === "GET") return okay({id:"gpu-test",name:job.name,image:VLLM_IMAGE});
    assert.equal(init.method,"DELETE");
    if (++deletes === 1) return new Response(null,{status:403});
    return okay({});
  });
  assert.equal((await cleanup({...body,confirm:"wrong"})).status,400);
  assert.equal(queued.length,0);
  assert.equal((await (await cleanup(body)).json()).phase,"cleaning");
  await assert.rejects(advance(),/403/);
  assert.equal((await (await call(path)).json()).phase,"cleanup_error");
  assert.equal((await call(path+"/advance",credentials)).status,409);
  assert.equal((await cleanup({confirm:job.name,cf:"",rp:"replacement-key"})).status,200);
  await advance();
  assert.equal((await (await call(path)).json()).phase,"removed");
  assert.equal(deletes,2);
});
for (const mode of ["shared", "separate", "cold-start", "lost-status", "missing-probe", "missing-route"]) {
  const managementKey = "rp-secret-key";
  const inference = mode === "shared" ? "" : "separate-runtime-key";
  const runpod = mode === "separate"
    ? { gpuIds: "ADA_48_PRO", workersMin: 1, workersMax: 3, idleTimeout: 120 }
    : undefined;
  test("install through readiness: " + mode, async () => {
    const { http, advance, db, queued, headers } = setup();
    const old = globalThis.fetch;
    let created = 0;
    let ready = mode !== "cold-start";
    let offline = mode === "lost-status";
    let probes = 0;
    let addressChecks = 0;
    globalThis.fetch = async (url, init) => {
      if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
      if (url.endsWith("/script-settings")) return new Response(null, { status: 404 });
      if (url.endsWith("/workers/subdomain"))
        return okay({ success: true, result: { subdomain: "personal" } });
      if (url.endsWith("/v2/serverless")) return okay([]);
      if (url.endsWith("/v2/serverless/endpoint1")) return okay({ image: VLLM_IMAGE });
      if (url === "https://api.runpod.io/graphql") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer " + managementKey);
        const { query, variables } = JSON.parse(init.body);
        assert.match(query, /saveEndpoint/);
        assert.deepEqual(variables.input.modelReferences, ["https://huggingface.co/" + RUNPOD_MODEL + ":" + pins[RUNPOD_MODEL].revision]);
        const { gpuIds, workersMin, workersMax, idleTimeout } = variables.input;
        assert.deepEqual({ gpuIds, workersMin, workersMax, idleTimeout },
          runpod ?? { gpuIds: "ADA_24", workersMin: 0, workersMax: 1, idleTimeout: 60 });
        created++;
        return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
      }
      if (url.endsWith("/verify")) {
        if (init.method === "HEAD")
          return new Response(null, { status: ++addressChecks === 1 && mode === "shared" ? 404 : 204 });
        if (JSON.parse(init.body).id) {
          if (offline) throw Error("lost status");
          if (mode === "missing-probe" && probes === 1)
            return Response.json({source:"runpod",runpodStatus:404},{status:502});
          if (mode === "missing-route" && !ready) return new Response(null,{status:404});
          assert.equal(JSON.parse(init.body).id, "probe" + probes);
          return okay({ ready });
        }
        probes++;
        return okay({ id: "probe" + probes });
      }
      if (init.method === "PUT") {
        const { bindings } = JSON.parse(await init.body.get("metadata").text());
        assert.deepEqual(JSON.parse(bindings.find(b => b.name === "MODEL_SOURCE").text),
          {repo:RUNPOD_MODEL,revision:pins[RUNPOD_MODEL].revision});
        assert.deepEqual(
          bindings.find(({ name }) => name === "INFERENCE_KEY"),
          { type: "secret_text", name: "INFERENCE_KEY", text: inference || managementKey },
        );
        assert.deepEqual(
          bindings.find(({ name }) => name === "MODEL_NAME"),
          { type: "plain_text", name: "MODEL_NAME", text: RUNPOD_MODEL },
        );
      }
      return okay({ success: true, result: {} });
    };
    try {
      const b = {
        account: "a".repeat(32),
        ownerHash: await hash(randomKey()),
        cf: "cf-secret-key",
        rp: managementKey,
        inference,
        runpod,
      };
      assert.equal((await http("/jobs", { ...b, inference: "short" })).status, 400);
      assert.equal((await http("/jobs", { ...b, runpod: { workersMin: 2, workersMax: 1 } })).status, 400);
      const j = await (await http("/jobs", b)).json();
      assert.ok(j.id);
      await http("/jobs", b);
      assert.equal(queued.length, 1);
      const path = "/jobs/" + j.id;
      if (mode === "missing-probe" || mode === "missing-route") {
        ready = false;
        await assert.rejects(advance(), mode === "missing-probe" ? /重新验证.*推理费用/ : /verify 返回 HTTP 404/);
        const failed = await (await http(path)).json();
        assert.equal(failed.failure?.code, mode === "missing-probe" ? "missing_probe" : undefined);
        assert.equal(probes,1);
        assert.equal(queued.length,0);
        ready = true;
        assert.equal((await http(path + "/advance", {})).status,200);
      }
      if (offline) {
        await assert.rejects(advance(), /查询验证任务/);
        offline = false;
        assert.equal((await http(path + "/advance", {runpod:{...j.computeSettings,gpuCount:1}})).status, 200);
      }
      if (mode === "cold-start") {
        await assert.rejects(advance(), /GPU/);
        ready = true;
        assert.equal((await http(path + "/advance", {})).status, 200);
      }
      if (mode === "shared") {
        await advance({
          async do(name, options, operation) {
            if (name !== "wait for chat address") return (operation || options)();
            assert.equal(options.retries.limit, 8);
            await assert.rejects(operation(), /等待聊天网站就绪.*HTTP 404/);
            assert.equal(probes, 0);
            return operation();
          },
          sleep: async () => {},
        });
      } else {
        await advance();
      }
      const token = await hash("progress/" + await hash(headers.Authorization.slice(7)));
      const viewer = { Authorization: "Bearer " + token };
      assert.equal((await http(path, undefined, viewer)).status, 200);
      assert.equal((await http(path + "/cleanup", { confirm: j.name }, viewer)).status, 404);
      assert.equal(
        (await http(path, undefined, { Authorization: "Bearer " + randomKey() }))
          .status,
        404,
      );
      const result = await (await http(path)).json();
      assert.equal(result.phase, "ready");
      assert.equal(JSON.parse(db.prepare("SELECT model_source FROM jobs").get().model_source).revision,pins[RUNPOD_MODEL].revision);
      assert.ok(result.url.endsWith(".personal.workers.dev"));
      assert.equal(db.prepare("SELECT envelope FROM jobs").get().envelope, null);
      assert.equal(created, 1);
      assert.equal(probes, mode === "missing-probe" ? 2 : 1);
      assert.equal(addressChecks, ["shared","missing-probe"].includes(mode) ? 2 : 1);
    } finally {
      globalThis.fetch = old;
      db.close();
    }
  });
}
test("an uncertain endpoint create cannot issue a second billable POST", async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  let count = 0;
  let recoveredEndpoint;
  globalThis.fetch = async (url, req) => {
    if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url === "https://api.runpod.io/graphql") {
      count++;
      throw Error("provider timeout");
    }
    if (url.endsWith("/script-settings")) return new Response(null, {status:404});
    if (url.endsWith("/v2/serverless/recovered1")) return okay(recoveredEndpoint);
    return okay([]);
  };
  try {
    const j = await (
      await http("/jobs", {
        account: "a".repeat(32),
        ownerHash: await hash(randomKey()),
        cf: "cf-token-1",
        rp: "rp-token-1",
      })
    ).json();
    await assert.rejects(advance());
    assert.equal(count, 1);
    assert.equal((await (await http("/jobs/" + j.id)).json()).phase, "error");
    const path = "/jobs/" + j.id + "/advance";
    assert.equal((await http(path, {})).status, 409);
    recoveredEndpoint = { id: "recovered1", name: j.name };
    assert.equal((await http(path, { endpoint: recoveredEndpoint.id })).status, 400);
    recoveredEndpoint.image = VLLM_IMAGE;
    assert.equal((await http(path, { endpoint: recoveredEndpoint.id })).status, 200);
    assert.equal(count, 1);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});

test("an unconfirmed Runpod creation can be closed without any cloud action after explicit confirmation", async t => {
  const {http,db,env,advance,queued,headers} = setup();
  t.after(() => db.close());
  const job = await (await http("/jobs",{...credentials,saveCredentials:true})).json();
  const path = "/jobs/"+job.id;
  const forget = path+"/forget-credentials";
  const confirmed = {confirm:job.name,noEndpoint:true};
  assert.equal((await http(forget,confirmed)).status,409);
  const mock = t.mock.method(globalThis,"fetch",async url => {
    if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return new Response(null,{status:404});
    if (url.endsWith("/graphql")) return okay({errors:[{message:"rejected"}]});
    return okay([]);
  });
  await assert.rejects(advance(),/未确认端点创建/);
  const calls = mock.mock.callCount();
  assert.equal((await (await http(path)).json()).canForgetCredentials,true);
  db.exec("UPDATE jobs SET expires=0");
  await site.scheduled({scheduledTime:900000},env);
  const viewer = await hash("progress/"+await hash(headers.Authorization.slice(7)));
  assert.equal((await http(forget,confirmed,{Authorization:"Bearer "+viewer})).status,404);
  assert.equal((await http(path+"/cleanup",{cf:credentials.cf,confirm:job.name})).status,409);
  for (const body of [{confirm:job.name},{...confirmed,confirm:"wrong"},{...confirmed,endpoint:"demo"},{...confirmed,noEndpoint:"true"}])
    assert.equal((await http(forget,body)).status,400);
  db.exec("UPDATE jobs SET endpoint='known'");
  assert.equal((await http(forget,confirmed)).status,409);
  db.exec("UPDATE jobs SET endpoint=NULL");
  assert.ok(db.prepare("SELECT runpod_keys FROM jobs").get().runpod_keys);
  const closed = await (await http(forget,confirmed)).json();
  assert.equal(closed.phase,"forgotten");
  assert.equal(closed.savedCredentials,false);
  const row = db.prepare("SELECT * FROM jobs").get();
  assert.equal(row.runpod_keys,null);
  assert.equal(row.envelope,null);
  assert.equal((await http(path+"/advance",credentials)).status,409);
  assert.equal((await http(path+"/cleanup",{...credentials,confirm:job.name})).status,409);
  assert.equal(mock.mock.callCount(),calls);
  assert.equal(queued.length,0);
});

test("new installations reject existing endpoints",async () => {
  const {http,db} = setup();
  try {
    assert.equal((await http("/jobs",{...credentials,model:RUNPOD_MODEL,endpoint:"existing-gpu"})).status,400);
    assert.deepEqual((await (await http("/jobs/models")).json()).externalModels,[]);
  } finally {db.close();}
});

test("expired credentials are erased; cleanup requires confirmation and deletes only owned resources", async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  const deletes = [];
  let tags;
  globalThis.fetch = async (url, req) => {
    if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
    if (url.endsWith("/script-settings"))
      return tags ? okay({ success: true, result: { tags } }) : new Response(null, { status: 404 });
    if (req.method === "PUT") {
      ({ tags } = JSON.parse(await req.body.get("metadata").text()));
      throw Error("lost upload response");
    }
    if (url.endsWith("/verify")) return new Response(null, { status: 403 });
    if (req.method === "DELETE") {
      deletes.push(url);
      return okay({ success: true, result: {} });
    }
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url === "https://api.runpod.io/graphql")
      return okay({ data: { saveEndpoint: { id: "test-gpu" } } });
    if (url.endsWith("/v2/serverless/test-gpu")) return okay({ image: VLLM_IMAGE });
    return okay([]);
  };
  try {
    const b = {
      account: "a".repeat(32),
      ownerHash: await hash(randomKey()),
      cf: "cf-token-1",
      rp: "rp-token-1",
    };
    const j = await (await http("/jobs", b)).json();
    await assert.rejects(advance(), /lost upload response/);
    assert.equal((await (await http("/jobs/" + j.id)).json()).phase, "error");
    db.prepare("UPDATE jobs SET expires=0 WHERE id=?").run(j.id);
    const p = "/jobs/" + j.id + "/cleanup";
    assert.equal((await http(p, { confirm: j.name })).status, 400);
    assert.equal(
      (await http(p, { cf: b.cf, rp: b.rp, confirm: "other" })).status,
      400,
    );
    assert.equal(deletes.length, 0);
    assert.equal(
      (await http(p, { cf: b.cf, rp: b.rp, confirm: j.name })).status,
      200,
    );
    await advance();
    assert.equal(deletes.length, 2);
    assert.ok(deletes[0].endsWith("/test-gpu"));
    const final = await (await http("/jobs/" + j.id)).json();
    assert.equal(final.phase, "removed");
    assert.equal(db.prepare("SELECT envelope FROM jobs").get().envelope, null);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});

test("a status read repairs an interrupted launch and a limited IP can still retry the same job", async () => {
  const { http, db, queued, env } = setup();
  try {
    const create = env.INSTALL.create;
    env.INSTALL.create = async () => { throw Error("interrupted"); };
    const job = await (await http("/jobs", credentials)).json();
    assert.equal(job.phase, "creating");
    assert.equal(queued.length, 0);
    env.INSTALL.create = create;
    env.NEW_INSTALLS.limit = async ({ key }) => {
      assert.equal(key, "192.0.2.1");
      return { success: false };
    };
    const ip = { "CF-Connecting-IP": "192.0.2.1" };
    await http("/jobs/" + job.id);
    assert.equal((await http("/jobs", credentials, ip)).status, 200);
    assert.equal(queued.length, 1);
    assert.equal((await http("/jobs", credentials, {
      ...ip, Authorization: "Bearer " + randomKey(),
    })).status, 429);
    assert.equal(db.prepare("SELECT count(*) AS total FROM jobs").get().total, 1);
  } finally {
    db.close();
  }
});

test("cleanup leaves an unmarked Worker untouched and accepts replacement keys before expiry", async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  globalThis.fetch = async (url, req) => {
    if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url.endsWith("/v2/serverless")) return okay([]);
    if (url === "https://api.runpod.io/graphql")
      return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
    if (url.endsWith("/v2/serverless/endpoint1") && req.method === "DELETE") return okay({});
    if (url.endsWith("/script-settings")) {
      if (req.headers.Authorization === "Bearer cf-token-1") return new Response(null,{status:404});
      assert.equal(req.headers.Authorization, "Bearer replacement-cf");
      return okay({ success: true, result: { tags: ["other"] } });
    }
    if (req.method === "DELETE") assert.fail("must not delete an unmarked Worker");
    return new Response(null, { status: 403 });
  };
  try {
    const job = await (await http("/jobs", credentials)).json();
    await assert.rejects(advance(), /Runpod 部署 Key 无法读取 Serverless Endpoints/);
    const resp = await http("/jobs/" + job.id + "/cleanup", {
      confirm: job.name, cf: "replacement-cf",
    });
    assert.equal(resp.status, 200);
    await assert.rejects(advance(), /归属/);
    const path = "/jobs/"+job.id;
    assert.equal((await (await http(path)).json()).phase,"cleanup_error");
    assert.equal((await http(path+"/advance",credentials)).status,409);
    assert.equal((await http(path+"/upgrade",credentials)).status,409);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});

for (const [failure, expected] of [
  ["disconnect", /聊天网站 \/verify 连接失败.*可能产生 GPU 费用/],
  ["route", /聊天网站 \/verify 返回 HTTP 404/],
  ["permission", /Runpod 拒绝访问 \(HTTP 403\)/],
  ["receipt", /验证回执无效.*可能产生 GPU 费用/],
  ["cancelled", /Runpod 验证任务 CANCELLED/],
]) test("diagnose verification without repeating submission: " + failure, async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  let submissions = 0;
  let statusChecks = 0;
  globalThis.fetch = async (url, req) => {
    if (url.startsWith("https://huggingface.co/")) return vllmCatalog();
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url.endsWith("/script-settings")) return new Response(null, { status: 404 });
    if (url === "https://api.runpod.io/graphql")
      return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
    if (url.endsWith("/verify")) {
      if (req.method === "HEAD") return new Response(null, { status: 204 });
      if (JSON.parse(req.body).id) {
        statusChecks++;
        return okay({ ready: false, terminal: "CANCELLED", detail: "这次回复已取消，可以重新发送。" });
      }
      submissions++;
      if (failure === "route") return new Response(null, { status: 404 });
      if (failure === "permission")
        return Response.json({ source: "runpod", runpodStatus: 403 }, { status: 502 });
      if (failure === "receipt") return okay({});
      if (failure === "cancelled") return okay({ id: "probe-to-cancel" });
      throw Error("response lost");
    }
    return okay({ image: VLLM_IMAGE });
  };
  try {
    const job = await (await http("/jobs", credentials)).json();
    await assert.rejects(advance({
      async do(name, options, operation) {
        if (name === "send harmless chat probe") assert.equal(options.retries.limit, 0);
        return (operation || options)();
      },
      sleep: async () => {},
    }), expected);
    assert.equal(submissions, 1);
    assert.equal(statusChecks, failure === "cancelled" ? 1 : 0);
    const result = await (await http("/jobs/" + job.id)).json();
    assert.equal(result.phase, "error");
    assert.match(result.message, expected);
    if (failure === "cancelled") assert.deepEqual(result.failure, {
      code: "runpod_verification", status: "CANCELLED", detail: "这次回复已取消，可以重新发送。",
    });
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});

test("invalid deployment fields never queue work or echo credentials", async () => {
  const { http, queued, db } = setup();
  for (const fields of [
    { account: ["a".repeat(32)] }, { ownerHash: "bad" }, { cf: "x".repeat(8193) },
    { rp: "x".repeat(513) }, { provider: "constructor" }, { model: [RUNPOD_MODEL] },
    { provider: "workers-ai", model: "meta-llama/Llama-3.1-8B-Instruct", runpod: {} },
    { runpod: [] }, { runpod: { workersMin: "0" } }, { runpod: { workersMax: 1.5 } },
    { runpod: { gpuIds: "unknown" } }, { runpod: { idleTimeout: 3601 } },
  ]) {
    const response = await http("/jobs", { ...credentials, ...fields });
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /cf-token|rp-token/);
  }
  assert.equal(queued.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  db.close();
});

test("provider restrictions are enforced before provisioning", async () => {
  for (const [provider, model, endpoint, expected] of [
    ["workers-ai", "meta-llama/Llama-3.1-8B-Instruct", "", 201],
    ["workers-ai", "OpenUncensored/Ergo-Uncensored", "", 400],
    ["modal", RUNPOD_MODEL, "https://demo--chat.modal.run", 201],
    ["modal", undefined, "https://demo--chat.modal.run", 400],
    ["modal", "model", "https://demo.modal.direct/?key=bad", 400],
    ["modal", "model", "https://user@demo.modal.direct", 400],
    ["modal", "model", "http://demo.modal.direct", 400],
    ["modal", "model", "", 400],
    ["modal", RUNPOD_MODEL, "https://demo.modal.run.example.com", 400]
  ]) {
    const {http, db} = setup();
    const response = await http("/jobs", {...credentials, rp:"wk-test.ws-test", provider, model, endpoint});
    assert.equal(response.status, expected);
    db.close();
  }
});

test("Modal uses the shared GGUF checks and rejects a bridge without GPU App support", async t => {
  const {http,advance,db,env} = setup();
  t.after(() => db.close());
  env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
  env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
  const {id} = await (await http("/jobs",{...credentials,provider:"modal",model:ggufModel,rp:"ak-owner.as-secret"})).json();
  const pin = pins[ggufModel];
  let siblings = movedFiles.slice(0,1), apps = false, forwarded;
  t.mock.method(globalThis,"fetch",async (url,req) => {
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return new Response(null,{status:404});
    if (url.startsWith("https://huggingface.co/")) return okay({id:pin.repo,sha:pin.revision,siblings});
    assert.equal(url,env.MODAL_DEPLOY_URL);
    const body = JSON.parse(req.body);
    if (body.action === "validate") return okay({ok:true,environment:"en-test",apps});
    forwarded = body.source;
    return okay({error:"failed"});
  });
  await assert.rejects(advance(),/分片缺失/);
  siblings = movedFiles;
  const retry = () => http("/jobs/"+id+"/advance",{});
  await retry();
  await assert.rejects(advance(),/更新 Modal 部署服务/);
  assert.equal(forwarded,undefined);
  apps = true;
  await retry();
  await assert.rejects(advance(),/Modal 端点启动失败/);
  assert.deepEqual(forwarded,{...pin,repo:pin.repo ?? ggufModel,file:movedFiles[0].rfilename});
});

test("automatic Modal deploy retains encrypted management access through retries and upgrades until confirmed cleanup", async t => {
  const {http, advance, db, env, headers} = setup();
  t.after(() => db.close());
  const compute = {gpuIds:"L40S",gpuCount:2,workersMin:0,workersMax:1,idleTimeout:90};
  const create = {...credentials, provider:"modal", model:"Qwen/Qwen3.5-4B", rp:"ak-owner.as-secret",compute};
  assert.equal((await http("/jobs", create)).status, 503);
  env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
  env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
  assert.ok((await (await http("/jobs/models")).json()).modalModels.includes(create.model));
  const job = await (await http("/jobs", create)).json();
  const path = "/jobs/" + job.id;
  assert.ok(job.managedModal && !job.externalEndpoint);
  assert.equal(job.endpoint, null);
  let name, tags, calls = 0, publications = 0, removed = 0;
  let expectedToken = create.rp;
  let failPublish = false;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.doesNotMatch(url, /runpod|huggingface/);
    if (url === env.MODAL_DEPLOY_URL) {
      const body = JSON.parse(request.body);
      assert.equal(body.token, expectedToken);
      assert.equal(request.headers.Authorization, "Bearer " + env.MODAL_DEPLOY_AUTH);
      name ??= body.name;
      assert.equal(body.name, name);
      assert.equal(body.app,true);
      if (body.action === "validate") return okay({ok:true,environment:"en-test",apps:true});
      assert.equal(body.environment, "en-test");
      if (body.token === "ak-owner.as-denied") return okay({error:"access"});
      if (body.action === "billing") return okay({ok:true,billed:2,workspaceBilled:3,budgetRemaining:4,token:body.token});
      if (body.action === "cleanup") {
        assert.equal(body.endpointId, "ep-demo");
        assert.equal(body.proxyId, "wk-chat");
        removed++;
        return okay({ok:true});
      }
      assert.deepEqual(body.compute,compute);
      calls++;
      if (calls === 1) return okay({ok:true,endpointId:"ep-demo",live:false});
      assert.equal(body.endpointId, "ep-demo");
      if (calls === 2) return new Response("sensitive provider details", {status:500});
      return okay({ok:true,endpointId:"ep-demo",live:true,url:"https://demo.us-west.modal.direct",
        alias:name,proxy:body.proxyId ? null : "wk-chat.ws-inference"});
    }
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return tags ? okay({success:true,result:{tags}}) : new Response(null,{status:404});
    if (request.method === "PUT") {
      if (failPublish) throw Error("publish failed");
      const metadata = await request.body.get("metadata").text();
      assert.doesNotMatch(metadata, /ak-owner|as-secret|as-updated/);
      const meta = JSON.parse(metadata);
      tags = meta.tags;
      const binding = key => meta.bindings.find(b => b.name === key).text;
      assert.equal(binding("INFERENCE_KEY"),"wk-chat.ws-inference");
      assert.equal(binding("MODAL_ALIAS"),name);
      assert.equal(binding("BILLING_URL"),origin+path+"/billing");
      assert.equal(binding("GPU_HOURLY"),String(1.9512*compute.gpuCount));
      assert.equal(binding("MODEL_NAME"),create.model);
      publications++;
    }
    if (url.endsWith("/verify")) return request.method === "HEAD" ? new Response(null,{status:204}) :
      okay(JSON.parse(request.body).id ? {ready:true} : {id:"completed"});
    return okay({success:true,result:{}});
  });
  await assert.rejects(advance(), /Modal 部署服务请求失败/);
  assert.doesNotMatch(await (await http(path)).text(), /sensitive|as-secret|ws-inference/);
  db.exec("UPDATE jobs SET expires=0");
  await site.scheduled({scheduledTime:900000},env);
  assert.equal((await http(path+"/advance",{cf:credentials.cf})).status,200);
  await advance();
  const row = () => db.prepare("SELECT * FROM jobs").get();
  assert.equal(row().phase, "ready");
  assert.equal(row().envelope,null);
  assert.doesNotMatch(JSON.stringify(row()), /as-secret|ws-inference|cf-token/);
  assert.equal((await unseal(env.VAULT_KEY,"modal/"+job.id,row().modal_state)).token,create.rp);
  assert.equal((await http(path+"/upgrade",{cf:credentials.cf,endpoint:"https://foo.modal.run"})).status,400);
  assert.equal((await http(path+"/billing")).status,404);
  const usage = await hash("usage/"+await hash(headers.Authorization.slice(7)));
  assert.deepEqual(await (await http(path+"/billing",undefined,{Authorization:"Bearer "+usage})).json(),
    {billed:2,workspaceBilled:3,budgetRemaining:4});
  compute.gpuCount = 1;
  assert.equal((await http(path+"/upgrade",{cf:credentials.cf,compute:{gpuCount:1}})).status,200);
  failPublish = true;
  await assert.rejects(advance(),/publish failed/);
  const beforeRetry = calls;
  failPublish = false;
  assert.equal((await http(path+"/advance",{})).status,200);
  await advance();
  assert.equal(calls,beforeRetry);
  assert.deepEqual((await (await http(path)).json()).computeSettings,compute);
  const savedModal = () => unseal(env.VAULT_KEY,"modal/"+job.id,row().modal_state);
  expectedToken = "ak-owner.as-denied";
  assert.equal((await http(path+"/upgrade",{cf:credentials.cf,rp:expectedToken,compute:{workersMax:3}})).status,200);
  await assert.rejects(advance(),/管理凭据和环境权限/);
  assert.equal((await savedModal()).token,create.rp);
  db.exec("UPDATE jobs SET expires=0");
  await site.scheduled({scheduledTime:900000},env);
  const pending = await (await http(path)).json();
  assert.equal(pending.pendingCompute.workersMax,3);
  assert.equal(pending.computeSettings.workersMax,1);
  expectedToken = create.rp;
  compute.workersMax = 2;
  assert.equal((await http(path+"/advance",{cf:credentials.cf,compute:{workersMax:2}})).status,200);
  await advance();
  assert.equal(row().pending_compute,null);
  assert.deepEqual(JSON.parse(row().runpod_settings),compute);
  assert.equal((await savedModal()).token,create.rp);
  expectedToken = "ak-owner.as-updated";
  assert.equal((await http(path+"/upgrade",{cf:credentials.cf,rp:expectedToken})).status,200);
  failPublish = true;
  await assert.rejects(advance(),/publish failed/);
  assert.equal((await savedModal()).token,create.rp);
  assert.doesNotMatch(JSON.stringify(row()),/as-updated/);
  failPublish = false;
  assert.equal((await http(path+"/advance",{})).status,200);
  await advance();
  assert.equal((await savedModal()).token,expectedToken);
  assert.equal(publications,4);
  assert.equal((await http(path+"/cleanup",{cf:credentials.cf,confirm:"bad"})).status,400);
  assert.equal((await http(path+"/cleanup",{cf:credentials.cf,confirm:job.name})).status,200);
  await advance();
  assert.equal(removed,1);
  assert.equal(row().phase,"removed");
  assert.equal(row().modal_state,null);
});

for (const provider of ["runpod","modal"]) {
  test(provider + " can clean up with the saved credentials immediately after a failed replacement", async t => {
    const {http,advance,db,queued,env} = setup();
    t.after(() => db.close());
    env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
    env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
    const isModal = provider === "modal";
    const saved = isModal ? "ak-test.as-saved" : credentials.rp;
    const replacement = isModal ? "ak-test.as-rejected" : "rejected-deploy-key";
    const job = await (await http("/jobs", isModal
      ? {...credentials,provider,model:"Qwen/Qwen3.5-4B",rp:saved}
      : {...credentials,saveCredentials:true})).json();
    queued.shift();
    if (isModal) {
      const blob = db.prepare("SELECT modal_state FROM jobs").get().modal_state;
      const state = await unseal(env.VAULT_KEY,"modal/"+job.id,blob);
      const modal = await seal(env.VAULT_KEY,"modal/"+job.id,{
        ...state,environment:"en-original",endpointId:"ap-test",proxy:"wk-test.ws-secret",
      });
      db.prepare("UPDATE jobs SET modal_state=?").run(modal);
    }
    db.prepare("UPDATE jobs SET phase='ready',endpoint=?,url='https://chat.example',envelope=NULL")
      .run(isModal ? "https://test.modal.run" : "demo");

    const calls = [];
    t.mock.method(globalThis,"fetch",async (url,init) => {
      if (url.endsWith("/script-settings"))
        return okay({success:true,result:{tags:["eavechat-"+job.id]}});
      if (url.endsWith("/scripts/"+job.name)) {
        assert.equal(init.method,"DELETE");
        return okay({});
      }
      if (isModal) {
        assert.equal(url,env.MODAL_DEPLOY_URL);
        const {action,token,environment,proxyId} = JSON.parse(init.body);
        assert.equal(environment,"en-original");
        calls.push([action,token]);
        if (action === "validate") return okay({ok:true,environment,apps:true});
        if (token === replacement) return okay({error:"access"});
        assert.equal(proxyId,"wk-test");
        return okay({ok:true});
      }
      assert.ok(url.endsWith("/serverless/demo"));
      const key = init.headers.Authorization.slice(7);
      calls.push([init.method,key]);
      if (key === replacement) return new Response(null,{status:403});
      return okay({id:"demo",name:job.name});
    });
    const path = "/jobs/"+job.id;
    assert.equal((await http(path+"/upgrade",{cf:credentials.cf,rp:replacement})).status,200);
    await assert.rejects(advance(),isModal ? /管理凭据和环境权限/ : /Runpod 部署 Key 无法读取/);
    const failed = db.prepare("SELECT * FROM jobs").get();
    assert.equal(failed.phase,"error");
    assert.equal((await unseal(env.VAULT_KEY,job.id,failed.envelope)).rp,replacement);
    assert.ok(failed.expires > Date.now());
    assert.equal((await http(path+"/cleanup",{cf:credentials.cf,confirm:job.name})).status,200);
    await advance();
    assert.deepEqual(calls,isModal ? [["validate",replacement],["ensure",replacement],["cleanup",saved]]
      : [["GET",replacement],["GET",saved],["DELETE",saved]]);
    const finished = db.prepare("SELECT phase,envelope,modal_state,runpod_keys FROM jobs").get();
    assert.deepEqual({...finished},{phase:"removed",envelope:null,modal_state:null,runpod_keys:null});
  });
}

test("saved Runpod credentials survive expiry and are erased on confirmed cleanup", async t => {
  const {http,db,queued,advance,env} = setup();
  t.after(() => db.close());
  const job = await (await http("/jobs",{...credentials,saveCredentials:true})).json();
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready', endpoint='demo', envelope=NULL, expires=0");
  await site.scheduled({scheduledTime:900000},env);
  const path = "/jobs/"+job.id+"/cleanup";
  assert.equal((await http(path,{cf:credentials.cf})).status,400);
  assert.equal((await http(path,{cf:credentials.cf,confirm:job.name})).status,200);
  const calls = [];
  t.mock.method(globalThis,"fetch",async (url,init) => {
    assert.ok(url.endsWith("/serverless/demo"));
    assert.equal(init.headers.Authorization,"Bearer "+credentials.rp);
    calls.push(init.method);
    return okay({id:"demo",name:job.name});
  });
  await advance();
  assert.deepEqual(calls,["GET","DELETE"]);
  assert.equal(db.prepare("SELECT runpod_keys FROM jobs").get().runpod_keys,null);
});

test("interrupted cleanup can only resume cleanup, including after credentials expire", async t => {
  const {http,advance,queued,env,db} = setup();
  t.after(() => db.close());
  const job = await (await http("/jobs",{...credentials,saveCredentials:true})).json();
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready',endpoint='demo',url='https://chat.example',envelope=NULL");
  const path = "/jobs/"+job.id;
  const confirm = {confirm:job.name, cf:credentials.cf};
  await http(path+"/upgrade",{cf:credentials.cf});
  const interruptedPublish = queued.shift();
  env.INSTALL.get = async () => ({status:async () => ({status:"terminated"})});
  assert.equal((await (await http(path)).json()).phase,"error");
  const deletes = [];
  let deniedWorkerDeletes = 0;
  t.mock.method(globalThis,"fetch",async (url,init) => {
    if (init.method === "DELETE") {
      if (url.endsWith("/scripts/"+job.name) && init.headers.Authorization !== "Bearer replacement-cf") {
        deniedWorkerDeletes++;
        return new Response(null,{status:403});
      }
      deletes.push(url);
      return okay({});
    }
    if (url.endsWith("/serverless/demo"))
      return deletes.length ? new Response(null,{status:404}) : okay({id:"demo",name:job.name});
    if (url.endsWith("/script-settings")) return okay({success:true,result:{tags:["eavechat-"+job.id]}});
    assert.fail(url);
  });
  assert.equal((await http(path+"/cleanup",confirm)).status,200);
  // A late replay of the old publish workflow cannot use the cleanup credentials.
  queued.unshift(interruptedPublish);
  await advance();
  assert.equal(db.prepare("SELECT phase FROM jobs").get().phase,"cleaning");
  await assert.rejects(advance(),/Cloudflare 拒绝清理聊天 Worker/);
  assert.equal(deletes.length,1);
  assert.equal(deniedWorkerDeletes,1);
  assert.ok(db.prepare("SELECT runpod_keys FROM jobs").get().runpod_keys);
  const interrupted = await (await http(path)).json();
  assert.equal(interrupted.phase,"cleanup_error");
  assert.match(interrupted.message,/继续清理/);
  assert.equal((await http(path+"/cleanup",{confirm:"wrong"})).status,400);
  assert.equal((await http(path+"/cleanup",confirm)).status,200);
  assert.equal(queued.shift().params.stage,"cleanup");
  assert.equal((await (await http(path)).json()).phase,"cleanup_error");
  db.exec("UPDATE jobs SET expires=0");
  await site.scheduled({scheduledTime:900000},env);
  assert.equal((await http(path+"/advance",credentials)).status,409);
  assert.equal((await http(path+"/upgrade",credentials)).status,409);
  assert.equal((await http(path+"/cleanup",{confirm:job.name})).status,400);
  assert.equal(queued.length,0);
  assert.equal((await http(path+"/cleanup",{...confirm,cf:"replacement-cf"})).status,200);
  assert.equal(queued[0].params.stage,"cleanup");
  await advance();
  assert.equal(deletes.length,2);
  assert.ok(deletes[1].endsWith("/scripts/"+job.name));
  assert.equal((await (await http(path)).json()).phase,"removed");
  assert.equal(db.prepare("SELECT runpod_keys FROM jobs").get().runpod_keys,null);
});

test("Runpod scale survives expiry and is not applied twice after a failed publish", async () => {
  const { http, advance, db, queued, env } = setup();
  const job = await (await http("/jobs", {...credentials,saveCredentials:true,inference:"inference-token"})).json();
  assert.equal(job.savedCredentials,true);
  assert.ok(!db.prepare("SELECT runpod_keys FROM jobs").get().runpod_keys.includes("inference-token"));
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready', endpoint='demo', url='https://chat.example', envelope=NULL");
  const previous = globalThis.fetch;
  let updates = 0;
  let uploads = 0;
  globalThis.fetch = async (url,init) => {
    if (url.endsWith("/graphql")) {
      updates++;
      assert.equal(JSON.parse(init.body).variables.input.workersMax,3);
      if (updates === 1) throw Error("scale interrupted");
      return okay({ data: { saveEndpoint: { id: "demo" } } });
    }
    if (url.endsWith("/script-settings")) return okay({success:true,result:{tags:["eavechat-"+job.id]}});
    if (init.method === "PUT") {
      const settings = JSON.parse(await init.body.get("metadata").text());
      assert.deepEqual(settings.bindings.find(binding => binding.name === "OWNER_HASH"),
        {name:"OWNER_HASH",type:"inherit"});
      assert.equal(settings.migrations,undefined);
      if (++uploads === 1) return new Response(null,{status:403});
    }
    if (url.endsWith("/verify")) return init.method === "HEAD" ? new Response(null,{status:204})
      : okay(JSON.parse(init.body).id ? {ready:true} : {id:"probe"});
    return okay({ id: "demo", name: job.name, image: VLLM_IMAGE });
  };
  try {
    const path = "/jobs/" + job.id;
    const update = { cf:credentials.cf, runpod: { workersMax: 3 } };
    assert.equal((await http(path + "/upgrade", update)).status, 200);
    await assert.rejects(advance(), /scale interrupted/);
    db.exec("UPDATE jobs SET expires=0");
    await site.scheduled({scheduledTime:900000},env);
    const failed = await (await http(path)).json();
    assert.equal(failed.pendingCompute.workersMax,3);
    assert.equal(failed.runpodSettings.workersMax,1);
    assert.equal((await http(path+"/advance",{cf:credentials.cf,runpod:{workersMax:0}})).status,400);
    assert.equal((await http(path+"/advance",{cf:credentials.cf})).status,200);
    await assert.rejects(advance(), /Cloudflare 未能发布聊天网站/);
    assert.equal((await (await http(path)).json()).pendingCompute,null);
    assert.equal((await (await http(path)).json()).runpodSettings.workersMax, 3);
    assert.equal((await http(path + "/advance", {})).status, 200);
    await advance();
    assert.equal(updates, 2);
    assert.equal(uploads,2);
    assert.equal((await (await http(path)).json()).phase,"ready");
  } finally { globalThis.fetch = previous; db.close(); }
});

for (const provider of ["runpod","modal"]) {
  test(provider + " blocks compute changes when the original Worker is missing or has a different owner", async t => {
    const { http, advance, db, queued, env } = setup();
    t.after(() => db.close());
    env.MODAL_DEPLOY_URL = "https://operator--deploy.modal.run";
    env.MODAL_DEPLOY_AUTH = "wk-operator.ws-key";
    const isModal = provider === "modal";
    const input = isModal
      ? {...credentials,provider,model:"Qwen/Qwen3.5-4B",rp:"ak-test.as-secret"}
      : {...credentials,saveCredentials:true};
    const job = await (await http("/jobs", input)).json();
    queued.shift();
    db.prepare("UPDATE jobs SET phase='ready',endpoint=?,url='https://chat.example',envelope=NULL")
      .run(isModal ? "https://demo.modal.run" : "demo");
    let missing = true;
    t.mock.method(globalThis,"fetch",async (url,request) => {
      assert.ok(url.startsWith("https://api.cloudflare.com/") && url.endsWith("/script-settings"),url);
      assert.equal(request.method,"GET");
      return missing ? new Response(null,{status:404}) : okay({success:true,result:{tags:["another-deployment"]}});
    });
    const path = "/jobs/"+job.id;
    const field = isModal ? "compute" : "runpod";
    const before = job.computeSettings;
    const requested = {gpuIds:isModal ? "L40S" : "ADA_48_PRO",gpuCount:2,workersMin:0,workersMax:2,idleTimeout:90};
    assert.equal((await http(path+"/upgrade",{cf:credentials.cf,[field]:requested})).status,200);
    await assert.rejects(advance(),/未找到原聊天 Worker/);
    missing = false;
    assert.equal((await http(path+"/advance",{})).status,200);
    await assert.rejects(advance(),/无法确认同名 Cloudflare Worker 的归属/);
    const failed = await (await http(path)).json();
    assert.deepEqual(failed.computeSettings,before);
    assert.deepEqual(failed.pendingCompute,requested);
  });
}

for (const provider of ["workers-ai", "modal"])
test(provider + " installation and upgrade keep job ownership and bypass Runpod", async () => {
  const {http, advance, db, headers} = setup();
  const previous = globalThis.fetch;
  const modal = provider === "modal";
  const initial = modal ? RUNPOD_MODEL : "meta-llama/Llama-3.1-8B-Instruct";
  const endpoint = "https://demo.us-west.modal.direct";
  const keys = modal ? {...credentials, rp:"wk-test.ws-test", endpoint:endpoint + "/v1/chat/completions"} : credentials;
  const next = "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B";
  let tags, model;
  globalThis.fetch = async (url, request) => {
    assert.doesNotMatch(url, /runpod/);
    if (url.endsWith("/workers/subdomain")) return okay({success:true,result:{subdomain:"personal"}});
    if (url.endsWith("/script-settings")) return tags ? okay({success:true,result:{tags}}) : new Response(null,{status:404});
    if (request.method === "PUT") {
      const meta = JSON.parse(await request.body.get("metadata").text());
      assert.equal(meta.observability.enabled, false);
      assert.deepEqual(meta.bindings.find(b => b.name === "OWNER_HASH"), tags
        ? { type: "inherit", name: "OWNER_HASH" }
        : { type: "secret_text", name: "OWNER_HASH", text: credentials.ownerHash });
      tags = meta.tags;
      model = meta.bindings.find(binding => binding.name === "MODEL_NAME").text;
      assert.equal(meta.bindings.find(binding => binding.name === "PROVIDER").text,provider);
      assert.deepEqual(meta.bindings.find(b => b.name === "INFERENCE_KEY"),
        {type:"secret_text",name:"INFERENCE_KEY",text:keys.rp});
      if (modal) assert.equal(meta.bindings.find(b => b.name === "ENDPOINT").text,
        model === initial ? endpoint : "https://new.modal.run");
    }
    if (url.endsWith("/verify")) return request.method === "HEAD" ? new Response(null,{status:204}) :
      okay(JSON.parse(request.body).id ? {ready:true} : {id:"completed"});
    return okay({success:true,result:{}});
  };
  try {
    if (modal) assert.equal((await http("/jobs",{...keys,model:initial,provider,rp:"ak-test.as-test"})).status,400);
    const job = await (await http("/jobs",{...keys,model:initial,provider})).json();
    assert.equal(job.endpoint, modal ? endpoint : null);
    assert.equal(job.externalEndpoint, true);
    assert.ok(!JSON.stringify(job).includes(keys.rp));
    await advance();
    const path = "/jobs/"+job.id;
    assert.equal(model,initial);
    const viewer = await hash("progress/" + await hash(headers.Authorization.slice(7)));
    const update = {...keys,model:next};
    if (modal) {
      assert.equal((await http(path+"/upgrade",{...update,endpoint:"https://example.com"})).status,400);
      update.endpoint = "https://new.modal.run/v1";
    }
    assert.equal((await http(path+"/upgrade",update,{Authorization:"Bearer "+viewer})).status,404);
    assert.equal((await http(path+"/upgrade",update)).status,200);
    await advance();
    assert.equal(model,next);
    assert.equal((await (await http(path)).json()).phase,"ready");
    assert.equal(db.prepare("SELECT envelope FROM jobs").get().envelope,null);
    db.exec("UPDATE jobs SET phase='error',expires=0");
    assert.equal((await http(path + "/cleanup", { cf: credentials.cf, confirm: job.name })).status, 200);
    await advance();
    assert.equal((await (await http(path)).json()).phase, "removed");
  } finally {globalThis.fetch=previous;db.close();}
});

test("catalog models provision owned Runpod endpoints with the selected weights", async () => {
  const {http, db} = setup();
  try {
    const {runpod} = await (await http("/jobs/models")).json();
    const manualShardModel = "alesha-pro/Qwen4-35B-A3B-GSQ-RCO-Uncensored-GGUF";
    assert.equal(Object.hasOwn(runpod.models, manualShardModel), false);
    const rejected = await http("/jobs", { ...credentials, model: manualShardModel });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /共享 GGUF 分片/);
    for (const [model, config] of Object.entries(runpod.models)) {
      const response = await http("/jobs",{...credentials,model},{Authorization:"Bearer "+randomKey()});
      assert.equal(response.status,201);
      const job = await response.json();
      assert.equal(job.model,model);
      assert.equal(job.externalEndpoint,false);
      assert.equal(job.endpoint,null);
      assert.equal(job.runpodSettings.gpuIds,config.gpuIds);
      const spec = endpointSpec(job.name, job.runpodSettings, model);
      const env = Object.fromEntries(spec.template.env.map(({key,value}) => [key,value]));
      assert.equal(spec.gpuCount,config.gpuCount);
      if (config.file) {
        assert.equal(env.LLAMA_ARG_MODEL_URL,`https://huggingface.co/${pins[model].repo ?? model}/resolve/${pins[model].revision}/${config.file}`);
        assert.notEqual(spec.template.imageName, VLLM_IMAGE);
        if (model === ggufModel) {
          assert.equal(spec.hubReleaseId, "cmxdgl22y00ah07l9579k9e66");
          assert.match(spec.template.imageName, /:5950e2a5c$/);
        }
      } else {
        assert.equal(env.MODEL_NAME,model);
        assert.deepEqual(spec.modelReferences,["https://huggingface.co/"+model+":"+pins[model].revision]);
      }
    }
  } finally {db.close();}
});
