# EaveChat

用 EaveChat，你可以在自己的 Cloudflare 账户里部署一个私人文字聊天网站。模型可以运行在 Cloudflare Workers AI 上，也可以运行在你自己的 Runpod GPU 端点上。部署完成后，你会得到独立的聊天网址和访问密钥。即使安装平台随后下线，聊天网站仍能运行。

在浏览器中打开部署向导就能开始，无需安装 Node、关联 GitHub、运行 Docker 或编译源码。

如果你要为其他人提供部署向导，请从下文的「发布共享部署器」开始。本仓库包含部署器、聊天应用和测试，公开向导在同级的 eaveChat-page 目录。

## 创建自己的聊天网站

先在 Cloudflare 启用 Workers 和 workers.dev 子域名。打开向导，选择模型，填写目标账户的 Account ID 和 Workers Admin Token。旧版控制台中对应的权限是 Workers Scripts Edit。

推理凭据取决于你选择的服务。

| 推理服务 | 需要准备的凭据 | 提交前要检查的设置 |
|---|---|---|
| Workers AI | 目标 Cloudflare 账户的推理 Token | 向导只列出已映射到官方目录的模型，不会创建 Runpod 端点 |
| Runpod | 有 Serverless GPU 额度的账户和部署 Key | 部署 Key 需要通过 GraphQL 创建端点、通过 REST 查看和删除端点。可以另填一把推理 Key，授权它调用即将创建的端点 |

如果只填一把 Runpod Key，部署器和聊天网站都会用它。请确认这把 Key 同时具备管理和推理权限。

**提交前先核对费用。** 部署器会发送一次真实的推理请求，收到回复后才显示「已就绪」。使用 Runpod 时，检查 GPU 型号、每个 Worker 使用的 GPU 数量、常驻和最大 Worker 数量，以及空闲超时。常驻 Worker 即使空闲也可能计费，页面上的月费估算不会限制实际支出。

提交后请保存私密管理链接和访问密钥。

| 信息 | 用途 |
|---|---|
| 私密管理链接 | 换个标签页继续部署、清理失败的任务，或日后升级实例 |
| 聊天网址和访问密钥 | 实例就绪后登录聊天网站。请在关闭页面前保存密钥 |
| 只读进度链接 | 让别人查看进度，避免分享管理权限 |

关闭向导不会中断 Workflow。首次登录聊天网站后，你可以撤销 Cloudflare 部署 Token。请保留聊天 Worker 使用的推理凭据，尤其是兼作推理凭据的 Runpod 部署 Key。

## 部署中断了怎么办

### 创建端点时超时

先按向导显示的实例名称去 Runpod 查找端点。部署器在发出创建请求前就会记录这次尝试。如果没有收到明确的创建结果，它会暂停，避免重复创建付费资源。

找到端点后，在向导中填写端点 ID 继续。部署器会核对 ID、实例名称和官方 Worker 镜像。确认 Runpod 没有创建端点后，才在新标签页重新开始。

### 验证时断线或报错

收到 Runpod 验证任务编号后，部署器会先加密保存编号，再查询结果。只要临时凭据仍然有效，推理密钥也没变，点击「继续部署」就会先查询原任务。

如果 Runpod 已将任务标记为取消、失败或超时，向导会显示原因。修正配置后再继续，部署器会在原端点上发起一次新的验证。

### 放弃未完成的部署

在向导里输入实例名称，确认清理。你可以换用新的管理凭据，原凭据过期后需要重新填写。部署器只会自动删除带有本次部署标签的 Cloudflare Worker。旧实例若没有标签，请到 Cloudflare 控制台核对后手动处理。删除端点后，再到 Runpod 账单核对是否还有费用。

## 管理已交付的实例

### 升级或调整算力

打开私密管理链接，重新提供本次操作需要的凭据，即可升级聊天 Worker。平台在交付时已删除临时管理凭据。对于部署器创建的 Runpod 端点，还可以修改 GPU、常驻和最大 Worker 数量以及空闲超时（Idle Timeout）。

### 重置访问密钥

如果丢失访问密钥，生成 32 个随机字节，编码成 长度为 64 个字符的小写十六进制字符串。把这串文本作为新密钥，对文本计算 SHA-256，将十六进制摘要写入 Cloudflare Worker Secrets 的 OWNER_HASH。

旧会话会在下一次 HTTP 身份验证时失效。已经打开的连接需要单独关闭。升级现有 Worker 时，部署器会继承当前的 `OWNER_HASH`。

### 停用网站

先在聊天页导出需要保留的记录。如果使用 Runpod，到 Runpod 控制台删除对应端点。然后撤销推理凭据，在 Cloudflare 删除聊天 Worker 和 Durable Object 存储。关闭网页或清空聊天记录都不会停止云资源计费。

## 聊天记录存在哪里

浏览器和 iOS 客户端只向你的聊天 Worker 发送消息。Worker 从 Secret 读取推理凭据，选取最近的完整对话轮次发给模型，以限制上下文长度和显存占用。等模型生成完整回复后，Worker 再把回复传给客户端。

聊天网站用 React 和 assistant-ui 显示消息、接收输入。useAgentChat 连接运行 AIChatAgent 的 Durable Object，单个私人对话保存在其中的 SQLite 数据库里。刷新后可以继续聊天。网页和新版 iOS 每次读取 50 条消息，往前翻可以加载更早的记录。导出时会读取全部历史，网页提供 JSON 文件。

**当前版本没有端到端加密。** Cloudflare 和你选择的推理服务都会处理对话内容。

### 清除数据与日志

在网页打开「聊天设置」，在 iOS 打开「更多操作」。清除本机数据前，请先保存访问密钥和私密管理链接。

| 操作 | 删除什么 | 保留什么 |
|---|---|---|
| 清空全部聊天记录 | 当前对话的 Durable Object 存储，包括历史消息和流式缓存 | 实例、访问密钥、已导出的文件、服务商日志和平台恢复副本 |
| 清除本机数据 | 网页清除当前站点的系统提示词、主题、草稿和登录 Cookie。iOS 删除本机钥匙串中的连接信息 | 服务器上的聊天记录 |

清空聊天记录后，在线网页会收到通知，离线设备需要重新载入。

新版部署器和聊天 Worker 显式关闭了 Workers Observability。已交付的聊天实例需要升级才能应用这一设置。应用只保留分类后的推理错误。

Runpod 普通聊天任务的存活时间（TTL）从提交时算起，为 15 分钟。部署验证任务沿用服务商默认值，便于中断后恢复。TTL 不决定端点日志保留多久，第三方镜像和云平台仍可能记录数据。

## 发布共享部署器

运营者需要一个 Cloudflare 账户，可以与用户部署聊天网站的账户不同。把共享部署器和公开安装页发布到同一个运营者账户。默认情况下，安装页通过 Pages Service Binding 调用部署器。

### 首次发布 Worker

准备 Node.js 24、npm、Python 3.10+ 和 OpenSSL。在部署器仓库根目录运行以下命令。已有安装数据库时，只运行前三行，然后按下一节检查表结构。

```bash
npm ci
npm test
npx wrangler login
npx wrangler d1 create eavechat-installs
```

将创建数据库时返回的 ID 填入 `platform/wrangler.jsonc` 的 `database_id`。新库用 `platform/schema.sql` 建表。下面代码块的最后一行会生成新的 VAULT_KEY 并写入 Worker Secret，**只在首次配置时运行**。

```bash
npx wrangler d1 execute eavechat-installs --remote --config platform/wrangler.jsonc --file platform/schema.sql
npm run deploy
openssl rand -base64 32 | npx wrangler secret put VAULT_KEY --config platform/wrangler.jsonc
```

妥善保管 VAULT_KEY。部署器用它加密临时凭据。更新部署器时保留原密钥，需要轮换时先等所有活动任务结束。

### 升级已有 D1 数据库

升级时复用原数据库。`platform/schema.sql` 已为新库建好下列字段。若使用旧库，先检查 `jobs` 表，只对缺失的列各执行一次对应脚本。

| 缺少的列 | 迁移脚本 |
|---|---|
| `model` | `platform/add-job-model.sql` |
| `runpod_settings` | `platform/add-runpod-settings.sql` |
| provider | `platform/add-provider.sql` |

确认 `jobs` 表包含这些列后，运行上面的 npm run deploy 发布 Worker，跳过生成 VAULT_KEY 的命令。部署器会把选定的模型、GPU 和 Worker 设置保存在任务记录里。

### 发布公开安装页

向导在构建时会读取 `eaveChat-worker` 中的模型和 GPU 配置，请将两个仓库放在同一父目录下。进入 `eaveChat-page` 运行以下命令。已有 Pages 项目时跳过创建项目这一步。如果要启用 Cloudflare OAuth，先完成下一节的配置再构建。

```bash
npm ci
npm run build
npx wrangler pages project create eavechat-page
npx wrangler pages deploy dist --project-name eavechat-page
```

以 Pages 输出的地址为准。确认生产环境的 /jobs 请求能通过 INSTALLER 绑定访问 eavechat-installer，再用测试账户验收。预览环境需要运行安装任务时，请绑定测试部署器。

### 可选的 Cloudflare OAuth 授权

如果希望用户在向导里授权部署，可以[注册 Cloudflare OAuth 客户端](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)。未配置 OAuth 时，用户手动填写 Token。

1. 注册公共客户端，选用 Authorization Code 和 PKCE S256，将 token endpoint authentication method 设为 none。
2. 把 Pages 来源加入允许的 CORS origin。精确登记回调地址，路径为该来源下的 /oauth-callback.html。
3. 从 Cloudflare OAuth scopes 目录查找目标账户 Workers Scripts Edit 对应的 scope ID，只申请部署所需的权限。
4. 构建 Pages 前设置 VITE_CF_OAUTH_CLIENT_ID 和 VITE_CF_WORKER_SCRIPT_SCOPE。

向导只在当前页面的内存里处理授权码、PKCE verifier 和 access token，不申请离线刷新权限。部署器收到临时凭据后会加密保存。

### 部署器保存哪些数据

运营者的 Cloudflare 账户运行 React/Vite 向导、Worker API 和 Workflows。D1 记录资源清单、任务状态和加密的临时凭据。任务成功或清理完成后，部署器立即删除凭据密文。定时任务负责清除过期密文。

每个 Cloudflare 节点按来源 IP 限制新任务，每分钟约 5 次。重试同一个任务不占用新任务额度。

## 维护模型目录

Workers AI 有独立的模型列表。要核对 Runpod 模型推荐的 GPU 型号与数量，查看 `platform/runpod-catalog.mjs`。`platform/core.mjs` 负责把模型配置和用户选择的算力设置组装成端点创建请求。

旧版 Runpod 客户端没有指定模型时，部署器默认使用 Runpod Hub 的官方 vLLM Worker，通过 Runpod GraphQL 把 Hugging Face 上的 `Qwen/Qwen2.5-3B-Instruct` 添加为托管缓存模型。vLLM 从托管缓存加载 Transformers 权重。GGUF 模型由 Runpod Hub 的 llama.cpp Worker 加载，文件名取自模型目录。

新增模型时，在 `platform/runpod-catalog.mjs` 选择模型文件和 GPU，在 `platform/core.mjs` 填写同一 Hub 版本对应的镜像、发布 ID 和最低 CUDA 版本。Qwen4 使用支持其分词器的 llama.cpp b13043，验证请求通过 `extra_body` 传递聊天模板选项。

需要其他运行时、额外控制向量或手动配置分片的模型，完成适配后再开放自动部署。发布前用目标 GPU 做一次冷启动推理验证。旧 GPU 构建工作流和代码仅用于维护旧端点，已交付的端点继续使用原版本。

## 开发与测试

`scripts/build.mjs` 同时构建聊天页面和聊天 Worker，再用 Wrangler 生成可上传的模块。要在本地检查部署器，运行以下命令。

```bash
npm ci
npm test
npm run build
npx wrangler deploy --config platform/wrangler.jsonc --dry-run
```

第一次运行浏览器测试前，用 `npx playwright install chromium` 安装 Chromium，或把环境变量 `CHROME_CHANNEL` 设为 `chrome`，使用本机 Chrome。

- 在部署器仓库构建后，运行 `npm run test:worker`，用 Miniflare 和模拟推理检查 SQLite 消息分页与完整导出。运行 `npm run test:chat` 检查聊天页。
- 在同级 `eaveChat-page` 中依次运行 `npm ci`、`npm test`、`npm run build`、`npm run test:browser`，检查费用计算、语言切换、部署提交和状态轮询。

两个仓库的 GitHub Actions 都在构建后运行 Playwright。Pages 工作流从 `Shandarin/EaveChat` 默认分支读取 `platform/runpod-catalog.mjs`，请确认文件已提交，工作流也有读取权限。

自动化测试覆盖正常交付、重复提交、端点创建结果不明、凭据加密隔离、任务过期和失败处理，以及推理请求和响应格式。两套浏览器测试都模拟云端请求，不创建云资源，也不调用真实推理服务。账户权限、缓存挂载、冷启动和实际费用仍需在自己的云账户中验证。

官方参考：[Cloudflare Agents](https://developers.cloudflare.com/agents/) · [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) · [Runpod 管理凭据](https://docs.runpod.io/get-started/credentials) · [Runpod 模型缓存](https://docs.runpod.io/serverless/endpoints/model-caching) · [Runpod vLLM](https://docs.runpod.io/serverless/vllm/get-started) · [聊天模型](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct)
