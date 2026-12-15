import test from "node:test";
import { historyPage, pageSize } from "../chat/history.mjs";
import assert from "node:assert/strict";
import {
  randomKey,
  validKey,
  hash,
  seal,
  unseal,
  endpointSpec,
  computeSettings,
  RUNPOD_MODEL,
  VLLM_IMAGE,
  publicJob,
  api,
} from "../platform/core.mjs";
import { completionInput, context, output, jobID, submitJob, supportsThinking } from "../chat/jobs.mjs";
import { MODAL_OPTIONS, modalFetch } from "../platform/modal.mjs";
import { replyProblems, serverReplyError, visibleReplyError } from "../chat/errors.mjs";
const secret = btoa("a".repeat(32));
test("shared compute validation honors provider limits and passes GPU count to the runtime", () => {
  for (const model of Object.keys(MODAL_OPTIONS.models))
    assert.ok(computeSettings({},model,MODAL_OPTIONS),model);
  for (const input of [{gpuCount:3},{gpuIds:"ADA_24"},{idleTimeout:1},{workersMin:2,workersMax:1}])
    assert.equal(computeSettings(input,RUNPOD_MODEL,MODAL_OPTIONS),null);
  const spec = endpointSpec("demo",computeSettings({gpuCount:2}));
  assert.equal(spec.gpuCount,2);
  assert.ok(spec.template.env.some(e => e.key === "TENSOR_PARALLEL_SIZE" && e.value === "2"));
});
test("long Modal calls fetch the result without replaying the POST or forwarding credentials offsite", async t => {
  const url = "https://demo.modal.run/";
  const headers = {Authorization:"Bearer example"};
  const mock = t.mock.method(globalThis,"fetch",async (target,init) => {
    assert.equal(init.redirect,"manual");
    assert.deepEqual(init.headers,headers);
    if (target === url) return Response.redirect(url+"?result=123",303);
    assert.equal(target,url+"?result=123");
    assert.equal(init.body,undefined);
    return Response.redirect("https://other.modal.run/",303);
  });
  assert.equal((await modalFetch(url,{headers,method:"POST",body:"private"})).status,303);
  assert.equal(mock.mock.callCount(),2);
});
test("chat errors explain the known cause and hide unexpected provider details", () => {
  for (const [status, message] of [
    [403, replyProblems.access],
    [429, replyProblems.busy],
    [500, replyProblems.server],
    [504, replyProblems.timeout],
  ]) {
    const upstream = Object.assign(new Error("internal provider details"), { runpodStatus: status });
    assert.equal(serverReplyError(upstream), message);
    assert.equal(visibleReplyError(new Error(message)), message);
  }
  assert.equal(visibleReplyError(new Error("internal provider details")), replyProblems.unknown);
  assert.equal(visibleReplyError(new Error("Stream error")), replyProblems.stream);
  assert.equal(serverReplyError({ runpodStatus: 404, runpodAction: "status" }), replyProblems.missingJob);
  assert.throws(() => output({ status: "TIMED_OUT" }), { message: replyProblems.timeout });
  assert.throws(() => output({ status: "FAILED" }), { message: replyProblems.inference });
  assert.throws(() => output({ status: "FAILED", error: "CUDA out of memory. Private worker details." }), {
    message: replyProblems.memory,
  });
  assert.throws(() => output({ status: "COMPLETED", output: { error: { message: "maximum context length exceeded" } } }), {
    message: replyProblems.contextLimit,
  });
});
test("Runpod errors discard raw response text and only shorten chat TTL", async t => {
  const env = { ENDPOINT: "test", INFERENCE_KEY: "mock" };
  const policies = [];
  t.mock.method(globalThis, "fetch", async (_, request) => {
    policies.push(JSON.parse(request.body).policy);
    return Response.json({ error: "CUDA out of memory. Private prompt" }, { status: 500 });
  });
  for (const verification of [false, true]) {
    await assert.rejects(submitJob(env, [], { verification }), error => {
      assert.doesNotMatch(JSON.stringify(error), /Private prompt/);
      return serverReplyError(error) === replyProblems.memory;
    });
  }
  assert.deepEqual(policies, [{ ttl: 900000 }, undefined]);
});
test("the error identifies which Runpod setting is missing", async () => {
  await assert.rejects(submitJob({}, []), { message: replyProblems.noEndpoint });
  await assert.rejects(submitJob({ ENDPOINT: "endpoint1" }, []), { message: replyProblems.noKey });
});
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
test("Runpod spec attaches the Hugging Face cache to the official vLLM worker", () => {
  const spec = endpointSpec("test");
  assert.equal(spec.template.imageName, VLLM_IMAGE);
  const revision = spec.template.env.find(entry => entry.key === "MODEL_REVISION").value;
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.deepEqual(spec.modelReferences, ["https://huggingface.co/" + RUNPOD_MODEL + ":" + revision]);
  assert.ok(spec.template.env.some(({ key, value }) => key === "MODEL_NAME" && value === RUNPOD_MODEL));
  assert.ok(spec.template.env.some(({ key, value }) => key === "HF_HUB_OFFLINE" && value === "1"));
  assert.equal(spec.flashBootType, "FLASHBOOT");
  assert.equal(spec.workersMin, 0);
  assert.equal(spec.workersMax, 1);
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
  const reply = { choices: [{ message: { content: "Hello from vLLM" } }] };
  for (const result of [reply, [reply]]) {
    assert.deepEqual(output({ status: "COMPLETED", output: result }), { text: "Hello from vLLM" });
  }
  assert.throws(() => output({
    status: "COMPLETED",
    output: [{ choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "internal reasoning" } }] }],
  }), { message: replyProblems.thinkingLimit });
  assert.throws(() => output({ status: "COMPLETED", output: [{ error: { message: "startup failure" } }] }));
});
test("Runpod chat only sends thinking settings for supported models", async () => {
  const originalFetch = globalThis.fetch;
  const qwen4 = "OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF";
  const requests = [];
  globalThis.fetch = async (url, request) => {
    assert.equal(url, "https://api.runpod.ai/v2/endpoint1/run");
    assert.equal(request.headers.Authorization, "Bearer key");
    const { input } = JSON.parse(request.body);
    assert.equal(input.openai_route, "/v1/chat/completions");
    requests.push(input.openai_input);
    assert.deepEqual(input.openai_input.messages.at(-1), { role: "user", content: "Hello" });
    return Response.json({ id: "job-1" });
  };
  try {
    const env = { ENDPOINT: "endpoint1", INFERENCE_KEY: "key", MODEL_NAME: RUNPOD_MODEL };
    const messages = [{ role: "user", content: "Hello" }];
    assert.equal(await submitJob(env, messages, { thinking: true }), "job-1");
    const ggufEnv = { ...env, MODEL_NAME: qwen4 };
    assert.equal(supportsThinking(env), false);
    assert.equal(supportsThinking(ggufEnv), true);
    assert.equal(supportsThinking({ ...ggufEnv, PROVIDER: "modal" }), false);
    const direct = completionInput({...ggufEnv,PROVIDER:"modal",MODEL_SOURCE:"{}"}, [], "",true);
    assert.equal(direct.chat_template_kwargs.enable_thinking,true);
    assert.equal(direct.max_tokens,512+direct.reasoning_budget_tokens);
    await submitJob(ggufEnv, messages);
    await submitJob(ggufEnv, messages, { thinking: true });
    assert.equal(requests[0].model, RUNPOD_MODEL);
    assert.equal(requests[0].extra_body, undefined);
    assert.deepEqual(requests.map((request) => request.max_tokens), [512, 512, 1536]);
    assert.equal(requests[1].chat_template_kwargs, undefined);
    assert.equal(requests[2].chat_template_kwargs, undefined);
    assert.deepEqual(requests[1].extra_body, { chat_template_kwargs: { enable_thinking: false } });
    assert.deepEqual(requests[2].extra_body, {
      chat_template_kwargs: { enable_thinking: true },
      reasoning_budget_tokens: 1024,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
const msg = (role, text) => ({ role, parts: [{ type: "text", text }] });
test("history cursor keeps older pages stable when messages arrive", () => {
  const all = Array.from({ length: pageSize + 2 }, (_, i) => ({ id: String(i) }));
  const recent = historyPage(all);
  assert.equal(recent.length, pageSize);
  const older = historyPage([...all, { id: "later" }], recent[0].id);
  assert.deepEqual([...older, ...recent], all);
  assert.deepEqual(historyPage(all, older[0].id), []);
  assert.equal(historyPage(all, "missing"), null);
});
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
