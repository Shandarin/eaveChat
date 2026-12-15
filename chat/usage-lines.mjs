const labels = {
  ok:["最近请求成功","Last request succeeded"],
  payment:["余额不足或需续费","Payment required"],
  quota:["额度已用完","Quota exhausted"],
  access:["密钥或权限异常","Check credentials"],
  limited:["请求受限","Rate limited"],
  failed:["最近请求失败","Last request failed"],
  none:["暂无请求","No requests yet"],
};
const healthLabels = {
  ok:["固定版本可用","Pinned version available"],
  moved:["仓库或路径已变更，请核对端点配置","Source moved. Check endpoint settings."],
  missing:["找不到仓库或版本","Repository or revision not found"],
  restricted:["仓库访问受限","Repository access restricted"],
  weights:["分片缺失或权重已变化","Missing shards or changed weights"],
  stale:["检查结果已过期","Check overdue"],
  unknown:["暂时无法确认","Check unavailable"],
};
export function healthLabel(status, english = false) {
  return (healthLabels[status] ?? healthLabels.unknown)[Number(english)];
}

export function usageLines(data, english = false) {
  const pick = (zh, en) => english ? en : zh;
  const money = n => Number.isFinite(n) ? "$" + n.toFixed(6).replace(/0{1,4}$/, "") : "—";
  const { period, requests = 0, failed = 0, input, output, measured = 0, priced = 0 } = data;
  const lines = [
    [pick("Cloudflare 聊天服务","Cloudflare chat service"), pick("可访问","Reachable")],
    [period + " UTC", (labels[data.status] || labels.none)[Number(english)]],
    [pick("请求 / 失败","Requests / failed"), requests + " / " + failed],
    [pick("输入 / 输出 Token","Input / output tokens"), measured ? input + " / " + output : "—"],
    [pick("返回 Token 的请求","Token reports"), measured + " / " + requests],
  ];
  if (data.provider === "runpod" || data.provider === "modal") {
    const endpoints = {
      active:pick("有可用或运行中的 Worker","Workers available or running"),
      starting:pick("启动中","Starting"),
      unhealthy:pick("Worker 异常","Unhealthy workers"),
      idle:pick("暂无活跃 Worker","No active workers"),
    };
    const name = data.provider === "modal" ? "Modal" : "Runpod";
    lines.push([name + pick(" 端点"," endpoint"), endpoints[data.endpoint] ?? "—"]);
    if (data.provider === "modal") {
      lines.push([pick("本月环境剩余预算","Environment budget left"),money(data.budgetRemaining)],
        [pick("本月工作区账单","Workspace bill this month"),money(data.workspaceBilled)],
        [pick("本月应用计量费用","App cost this month"),money(data.billed)]);
    } else {
      lines.push([pick("账户余额","Account balance"), money(data.balance)],
        [pick("本月端点账单","Endpoint bill this month"), money(data.billed)]);
    }
  }
  lines.push([data.provider === "runpod" ? pick("执行费估算","Execution estimate") : pick("推理费估算","Inference estimate"),
    priced ? money(data.estimate) + " (" + priced + "/" + requests + ")" : "—"]);
  if (data.updated) lines.push([pick("最近请求","Last request"), new Date(data.updated).toLocaleString()]);
  return lines;
}
