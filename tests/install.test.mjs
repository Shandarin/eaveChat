// Exercise the real HTTP handlers and workflow against SQLite and virtual cloud accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomKey, hash, unseal, endpointSpec, RUNPOD_MODEL, VLLM_IMAGE } from "../platform/core.mjs";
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
test("iOS can recover the deterministic job after a lost create response", async () => {
  const { env, headers } = setup();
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
for (const mode of ["shared", "separate", "cold-start", "lost-status"]) {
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
        assert.deepEqual(variables.input.modelReferences, ["https://huggingface.co/" + RUNPOD_MODEL + ":main"]);
        const { gpuIds, workersMin, workersMax, idleTimeout } = variables.input;
        assert.deepEqual({ gpuIds, workersMin, workersMax, idleTimeout },
          runpod ?? { gpuIds: "ADA_24", workersMin: 0, workersMax: 1, idleTimeout: 60 });
        created++;
        return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
      }
      if (url.endsWith("/verify")) {
        if (init.method === "HEAD")
          return new Response(null, { status: ++addressChecks === 1 && mode === "shared" ? 404 : 204 });
        assert.equal(addressChecks, mode === "shared" ? 2 : 1);
        if (JSON.parse(init.body).id) {
          if (offline) throw Error("lost status");
          return okay({ ready });
        }
        probes++;
        return okay({ id: "probe1" });
      }
      if (init.method === "PUT") {
        const { bindings } = JSON.parse(await init.body.get("metadata").text());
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
      if (offline) {
        await assert.rejects(advance(), /查询验证任务/);
        offline = false;
        assert.equal((await http(path + "/advance", {})).status, 200);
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
      assert.ok(result.url.endsWith(".personal.workers.dev"));
      assert.equal(db.prepare("SELECT envelope FROM jobs").get().envelope, null);
      assert.equal(created, 1);
      assert.equal(probes, 1);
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
    await assert.rejects(advance(), /403/);
    const resp = await http("/jobs/" + job.id + "/cleanup", {
      confirm: job.name, cf: "replacement-cf",
    });
    assert.equal(resp.status, 200);
    await assert.rejects(advance(), /归属/);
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
    ["modal", RUNPOD_MODEL, "https://demo--chat.modal.run", 400],
    ["modal", RUNPOD_MODEL, "https://demo.modal.run.example.com", 400]
  ]) {
    const {http} = setup();
    const response = await http("/jobs", {...credentials, provider, model, endpoint});
    assert.equal(response.status, expected);
  }
});

test("continuing after a failed publish does not apply a successful scale twice", async () => {
  const { http, advance, db, queued } = setup();
  const job = await (await http("/jobs", credentials)).json();
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready', endpoint='demo', url='https://chat.example', envelope=NULL");
  const previous = globalThis.fetch;
  let updates = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/graphql")) {
      updates++;
      return okay({ data: { saveEndpoint: { id: "demo" } } });
    }
    if (url.endsWith("/script-settings")) throw Error("publish failed");
    return okay({ id: "demo", name: job.name, image: VLLM_IMAGE });
  };
  try {
    const path = "/jobs/" + job.id;
    const update = { ...credentials, inference: "inference-token", runpod: { workersMax: 3 } };
    assert.equal((await http(path + "/upgrade", update)).status, 200);
    await assert.rejects(advance(), /publish failed/);
    assert.equal((await (await http(path)).json()).runpodSettings.workersMax, 3);
    assert.equal((await http(path + "/advance", {})).status, 200);
    await assert.rejects(advance(), /publish failed/);
    assert.equal(updates, 1);
  } finally { globalThis.fetch = previous; db.close(); }
});

test("upgrade and retry never recreate a missing Worker with the initial owner key", async () => {
  const { http, advance, db, queued } = setup();
  const job = await (await http("/jobs", credentials)).json();
  queued.shift();
  db.exec("UPDATE jobs SET phase='ready', endpoint='demo', url='https://chat.example', envelope=NULL");
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    assert.equal(request.method, "GET");
    if (url.endsWith("/script-settings")) return new Response(null, { status: 404 });
    return okay({ id: "demo", name: job.name, image: VLLM_IMAGE });
  };
  try {
    const path = "/jobs/" + job.id;
    const update = { ...credentials, inference: "inference-token" };
    assert.equal((await http(path + "/upgrade", update)).status, 200);
    await assert.rejects(advance(), /未找到原聊天 Worker/);
    assert.equal((await http(path + "/advance", {})).status, 200);
    await assert.rejects(advance(), /未找到原聊天 Worker/);
  } finally { globalThis.fetch = previous; db.close(); }
});

test("Workers AI installation and upgrade keep job ownership and bypass Runpod", async () => {
  const {http, advance, db, headers} = setup();
  const previous = globalThis.fetch;
  const initial = "meta-llama/Llama-3.1-8B-Instruct";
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
      assert.equal(meta.bindings.find(binding => binding.name === "PROVIDER").text,"workers-ai");
    }
    if (url.endsWith("/verify")) return request.method === "HEAD" ? new Response(null,{status:204}) :
      okay(JSON.parse(request.body).id ? {ready:true} : {id:"completed"});
    return okay({success:true,result:{}});
  };
  try {
    const job = await (await http("/jobs",{...credentials,model:initial,provider:"workers-ai"})).json();
    assert.equal(job.endpoint, null);
    await advance();
    const path = "/jobs/"+job.id;
    assert.equal(model,initial);
    const viewer = await hash("progress/" + await hash(headers.Authorization.slice(7)));
    const update = {...credentials,model:next};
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
        assert.equal(env.LLAMA_ARG_HF_REPO,model);
        assert.equal(env.LLAMA_ARG_HF_FILE,config.file);
        assert.notEqual(spec.template.imageName, VLLM_IMAGE);
        if (model === ggufModel) {
          assert.equal(spec.hubReleaseId, "cmxdgl22y00ah07l9579k9e66");
          assert.match(spec.template.imageName, /:5950e2a5c$/);
        }
      } else {
        assert.equal(env.MODEL_NAME,model);
        assert.deepEqual(spec.modelReferences,["https://huggingface.co/"+model+":main"]);
      }
    }
  } finally {db.close();}
});
