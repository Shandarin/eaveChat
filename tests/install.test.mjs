// Exercise the real HTTP handlers and workflow against SQLite and virtual cloud accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomKey, hash, RUNPOD_MODEL, VLLM_IMAGE } from "../platform/core.mjs";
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
for (const mode of ["shared", "separate", "cold-start"]) {
  const managementKey = "rp-secret-key";
  const inference = mode === "shared" ? "" : "separate-runtime-key";
  test("install through readiness: " + mode, async () => {
    const { http, advance, db, queued, headers } = setup();
    const old = globalThis.fetch;
    let created = 0;
    let ready = mode !== "cold-start";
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
        created++;
        return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
      }
      if (url.endsWith("/verify")) {
        if (init.method === "HEAD")
          return new Response(null, { status: ++addressChecks === 1 && mode === "shared" ? 404 : 204 });
        assert.equal(addressChecks, mode === "shared" ? 2 : 1);
        if (JSON.parse(init.body).id) return okay({ ready });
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
      };
      assert.equal((await http("/jobs", { ...b, inference: "short" })).status, 400);
      const j = await (await http("/jobs", b)).json();
      assert.ok(j.id);
      await http("/jobs", b);
      assert.equal(queued.length, 1);
      const path = "/jobs/" + j.id;
      if (mode === "cold-start") {
        await assert.rejects(advance(), /GPU/);
        ready = true;
        assert.equal((await http(path + "/advance", {})).status, 200);
      }
      if (mode === "shared") {
        await advance({
          async do(name, options, operation) {
            if (name !== "wait for chat address") return (operation || options)();
            assert.equal(options.retries.limit, 4);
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

test("a selected model uses its existing endpoint and cleanup leaves that endpoint in place", async () => {
  const { http, advance, db } = setup();
  const catalog = await (await http("/jobs/models")).json();
  assert.equal(catalog.defaultModel, RUNPOD_MODEL);
  assert.equal(new Set(catalog.externalModels).size, 8);
  const model = catalog.externalModels[1];
  const endpoint = "existing-gpu";
  const old = globalThis.fetch;
  let created = 0;
  let publishedModel;
  let tags;
  const deletes = [];
  globalThis.fetch = async (url, req) => {
    if (url === "https://api.runpod.io/graphql") created++;
    if (req.method === "DELETE") deletes.push(url);
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url.endsWith("/serverless/" + endpoint)) return okay({ id: endpoint });
    if (url.endsWith("/script-settings"))
      return tags ? okay({ success: true, result: { tags } }) : new Response(null, { status: 404 });
    if (req.method === "PUT") {
      const meta = JSON.parse(await req.body.get("metadata").text());
      tags = meta.tags;
      publishedModel = meta.bindings.find(({ name }) => name === "MODEL_NAME").text;
      throw Error("lost upload response");
    }
    return okay([]);
  };
  try {
    assert.equal((await http("/jobs", { ...credentials, model })).status, 400);
    assert.equal((await http("/jobs", { ...credentials, model: "other/model", endpoint })).status, 400);
    const job = await (await http("/jobs", { ...credentials, model, endpoint })).json();
    assert.equal(job.model, model);
    assert.equal(job.endpoint, endpoint);
    assert.equal(job.externalEndpoint, true);
    await assert.rejects(advance(), /lost upload response/);
    assert.equal(created, 0);
    assert.equal(publishedModel, model);
    assert.equal((await http("/jobs/" + job.id + "/cleanup", { confirm: job.name })).status, 200);
    await advance();
    assert.deepEqual(deletes.map((url) => new URL(url).hostname), ["api.cloudflare.com"]);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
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
]) test("diagnose verification without repeating submission: " + failure, async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  let submissions = 0;
  globalThis.fetch = async (url, req) => {
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (url.endsWith("/script-settings")) return new Response(null, { status: 404 });
    if (url === "https://api.runpod.io/graphql")
      return okay({ data: { saveEndpoint: { id: "endpoint1" } } });
    if (url.endsWith("/verify")) {
      if (req.method === "HEAD") return new Response(null, { status: 204 });
      submissions++;
      if (failure === "route") return new Response(null, { status: 404 });
      if (failure === "permission")
        return Response.json({ source: "runpod", runpodStatus: 403 }, { status: 502 });
      if (failure === "receipt") return okay({});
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
    }), expected);
    assert.equal(submissions, 1);
    const result = await (await http("/jobs/" + job.id)).json();
    assert.equal(result.phase, "error");
    assert.match(result.message, expected);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});
