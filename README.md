# EaveChat

面向个人用户的自部署文字助手。访问创建页，选择 Cloudflare Workers AI 或 Runpod 进行推理。聊天网站部署在自己的 Cloudflare 账户中，完成后获得独立网址和访问密钥。公开向导位于同级 eaveChat-page 目录，本目录包含共享部署器、用户聊天应用和测试。

## 谁需要做什么

**产品运营者**完成下面的一次性发布。**最终用户**只需要浏览器，以及已启用 Workers 的 Cloudflare 账户。选择 Runpod 时还需要具备 Serverless GPU 额度的 Runpod 账户。部署会产生真实云费用。

### 1. 发布共享部署器

未指定模型的旧版 Runpod 客户端默认使用 Runpod Hub 的官方 vLLM worker。部署器通过 Runpod GraphQL 将 Hugging Face 的 `Qwen/Qwen2.5-3B-Instruct` 附加为托管缓存模型。Transformers 权重通过 vLLM 的托管缓存加载。GGUF 使用 Runpod Hub 的 llama.cpp Worker，按模型目录指定的文件加载。部署器创建专属端点后发送一次推理请求，收到回复才标记就绪。Cloudflare Workers AI 保留独立的模型列表。

EaveChat 的 Runpod 模型目录配对模型权重与运行时。新增模型时，在 `platform/runpod-catalog.mjs` 选定模型文件和 GPU，在 `platform/core.mjs` 维护同一 Hub 发布对应的镜像、发布 ID 和最低 CUDA 版本。Qwen4 使用支持其分词器的 llama.cpp b13043，验证请求通过 `extra_body` 传递聊天模板选项。需要其他运行时、额外控制向量或手动配置分片的模型在适配前不开放自动部署。发布新模型前，用目标 GPU 完成一次冷启动推理验证。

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

若已有数据库的 `jobs` 表尚无 `runpod_settings` 列，同样在发布前执行一次 `platform/add-runpod-settings.sql`。向导选定的 GPU 和 Worker 设置随自动部署任务保存。

### 2. 发布公开安装页

页面构建会从同级 `eaveChat-worker` 读取模型和 GPU 目录。保留两个目录的同级结构，在同一 Cloudflare 账户中，从 `eaveChat-page` 执行：

```bash
npm ci
npm run build
npx wrangler pages project create eavechat-page
npx wrangler pages deploy dist --project-name eavechat-page
```

公开地址以 Pages 输出为准。Pages 的同源 /jobs 接口通过 INSTALLER 绑定访问 eavechat-installer。确认生产环境绑定已生效后，用测试账户验收；预览环境如需运行安装任务，应绑定测试部署器。

### 3. 用户创建聊天实例

1. 在公开页选择模型，输入 Cloudflare Account ID 和目标账户的 Workers Admin Token。Workers AI 需要目标账户的推理 Token，Runpod 需要部署 Key。旧版 Cloudflare 界面可选 Workers Scripts Edit。启用 workers.dev 子域名。Runpod 部署 Key 需具备 GraphQL 端点创建和 REST 端点查看、清理权限。独立推理 Key 选填。留空时部署 Key 同时用于管理和推理，必须具备这两类权限。用于推理的 Key 必须能调用随后创建的端点。
2. 提交后私下保存管理链接和聊天访问密钥。关闭页面后 Workflow 继续。管理链接可在新标签页继续部署或清理。分享进度时使用只读链接。
3. 首次测试回复通过后，打开聊天网址并登录。可以撤销 Cloudflare 部署 Token。请保留写入聊天 Worker 的推理凭据。Runpod 单 Key 安装使用部署 Key 进行推理。已交付实例的日常聊天独立于安装平台。

## 数据流与实现

| 部分 | 运行位置 | 状态 |
|---|---|---|
| React/Vite 创建向导、Worker API、Workflows | 运营者的 Cloudflare | D1 记录资源清单、状态和加密的临时凭据；成功或清理后立即删除密文，过期密文由定时任务清除 |
| React、assistant-ui、AIChatAgent | 用户的 Cloudflare | assistant-ui 负责消息展示与输入，useAgentChat 连接用户的 Durable Object。单个私人对话保存在 SQLite，支持刷新续聊与 JSON 导出 |
| 聊天模型 | 用户选择的 Workers AI 或 Runpod | 根据本轮上下文生成回复，完成后返回文本 |

客户端只向用户的聊天 Worker 发消息。推理凭据放在 Worker Secret。网页和新版 iOS 每次读取 50 条消息，可按需加载更早的记录。导出读取完整历史。消息历史会截取最近的完整轮次以控制上下文和显存；写入历史的数据与发送到模型的上下文长度不同。聊天 Worker 等待推理完成后传输完整回复。Cloudflare 和选用的推理服务会处理请求。自部署不等于端到端加密。

`scripts/build.mjs` 将聊天页面与聊天 Worker 在发布时一次构建，用 Wrangler 生成可上传的模块。最终用户无须安装 Node、链接 GitHub、运行 Docker 或编译源码。

## 成本、失败与移交

- Runpod 的 GPU 型号、每个 Worker 的 GPU 数量及运行时由模型目录和部署设置决定，详见 `platform/runpod-catalog.mjs` 和 `platform/core.mjs`。部署前核对常驻数量、最大数量和空闲超时。常驻 Worker 空闲时也可能计费。费用试算不构成月费上限。Workers AI 不创建 Runpod 端点。
- 提交端点创建请求前会持久化创建意图。若请求超时且状态不明，向导不会自动再开一个端点。按任务显示的名称在 Runpod 核对；已有端点可填写 ID 恢复，后台验证端点 ID、任务名称和官方 worker 镜像。确认云端未创建时可在新标签页重新开始。
- 收到验证任务编号后，部署器会在首次查询前将编号写入加密凭据。临时凭据还有效且推理密钥不变时，继续部署会先检查原任务。Runpod 报告验证任务取消、失败或超时后，部署器会结束本次验证并显示终态。修正端点配置后，继续部署会在已关联端点上发起新的验证。
- 失败后可在向导清理本次部署。输入实例名称确认，可随时更换管理凭据，过期后需要重新填写。Cloudflare Worker 必须带有本次部署标签才会自动删除。旧任务若遇到无标签的 Worker，请在 Cloudflare 控制台核对并处理。端点删除请求返回后仍应在 Runpod 账单中核对残余费用。
- 安装器对每个 Cloudflare 节点上的新任务按来源 IP 限流，每分钟约 5 次。已有任务的幂等重试不计入该限制。
- 完成交付后平台已丢弃管理凭据。结束使用时，若使用 Runpod，先从 Runpod 控制台删除对应端点。撤销推理凭据，在 Cloudflare 删除相应 Worker 和 Durable Object 存储。删除前可从聊天页导出记录。平台域名下线或平台账户停用不影响已经交付的聊天网址。
- 访问密钥丢失时，可在用户自己的 Cloudflare Worker Secrets 中将 OWNER_HASH 更新为新随机 32 字节十六进制密钥的 SHA-256 十六进制摘要。升级现有 Worker 会继承其当前的 `OWNER_HASH`。旧会话将在下一次 HTTP 身份验证时失效；已建立的连接需要关闭。

## 开发验证

```bash
npm ci
npm test
npm run build
npx wrangler deploy --config platform/wrangler.jsonc --dry-run
```

构建后运行 `npm run test:worker`，在本地 Miniflare 中用模拟推理验证 SQLite 消息分页和完整导出。运行 `npm run test:chat` 验证聊天页。在同级 `eaveChat-page` 中依次运行 `npm ci`、`npm test`、`npm run build`、`npm run test:browser`，验证费用计算、语言切换、部署提交和状态轮询。首次运行可用 `npx playwright install chromium` 安装测试浏览器，或将环境变量 `CHROME_CHANNEL` 设为 `chrome` 使用本机 Chrome。两套浏览器测试均模拟云端请求，不创建资源或调用实际推理服务。

两个仓库的 GitHub Actions 在构建后运行各自的 Playwright 测试。Pages 工作流从 `Shandarin/EaveChat` 默认分支读取 `platform/runpod-catalog.mjs`，需要该文件已提交且工作流可读取。

测试覆盖部署任务的正常交付、重复提交、模糊创建结果、凭据加密隔离、过期/失败策略及推理请求和响应格式验证。云账户权限、缓存挂载、真实冷启动和费用须在自己的云账户中验证。旧的 GPU 构建工作流和代码留作旧端点维护。已交付端点继续运行自己的既有版本。

官方参考：[Cloudflare Agents](https://developers.cloudflare.com/agents/) · [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) · [Runpod 管理凭据](https://docs.runpod.io/get-started/credentials) · [Runpod 模型缓存](https://docs.runpod.io/serverless/endpoints/model-caching) · [Runpod vLLM](https://docs.runpod.io/serverless/vllm/get-started) · [聊天模型](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct)

## 多供应商部署与升级

已有 D1 数据库升级此版本前执行一次 `platform/add-provider.sql`。新数据库使用完整的 `platform/schema.sql`。管理链接持有人可重新提供本次操作所需的凭据，升级当前聊天 Worker。Runpod 自动创建的端点支持修改 GPU、常驻和最大 workers、Idle Timeout。Workers AI 仅列出已映射到官方目录的模型。

### 可选 Cloudflare OAuth

在 Cloudflare 注册公共客户端，使用 Authorization Code、PKCE S256 和 token endpoint authentication method none。登记 Pages 来源为允许的 CORS origin，将该来源的 /oauth-callback.html 注册为精确回调地址。通过 Cloudflare OAuth scopes 目录确认与目标账户 Workers Scripts Edit 对应的 scope ID。只注册此部署需要的权限。构建 Pages 前设置 VITE_CF_OAUTH_CLIENT_ID 和 VITE_CF_WORKER_SCRIPT_SCOPE。未配置时向导使用手动 Token。部署授权码、PKCE verifier 和 access token 仅在当前页面内存中处理，部署器沿用已有的临时加密凭据机制。不申请离线刷新权限。

[注册 Cloudflare OAuth 客户端](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)
