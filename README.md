# EaveChat

面向个人用户的自部署文字助手。访问创建页，连接自己的 Cloudflare 和 Runpod，完成后获得独立网址和访问密钥。聊天模型在自己的 Runpod 实例中运行。公开向导位于同级 eaveChat-page 目录，本目录包含共享部署器、用户聊天应用和测试。

## 谁需要做什么

**产品运营者**完成下面的一次性发布。**最终用户**只需要浏览器，以及已启用 Workers 的 Cloudflare 账户和具备 Serverless GPU 额度的 Runpod 账户。部署会产生真实云费用。

### 1. 发布共享部署器

默认模型使用 Runpod Hub 的官方 vLLM worker。部署器通过 Runpod GraphQL 将 Hugging Face 的 `Qwen/Qwen2.5-3B-Instruct` 附加为托管缓存模型。其他可选模型接入用户已有的 Runpod Serverless 端点。该端点需要接受 worker-vllm 的排队式聊天请求，并使用所选仓库 ID 作为服务模型名。

使用 Node.js 24、npm、Python 3.10+。在项目根目录执行：

```bash
npm ci
npm test
npx wrangler login
npx wrangler d1 create eavechat-installs
```

在 `platform/wrangler.jsonc` 中把 `database_id` 替换为安装数据库的 ID。首次部署创建数据库，更新时复用已有数据库。平台运营者账户和最终用户账户可以不同。

```bash
npx wrangler d1 execute eavechat-installs --remote --config platform/wrangler.jsonc --file platform/schema.sql
npm run deploy
openssl rand -base64 32 | npx wrangler secret put VAULT_KEY --config platform/wrangler.jsonc
```

保存 VAULT_KEY。它用于加密任务中的临时凭据，轮换前须等待活动任务结束。部署器默认只通过 Pages Service Binding 接入。

升级已有安装数据库时，若 `jobs` 表尚无 `model` 列，发布新 Worker 前执行一次 `platform/add-job-model.sql`。全新数据库由 `platform/schema.sql` 建好该列。

### 2. 发布公开安装页

在同一 Cloudflare 账户中，从同级目录 `eaveChat-page` 执行：

```bash
npm ci
npm run build
npx wrangler pages project create eavechat-page
npx wrangler pages deploy dist --project-name eavechat-page
```

公开地址以 Pages 输出为准。Pages 的同源 /jobs 接口通过 INSTALLER 绑定访问 eavechat-installer。确认生产环境绑定已生效后，用测试账户验收；预览环境如需运行安装任务，应绑定测试部署器。

### 3. 用户创建聊天实例

1. 在公开页输入 Cloudflare Account ID、目标账户的 Workers Admin Token 和 Runpod 部署 Key。旧版 Cloudflare 界面可选 Workers Scripts Edit。启用 workers.dev 子域名。Runpod 部署 Key 需具备 GraphQL 端点创建和 REST 端点查看、清理权限。独立推理 Key 选填。留空时部署 Key 同时用于管理和推理，必须具备这两类权限。用于推理的 Key 必须能调用随后创建的端点。
2. 提交后私下保存管理链接和聊天访问密钥。关闭页面后 Workflow 继续。管理链接可在新标签页继续部署或清理。分享进度时使用只读链接。
3. 首次测试回复通过后，打开聊天网址并登录。可以撤销 Cloudflare 部署 Token。请保留写入聊天 Worker 的 Runpod Key，单 Key 安装时就是你填写的部署 Key。已交付实例的日常聊天独立于安装平台。

## 数据流与实现

| 部分 | 运行位置 | 状态 |
|---|---|---|
| React/Vite 创建向导、Worker API、Workflows | 运营者的 Cloudflare | D1 记录资源清单、状态和加密的临时凭据；成功或清理后立即删除密文，过期密文由定时任务清除 |
| React 聊天界面、AIChatAgent | 用户的 Cloudflare | 单个私人对话使用 Durable Object 的 SQLite，支持重新登录、刷新续聊与 JSON 导出 |
| 聊天模型 | 用户的 Runpod | GPU 根据本轮上下文生成回复，完成后返回文本 |

客户端只向用户的聊天 Worker 发消息。Runpod Key 放在 Worker Secret。消息历史会截取最近的完整轮次以控制上下文和显存；写入历史的数据与发送到模型的上下文长度不同。聊天 Worker 等待推理完成后传输完整回复。Cloudflare 与 Runpod 会处理请求；自部署不等于端到端加密。

`scripts/build.mjs` 将聊天页面与聊天 Worker 在发布时一次构建，用 Wrangler 生成可上传的模块。最终用户无须安装 Node、链接 GitHub、运行 Docker 或编译源码。

## 成本、失败与移交

- 固定一个兼容 CUDA 13 的 24 GB GPU 池，启用 FlashBoot，最多一个 worker，最少为零。启动、运行和空闲等待可能计费。并发上限不能保证月费封顶，最终以云账单为准。
- 提交端点创建请求前会持久化创建意图。若请求超时且状态不明，向导不会自动再开一个端点。按任务显示的名称在 Runpod 核对；已有端点可填写 ID 恢复，后台验证端点 ID、任务名称和官方 worker 镜像。确认云端未创建时可在新标签页重新开始。
- 失败后可在向导清理本次部署。输入实例名称确认，可随时更换管理凭据，过期后需要重新填写。Cloudflare Worker 必须带有本次部署标签才会自动删除。旧任务若遇到无标签的 Worker，请在 Cloudflare 控制台核对并处理。端点删除请求返回后仍应在 Runpod 账单中核对残余费用。
- 安装器对每个 Cloudflare 节点上的新任务按来源 IP 限流，每分钟约 5 次。已有任务的幂等重试不计入该限制。
- 完成交付后平台已丢弃管理凭据。结束使用时，从 Runpod 控制台删除对应端点、撤销推理凭据，在 Cloudflare 删除相应 Worker 和 Durable Object 存储。删除前可从聊天页导出记录。平台域名下线或平台账户停用不影响已经交付的聊天网址。
- 访问密钥丢失时，可在用户自己的 Cloudflare Worker Secrets 中将 OWNER_HASH 更新为新随机 32 字节十六进制密钥的 SHA-256 十六进制摘要。旧会话将在下一次 HTTP 身份验证时失效；已建立的连接需要关闭。

## 开发验证

```bash
npm ci
npm test
npm run build
npx wrangler deploy --config platform/wrangler.jsonc --dry-run
```

测试覆盖部署任务的正常交付、重复提交、模糊创建结果、凭据加密隔离、过期/失败策略及推理请求和响应格式验证。云账户权限、缓存挂载、真实冷启动和费用须在自己的云账户中验证。旧的 GPU 构建工作流和代码留作旧端点维护。已交付端点继续运行自己的既有版本。

官方参考：[Cloudflare Agents](https://developers.cloudflare.com/agents/) · [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) · [Runpod 管理凭据](https://docs.runpod.io/get-started/credentials) · [Runpod 模型缓存](https://docs.runpod.io/serverless/endpoints/model-caching) · [Runpod vLLM](https://docs.runpod.io/serverless/vllm/get-started) · [聊天模型](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct)
