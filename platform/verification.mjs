import { replyProblems, terminalRunpodStatuses, visibleReplyError } from "../chat/errors.mjs";
import { missingProbe, seal } from "./core.mjs";
import { run, stepJob } from "./job-store.mjs";

export async function verifyDeployment(env, id, step, once, previousProbe) {
  const probe = async (data) => {
    const [j, k] = await stepJob(env, id);
    const action = !data ? "等待聊天网站就绪" : data.id ? "查询验证任务" : "提交验证任务";
    const uncertain = data && !data.id ? "。提交结果未知，继续部署可能产生 GPU 费用" : "";
    // A Modal endpoint scaled to zero can load its weights during this first request.
    const timeout = j.provider === "modal" && !data?.id ? 900_000 : 35_000;
    const res = await fetch(j.url + "/verify", {
      method: data ? "POST" : "HEAD",
      headers: {
        Authorization: "Bearer " + k.verify,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(data ? timeout : 5000),
    }).catch((error) => {
      const cause = error.name === "TimeoutError" ? "等待响应超时" : "连接失败";
      throw new Error(action + "：聊天网站 /verify " + cause + uncertain);
    });
    if (!data) {
      if (res.status !== 204)
        throw new Error(action + "：聊天网站 /verify 返回 HTTP " + res.status);
      return;
    }
    const reply = await res.json().catch(() => null);
    if (!res.ok) {
      if ([replyProblems.payment, replyProblems.quota].includes(reply?.billing))
        throw new Error(reply.billing);
      if (res.status === 502 && ["workers-ai","modal"].includes(reply?.source)) {
        const permission = reply.source === "modal" ? "Modal 端点 Bearer 推理权限" : "目标账户 Workers AI 推理权限";
        throw new Error(action + (reply.status === 403 || reply.status === 401 ? "：请检查" + permission : "：" + reply.source + " 推理验证失败"));
      }
      if (res.status === 502 && reply?.source === "runpod") {
        const status = reply.runpodStatus;
        if (data.id && status === 404) return { missing: true };
        if (status === 401 || status === 403)
          throw new Error(action + "：Runpod 拒绝访问 (HTTP " + status + ")，请检查用于推理的 Key 是否有效并有权调用此端点");
        const reason = Number.isInteger(status) ? "HTTP " + status
          : reply.reason === "timeout" ? "等待响应超时"
          : reply.reason === "connection" ? "连接失败" : "未返回有效结果";
        throw new Error(action + "：Runpod " + reason + uncertain);
      }
      throw new Error(action + "：聊天网站 /verify 返回 HTTP " + res.status + uncertain);
    }
    if (data.id ? typeof reply?.ready !== "boolean"
      : typeof reply?.id !== "string" || !/^[a-zA-Z0-9_-]{1,180}$/.test(reply.id))
      throw new Error(action + "：聊天网站返回的验证回执无效" + uncertain);
    return reply;
  };
  if (!previousProbe) {
    await step.do("wait for chat address", {
      retries: { limit: 8, delay: "5 seconds", backoff: "constant" },
      timeout: "10 seconds",
    }, async () => { await probe(); });
  }
  const probeID = previousProbe || await step.do(
    "send harmless chat probe",
    {...once,timeout:"16 minutes"},
    async () => (await probe({})).id,
  );
  // Save the receipt before the first status request, which can fail independently.
  if (!previousProbe) await step.do("save pending inference receipt", async () => {
    const [, keys] = await stepJob(env, id);
    keys.pendingProbe = probeID;
    await run(env, "UPDATE jobs SET envelope=? WHERE id=?",
      await seal(env.VAULT_KEY, id, keys), id);
  });
  let result;
  for (let i = 0; i < 32; i++) {
    await step.sleep("wait for GPU " + i, Math.min(60, 10 + i * 5) + " seconds");
    result = await step.do(
      "check chat reply " + i,
      async () => {
        const { ready, terminal, detail, missing } = await probe({ id: probeID });
        if (missing) return { missing: true };
        return terminalRunpodStatuses.has(terminal)
          ? { ready: false, terminal, detail: visibleReplyError(detail) }
          : { ready };
      },
    );
    if (result === true || result.ready) break;
    if (result.missing) throw new Error(missingProbe);
    if (terminalRunpodStatuses.has(result.terminal)) {
      await step.do("clear finished inference receipt", async () => {
        const [, keys] = await stepJob(env, id);
        delete keys.pendingProbe;
        await run(env, "UPDATE jobs SET envelope=? WHERE id=?",
          await seal(env.VAULT_KEY, id, keys), id);
      });
      throw new Error("Runpod 验证任务 " + result.terminal + "。" + result.detail);
    }
  }
  if (result !== true && !result?.ready) {
    throw new Error("GPU 仍在启动。继续部署会检查原推理任务。");
  }
}
