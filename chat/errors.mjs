export const replyProblems = {
  server: "服务器出了点问题，请稍后重试。",
  connection: "暂时连不上聊天服务器，请稍后重试。",
  stream: "回复传到聊天页面时中断了，请重试。",
  timeout: "等回复的时间太长了，请重试。",
  access: "推理密钥无效或没有权限，请检查密钥设置。",
  busy: "服务器现在太忙，请等一下再试。",
  noEndpoint: "聊天服务还没配置 Runpod 端点。",
  noKey: "聊天服务还没配置 Runpod 推理密钥。",
  missing: "Runpod 找不到这个端点，请检查端点是否已删除。",
  missingJob: "Runpod 找不到这次推理任务，请重新发送。",
  noReceipt: "Runpod 没有返回任务编号，无法确认请求是否提交成功。",
  invalidResponse: "Runpod 返回的数据格式有误，请稍后重试。",
  request: "服务器没能处理这次请求，请稍后重试。",
  empty: "服务器没有返回可显示的回复，请重试。",
  thinkingLimit: "模型用完了生成额度，未返回正文。请简化问题后重试。",
  inference: "Runpod 报告推理失败，但没有可确认的具体原因。",
  memory: "GPU 显存不够，请缩短对话后再试。",
  systemMemory: "服务器内存不够，请稍后重试。",
  gpuUnavailable: "Runpod 暂时没有可用的 GPU，请稍后重试。",
  modelNotFound: "Runpod 找不到配置的模型，请检查端点的模型设置。",
  startup: "模型在启动时出错，请查看 Runpod 端点的日志。",
  tokenizer: "当前推理镜像不支持模型的分词器，请检查镜像版本。",
  probeArguments: "Runpod 推理镜像拒绝了验证请求的参数，请检查部署器与推理镜像的版本。",
  contextLimit: "这段对话太长，模型处理不了，请缩短消息后再试。",
  canceled: "这次回复已取消，可以重新发送。",
  tooLong: "消息太长了，请缩短后再发。",
  invalid: "这条消息里有无法处理的字符，请删掉后再发。",
  blank: "请先输入消息。",
  unknown: "这次错误的具体原因未能确认。",
};

// COMPLETED is an error only when the response fails output validation.
export const terminalRunpodStatuses = new Set(["FAILED", "TIMED_OUT", "CANCELLED", "COMPLETED"]);

export function visibleReplyError(error) {
  const message = typeof error === "string" ? error : error?.message;
  if (error?.name === "AbortError") return replyProblems.canceled;
  if (error?.name === "TimeoutError") return replyProblems.timeout;
  if (message === "Stream error") return replyProblems.stream;
  return Object.values(replyProblems).includes(message) ? message : replyProblems.unknown;
}

export function runpodFailureText(detail) {
  const message = typeof detail === "string" ? detail : detail?.message;
  if (typeof message !== "string") return undefined;
  if (/unexpected keyword argument ['"]chat_template_kwargs['"]/i.test(message))
    return replyProblems.probeArguments;
  if (/unknown pre-tokenizer type/i.test(message)) return replyProblems.tokenizer;
  if (/(?:cuda|gpu)[^\n]{0,80}out of memory|\bcuda_error_out_of_memory\b/i.test(message))
    return replyProblems.memory;
  if (/out of memory/i.test(message)) return replyProblems.systemMemory;
  if (/no (?:available )?gpus? (?:available|capacity)|no available gpus?\b|insufficient gpu capacity/i.test(message))
    return replyProblems.gpuUnavailable;
  if (/maximum context length|max(?:imum)? model length|context length exceeded|prompt is too long/i.test(message))
    return replyProblems.contextLimit;
  if (/model .{1,160}(?:does not exist|not found)/i.test(message)) return replyProblems.modelNotFound;
  if (/failed to (?:load the model|start (?:the )?model|start (?:the )?worker)|engine core initialization failed/i.test(message))
    return replyProblems.startup;
  return undefined;
}

export function serverReplyError(error) {
  const status = error?.runpodStatus;
  if (status === 401 || status === 403) return replyProblems.access;
  if (status === 429) return replyProblems.busy;
  if (status === 404) return error.runpodAction === "status" ? replyProblems.missingJob : replyProblems.missing;
  if (status === 408 || status === 504 || error?.name === "TimeoutError") return replyProblems.timeout;
  const detail = runpodFailureText(error?.runpodDetail);
  if (detail) return detail;
  if (status >= 500) return replyProblems.server;
  if (status >= 400) return replyProblems.request;
  return visibleReplyError(error);
}
