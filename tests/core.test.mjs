import test from "node:test";
import assert from "node:assert/strict";
import {
  randomKey,
  validKey,
  hash,
  seal,
  unseal,
  endpointSpec,
  publicJob,
  api,
} from "../platform/core.mjs";
import { context, output, jobID } from "../chat/jobs.mjs";
const secret = btoa("a".repeat(32));
test("credentials are sealed, authenticated and bound to their job", async () => {
  const obj = { cf: randomKey(), rp: randomKey() };
  const box = await seal(secret, "first", obj);
  assert.ok(!box.includes(obj.cf));
  assert.deepEqual(await unseal(secret, "first", box), obj);
  await assert.rejects(unseal(secret, "second", box));
  await assert.rejects(unseal(btoa("b".repeat(32)), "first", box));
});
test("independent management capabilities", async () => {
  assert.ok(validKey(randomKey()));
  assert.ok(!validKey(""));
  assert.notEqual(await hash(randomKey()), await hash(randomKey()));
});
test("queue spec caps GPU use and requires digest", () => {
  assert.throws(() => endpointSpec("test", "latest"));
  const s = endpointSpec("test", "ghcr.io/a/gpu@sha256:" + "a".repeat(64));
  assert.equal(s.workers.min, 0);
  assert.equal(s.workers.max, 1);
});
test("status response excludes credentials", () => {
  assert.ok(
    !JSON.stringify(
      publicJob({ id: "a", envelope: "secret", access_hash: "secret" }),
    ).includes("secret"),
  );
});
test("job ID cannot inject a URL", () => {
  assert.throws(() => jobID("../../other"));
  assert.equal(jobID("one-2"), "one-2");
});
test("job output requires a completed, nonempty reply", () => {
  assert.equal(output({ status: "IN_QUEUE" }), null);
  assert.throws(() =>
    output({ status: "COMPLETED", output: { text: " " } }),
  );
  assert.throws(() => output({ status: "FAILED", output: { text: "draft" } }));
  assert.deepEqual(
    output({ status: "COMPLETED", output: { text: "Hello" } }),
    { text: "Hello" },
  );
  assert.deepEqual(
    output({
      status: "COMPLETED",
      output: { text: "Hello", blocked: false },
    }),
    { text: "Hello", blocked: false },
  );
});
const msg = (role, text) => ({ role, parts: [{ type: "text", text }] });
test("turns stay bounded and alternate", () => {
  const history = [msg("user", "a"), msg("assistant", "b"), msg("user", "c")];
  assert.equal(context(history).length, 3);
  assert.equal(context([...history, msg("user", "d")]).length, 1);
  assert.throws(() => context([msg("user", "a".repeat(4097))]));
});
test("cloud errors reveal only host and HTTP status", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response("secret-token", { status: 403 });
  try {
    await assert.rejects(
      api("https://api.example.test/v1", "KEY"),
      (e) => e.message === "api.example.test HTTP 403",
    );
  } finally {
    globalThis.fetch = orig;
  }
});
