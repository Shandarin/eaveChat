// Exercise the real HTTP handlers and workflow against SQLite and virtual cloud accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomKey, hash } from "../platform/core.mjs";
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
  const env = {
    VAULT_KEY: btoa("k".repeat(32)),
    GPU_IMAGE: "ghcr.io/test/eave@sha256:" + "1".repeat(64),
    DB: {
      prepare: (s) => ({
        bind: (...args) => ({
          first: async () => db.prepare(s).get(...args),
          run: async () => ({ meta: db.prepare(s).run(...args) }),
        }),
      }),
    },
    INSTALL: { create: async (job) => queued.push(job) },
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
  const advance = async () => {
    const runner = new Install();
    runner.env = env;
    return runner.run(
      { payload: queued.shift().params },
      { do: (_, a, b) => (b || a)(), sleep: async () => {} },
    );
  };
  return { http, advance, db, queued, headers };
}
const okay = (body) => Response.json(body);
for (const mode of ["shared", "separate", "cold-start"]) {
  const managementKey = "rp-secret-key";
  const inference = mode === "shared" ? "" : "separate-runtime-key";
  test("install through readiness: " + mode, async () => {
    const { http, advance, db, queued, headers } = setup();
    const old = globalThis.fetch;
    let created = 0;
    let ready = mode !== "cold-start";
    let probes = 0;
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("/workers/subdomain"))
        return okay({ success: true, result: { subdomain: "personal" } });
      if (url.endsWith("/v2/serverless")) {
        if (init.method === "POST") {
          assert.equal(init.headers.Authorization, "Bearer " + managementKey);
          created++;
          return okay({ id: "endpoint1" });
        }
        return okay([]);
      }
      if (url.endsWith("/verify")) {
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
      await advance();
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
  globalThis.fetch = async (url, req) => {
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    if (req.method === "POST") {
      count++;
      throw Error("provider timeout");
    }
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
    assert.equal((await http("/jobs/" + j.id + "/advance", {})).status, 409);
    assert.equal(count, 1);
  } finally {
    globalThis.fetch = old;
    db.close();
  }
});

test("expired credentials are erased; cleanup requires confirmation and deletes only owned resources", async () => {
  const { http, advance, db } = setup();
  const old = globalThis.fetch;
  const deletes = [];
  globalThis.fetch = async (url, req) => {
    if (url.endsWith("/verify")) return new Response(null, { status: 403 });
    if (req.method === "DELETE") {
      deletes.push(url);
      return okay({ success: true, result: {} });
    }
    if (url.endsWith("/workers/subdomain"))
      return okay({ success: true, result: { subdomain: "personal" } });
    return okay(req.method === "POST" ? { id: "test-gpu" } : []);
  };
  try {
    const b = {
      account: "a".repeat(32),
      ownerHash: await hash(randomKey()),
      cf: "cf-token-1",
      rp: "rp-token-1",
    };
    const j = await (await http("/jobs", b)).json();
    await assert.rejects(advance(), /验证失败/);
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
