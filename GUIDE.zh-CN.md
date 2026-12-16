# EaveChat 部署与运维指南

[English overview](README.md) · [中文简介](README.zh-CN.md)

公开向导支持 Modal 和 Runpod。下文也保留了 Cloudflare Workers AI 的配置说明，供维护已有实例时参考。

在浏览器中打开部署向导就能开始，无需安装 Node、关联 GitHub、运行 Docker 或编译源码。

如果你要为其他人提供部署向导，请从下文的「发布共享部署器」开始。本仓库包含部署器、聊天应用和测试，公开向导在同级的 eaveChat-page 目录。

## 创建自己的聊天网站

先在 Cloudflare 启用 Workers 和 workers.dev 子域名。打开向导，选择模型，填写目标账户的 Account ID 和 Workers Admin Token。旧版控制台中对应的权限是 Workers Scripts Edit。

推理凭据取决于你选择的服务。

| 推理服务 | 需要准备的凭据 | 提交前要检查的设置 |
|---|---|---|
| Modal | 在 Settings → API Tokens 创建的管理凭据 | 需要读取环境、部署及停止 App、读取标签和管理 Proxy Tokens 的权限 |
| Workers AI | 目标 Cloudflare 账户的推理 Token | 向导只列出已映射到官方目录的模型，不会创建 Runpod 端点 |
| Runpod | 有 Serverless GPU 额度的账户和部署 Key | 部署 Key 需要通过 GraphQL 创建端点、通过 REST 查看和删除端点。可以另填一把推理 Key，授权它调用即将创建的端点 |

选择 Modal 后，将 API Token ID 和 Secret 用英文句点拼成 `ak-xxxx.as-xxxx` 填入向导。部署器在默认环境创建一个 [GPU App](https://modal.com/docs/guide/gpu)，使用 vLLM 加载 Transformers 权重，使用 llama.cpp 加载 GGUF。首次构建需要下载权重，可能耗时较长。

Modal 和 Runpod 共用算力表单。选择 GPU 型号和每个 Worker 的卡数，再设置常驻数、最大 Worker 数和空闲超时。默认 0–1 个 Worker，空闲 60 秒后缩容。常驻 Worker 在空闲时也会计费。试算只覆盖 GPU 费用，实际开销以供应商账单为准。

部署器会将管理凭据发送给运营者的 Modal 部署服务，并加密保留到清理实例时。聊天 Worker 使用自动创建的 [Proxy Token](https://modal.com/docs/guide/webhook-proxy-auth) 直接调用端点。原有手动接入的实例仍使用自备的端点和 Proxy Token，需自行停用端点。

新版网页向导也会加密保留 Runpod 凭据直到清理实例。如果只填一把 Runpod Key，部署器和聊天网站都会用它。请确认这把 Key 同时具备管理和推理权限。另填独立推理 Key 后，聊天网站只会收到推理 Key。

部署两个平台共用的模型前，部署器会向 Hugging Face 查询固定提交的文件清单，检查权重分片。GGUF 文件按每个分片的 SHA-256 匹配。若固定提交返回 404，只有当前版本的全部 GGUF 分片哈希都相符，部署器才会改用新的提交和路径。预检失败时不会创建端点，可以在上游恢复后重试。仅在 Modal 目录中的模型直接按仓库名下载。

**提交前先核对费用。** 部署器会发送一次真实的推理请求，收到回复后才显示「已就绪」。使用 Runpod 时，检查 GPU 型号、每个 Worker 使用的 GPU 数量、常驻和最大 Worker 数量，以及空闲超时。常驻 Worker 即使空闲也可能计费，页面上的月费估算不会限制实际支出。

提交后请保存私密管理链接和访问密钥。

| 信息 | 用途 |
|---|---|
| 私密管理链接 | 换个标签页继续部署、清理失败的任务，或日后升级实例 |
| 聊天网址和访问密钥 | 实例就绪后登录聊天网站。请在关闭页面前保存密钥 |
| 只读进度链接 | 让别人查看进度，避免分享管理权限 |

关闭向导不会中断 Workflow。首次登录聊天网站后，你可以撤销 Cloudflare 部署 Token。请保留聊天 Worker 使用的推理凭据，尤其是兼作推理凭据的 Runpod 部署 Key。

## 部署中断了怎么办

首次提交后没有收到响应，可以在原标签页用相同配置重试。部署器会复用原任务。如果供应商、模型、账户或算力设置等发生变化，向导会提示冲突。选择「恢复原任务」查看原部署，或选择「另建部署」在新标签页中重新填写。另建部署不会停止原实例计费。

### 创建端点时超时

先按向导显示的实例名称去 Runpod 查找端点。部署器在发出创建请求前就会记录这次尝试。如果没有收到明确的创建结果，它会暂停，避免重复创建付费资源。

找到端点后，在向导中填写端点 ID 继续。部署器会核对 ID、实例名称和官方 Worker 镜像。确认 Runpod 没有创建端点后，才在新标签页重新开始。

### 验证时断线或报错

收到 Runpod 验证任务编号后，部署器会先加密保存编号，再查询结果。网络中断后，如果临时凭据仍然有效，推理密钥和算力设置也没变，点击「继续部署」会先查询原任务。

如果 Runpod 查询任务时返回 404，向导会提示原任务已找不到。点击「重新验证」才会发送新的推理请求，可能产生费用。聊天网站自身返回 404 时，请先检查网站和路由。

如果 Runpod 已将任务标记为取消、失败或超时，向导会显示原因。修正配置后再继续，部署器会在原端点上发起一次新的验证。

### 放弃未完成的部署

在 iOS 的部署失败页，选择「清理部署」并输入完整实例名，可删除本次部署的云资源。若清理中断，请核对权限后选择「继续清理」。只想重新部署或连接已有助手时，先保存私密管理链接和聊天访问密钥，再选择「断开本机连接」。断开只清除本机连接信息，原任务和云资源仍会保留，可能继续计费。

在向导里输入实例名称，确认清理。你可以换用新的管理凭据，原凭据过期后需要重新填写。部署器只会自动删除带有本次部署标签的 Cloudflare Worker。旧实例若没有标签，请到 Cloudflare 控制台核对后手动处理。删除端点后，再到 Runpod 账单核对是否还有费用。

如果 Runpod 创建请求中断且没有返回端点 ID，请先在对应账户中按实例名查找。找到端点后，填写 ID 继续部署或清理。确认未创建端点时，可在私密管理页选择「仅删除凭据」，勾选确认并输入实例名。此操作会关闭任务并删除保存的凭据，不会删除云资源或停止计费。

## 管理已交付的实例

### 升级或调整算力

打开私密管理链接，重新提供 Cloudflare 部署 Token。新版向导创建的 Modal 和 Runpod 实例可留空复用已保存的供应商凭据，也可更换凭据。升级时可调整 GPU 型号、卡数、常驻数、最大 Worker 数和空闲超时。旧版 Modal 专用端点保持原有模式。未保存凭据的旧 Runpod 任务仍需重新填写 Key。

更换 Modal 管理凭据时，新凭据先加密暂存，部署验证通过后才替换原凭据。验证失败时，原凭据仍可用于清理。

算力调整尚未得到供应商确认时，部署器将待应用设置单独保存在 `jobs.pending_compute`，临时凭据过期后仍可核对和修改。供应商确认后，部署器更新已生效的设置并清空待应用记录。此后仅重试网站发布时不会重复调整算力。

### 重置访问密钥

如果丢失访问密钥，生成 32 个随机字节，编码成 长度为 64 个字符的小写十六进制字符串。把这串文本作为新密钥，对文本计算 SHA-256，将十六进制摘要写入 Cloudflare Worker Secrets 的 OWNER_HASH。

旧会话会在下一次 HTTP 身份验证时失效。已经打开的连接需要单独关闭。升级现有 Worker 时，部署器会继承当前的 `OWNER_HASH`。

### 停用网站

先复制需要保留的记录。在私密管理页输入实例名并确认清理。清理会停止 Modal App 或旧版专用端点并撤销自动创建的 Proxy Token，或删除托管的 Runpod 端点。删除聊天 Worker 后，部署器会清除保存的凭据密文。用户自行创建的 Key 仍由用户管理。

清理中断时，部分资源可能已经删除。请核对剩余资源和权限，在私密管理页选择「继续清理」。进入清理流程后，任务不能再恢复部署或升级。

旧实例没有清理入口时，请在供应商控制台停用端点、撤销不再使用的凭据，并在 Cloudflare 删除聊天 Worker 和 Durable Object 存储。关闭网页或清空聊天记录都不会停止云资源计费。

## 查看用量与账单

聊天页的「用量与账单」显示当前实例的服务状态、本月请求和失败次数、输入与输出 Token。月份按 UTC 划分。从升级后开始统计普通聊天，部署验证不计入请求数。没有返回用量的请求仍计入次数，页面会显示有多少次请求提供了 Token 数据。最近一次请求成功不代表账户还有余额。

Runpod 使用现有推理 Key 只读查询账户余额和本月端点账单。余额属于整个账户，多个实例可能共用同一余额。受限 Key 可能没有账单权限，无需为此扩大推理权限。执行费按任务执行时间、目录单价和 GPU 数量估算，不含冷启动和空闲费用。Workers AI 按模型的输入和输出单价估算，未扣除免费额度。缺少价格或数据时显示破折号。实际支出以供应商账单为准。

登录部署网站后，在「我的账号」查看关联实例的用量。部署器验证 Supabase 身份，在 D1 的 usage_links 中保存账号标识摘要和任务编号。打开面板时，部署器用独立的只读密钥读取实例统计，不读取对话，不把供应商账单写入数据库。聊天实例按月保存统计，清空聊天记录会重置该实例的统计，不会删除供应商账单。

Modal 的用量面板通过部署器读取容器状态、环境剩余预算、本月工作区账单和本月应用计量费用。预算和工作区账单可能由多个应用共用。推理费按请求耗时和 GPU 参考价估算，可能包含冷启动和排队时间。缺少读取权限或数据时显示「—」。没有活跃 Worker 可能只是空闲缩容。

账号面板每页最多查询 8 个实例。同一 Modal 管理凭据和环境的应用共用一次工作区汇总和明细查询。部署器按凭据摘要、环境、月份和实例隔离结果，在当前 Worker 进程内最多复用 60 秒。新进程或缓存过期后会重新查询。要启用批量查询，先更新 Modal 部署服务，再更新部署器和聊天实例。

新建端点时，部署器把实际提交的仓库、固定版本和 GGUF 路径及分片哈希保存在 D1 的 `jobs.model_source`。每 6 小时，部署器检查目录中的模型和仍在使用的历史版本，按相同来源共用 `model_checks` 结果。超过 7 小时未更新的结果会标为过期。检查只读取 Hugging Face 文件清单，不能确认 GPU 能否正常启动。手动修改 Runpod 配置后，记录仍代表部署时的配置。

聊天页「用量与账单」中的「检查模型来源」会由聊天 Worker 直接查询 Hugging Face。旧实例没有版本记录时不会猜测版本，升级聊天页面也无法补回原始下载路径。

启用账号用量前，在安装数据库执行 `platform/schema.sql` 创建缺少的关联表和索引，并为部署器配置 `SUPABASE_URL` 和 `SUPABASE_PUBLISHABLE_KEY`，与 Pages 使用同一项目。已有聊天 Worker 需升级才能提供用量接口。未配置账号服务时仍可直接在新版聊天网站查看统计。

## 聊天记录存在哪里

浏览器和 iOS 客户端只向你的聊天 Worker 发送消息。Worker 从 Secret 读取推理凭据，选取最近的完整对话轮次发给模型，以限制上下文长度和显存占用。等模型生成完整回复后，Worker 再把回复传给客户端。

聊天网站用 React 和 assistant-ui 显示消息、接收输入。useAgentChat 连接运行 AIChatAgent 的 Durable Object，完整对话保留在原 SQLite 消息表中。启动和保存消息时，SDK 只加载最近 50 条。网页和新版 iOS 按消息 ID 向前翻页，每页最多 50 条。未指定分页参数时也只返回最近一页。升级 `@cloudflare/ai-chat` 时，运行 `npm run build` 和 `npm run test:worker` 核对 SDK 读取逻辑和历史表兼容性。

iOS 通过 WKWebView 加载实例的 `/?embed=ios`，和浏览器共用 assistant-ui。App 从钥匙串读取聊天密钥，向实例的 `/login` 发起 HTTPS 请求，将返回的 HttpOnly Cookie 写入临时网页存储，再打开聊天页。嵌入标识只控制界面，不能替代身份验证。只连接自己信任的实例。

「重新连接」会重新建立临时网页环境，未发送的草稿、主题偏好和系统提示词不会跨环境保留。服务器上的历史仍可重新加载。已有实例需要升级聊天 Worker 才能使用配套的嵌入布局。

**当前版本没有端到端加密。** Cloudflare 和你选择的推理服务都会处理对话内容。

### 清除数据与日志

浏览器和 iOS 都从侧栏的「聊天设置」清空历史。清除本机数据时，浏览器使用「聊天设置」，iOS 使用右上角「实例操作」。请先保存访问密钥和私密管理链接。

| 操作 | 删除什么 | 保留什么 |
|---|---|---|
| 清空全部聊天记录 | 当前对话的 Durable Object 存储，包括历史消息和流式缓存 | 实例、访问密钥、服务商日志和平台恢复副本 |
| 清除本机数据 | 网页清除当前站点的系统提示词、主题、草稿和登录 Cookie。iOS 删除本机钥匙串中的连接信息 | 服务器上的聊天记录 |

清空聊天记录后，在线网页会收到通知，离线设备需要重新载入。

新版部署器和聊天 Worker 显式关闭了 Workers Observability。已交付的聊天实例需要升级才能应用这一设置。应用只保留分类后的推理错误。

Runpod 普通聊天任务的存活时间（TTL）从提交时算起，为 15 分钟。部署验证任务沿用服务商默认值，便于中断后恢复。TTL 不决定端点日志保留多久，第三方镜像和云平台仍可能记录数据。

## 发布共享部署器

运营者需要一个 Cloudflare 账户，可以与用户部署聊天网站的账户不同。把共享部署器和公开安装页发布到同一个运营者账户。默认情况下，安装页通过 Pages Service Binding 调用部署器。

### 首次发布 Worker

准备 Node.js 24、npm、Python 3.12 和 OpenSSL。在部署器仓库根目录运行以下命令。已有安装数据库时跳过创建步骤，按下一节检查表结构。

```bash
npm ci
python3 -m pip install modal==1.7.0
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

妥善保管 VAULT_KEY。部署器用它加密临时凭据和长期保存的供应商凭据。更新时保留原密钥，轮换前需要用旧密钥解密并迁移所有存量密文。

### 升级已有 D1 数据库

升级时复用原数据库。`platform/schema.sql` 已为新库建好下列字段。若使用旧库，先检查 `jobs` 表，只对缺失的列各执行一次对应脚本。

| 缺少的列 | 迁移脚本 |
|---|---|
| `model` | `platform/add-job-model.sql` |
| `runpod_settings` | `platform/add-runpod-settings.sql` |
| provider | `platform/add-provider.sql` |
| `model_source` | `platform/add-model-source.sql` |
| `modal_state` | `platform/add-modal.sql` |
| `runpod_keys` | `platform/add-runpod-keys.sql` |
| `pending_compute` | `platform/add-pending-compute.sql` |

确认 `jobs` 表包含这些列后，先更新下文的 Modal 部署服务，再发布部署器 Worker 和向导。跳过生成 VAULT_KEY 的命令。两家供应商的算力设置共用原有的 `runpod_settings` 列。

### 启用 Modal 自动部署

运营者在独立的 Modal 环境中部署或更新 CPU 服务，用该环境的 Proxy Token 保护服务。服务依赖 `modal==1.7.0` 的内部接口，升级 SDK 前运行 `python3 -m unittest discover -s tests` 并核对接口。

1. 使用运营者账户登录 Modal，运行 `python3 -m modal deploy modal_bridge.py`。复制输出的 HTTPS Web Function 地址。
2. 在 Modal 创建可访问该环境的 Proxy Token。使用下面两条命令，按提示依次输入服务地址和运营者的 `wk-xxxx.ws-xxxx`。两项均存入部署器 Worker Secrets。

```bash
npx wrangler secret put MODAL_DEPLOY_URL --config platform/wrangler.jsonc
npx wrangler secret put MODAL_DEPLOY_AUTH --config platform/wrangler.jsonc
```

部署器配置完成后，`GET /jobs/models` 返回 `modalModels` 和 `modalOptions`。部署服务每次用请求中的用户凭据独立创建 SDK 客户端。部署器按环境和随机资源名恢复中断的请求，保存 App ID。升级和清理时核对环境、App ID 和标签。旧版服务未声明支持 GPU App 时，新任务会在创建资源前暂停。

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

运营者的 Cloudflare 账户运行 React/Vite 向导、Worker API 和 Workflows。D1 的 `jobs.envelope` 在成功、清理或过期时清除。自动部署的 Modal 实例用 `jobs.modal_state` 保存管理凭据、推理凭据和资源标识。新版网页创建 Runpod 任务时发送 `saveCredentials: true`，将部署和推理 Key 保存在 `jobs.runpod_keys`。旧客户端省略该字段时保持原有的临时存储行为。两类长期记录均使用 AES-GCM 加密并绑定任务 ID，确认清理完成时删除。Runpod 的「仅删除凭据」会同时清除 `envelope` 和 `runpod_keys`，并将任务标记为 `forgotten`。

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

- 在部署器仓库构建后，运行 `npm run test:worker`，用 Miniflare 和模拟推理检查 SQLite 消息分页与返回条数限制。运行 `npm run test:chat` 检查聊天页。
- 在同级 `eaveChat-page` 中依次运行 `npm ci`、`npm test`、`npm run build`、`npm run test:browser`，检查费用计算、语言切换、部署提交和状态轮询。
- 两个仓库都装好依赖后，在部署器仓库运行 `npm run test:e2e`。它会重新构建两个项目，打开可见浏览器并逐步截图。默认使用 Playwright Chromium，使用本机 Chrome 时可在 PowerShell 先设置 `$env:CHROME_CHANNEL="chrome"`。打开 `build/e2e/<本次运行时间>/index.html` 查看五组流程和原图。单组失败后会尝试保存现场，继续运行其他组。该命令仅使用本地测试数据。

两个仓库的 GitHub Actions 都在构建后运行 Playwright。Pages 工作流从 `Shandarin/EaveChat` 默认分支读取共享模块，文件列表见 Pages 仓库的 `.github/workflows/check.yml`。更新共享模块时，先确保工作流能读取对应版本。

### 真实部署验收

在 `eaveChat-worker` 下运行。测试默认从同级 `eaveChat-credentials/.env` 读取 Cloudflare、Runpod 和 Modal 凭据。也可通过 `EAVE_SMOKE_ENV` 指定文件。Python 环境需安装 `modal==1.7.0`，可用 `EAVE_SMOKE_PYTHON` 指定解释器。凭据通过环境或进程标准输入传入，不会写入报告。

```powershell
npm run build
node tests/live-deployment.mjs --preflight
node tests/live-deployment.mjs
```

也可传 `runpod` 或 `modal` 只跑一家。测试用本地 SQLite 运行部署器并调用真实云 API，每次生成独立实例。初始设置为一张 GPU、常驻 0、最大 1、空闲超时 30 秒。两轮实际回复验证上下文后，将最大 Worker 改为 2、空闲超时改为 45 秒，核对云端配置和聊天页更新，再检查第三轮是否记得前文。常驻数量始终为 0。测试会产生真实的推理和冷启动用量。

Runpod Key 需要 Serverless 管理和推理权限。若管理 API 报 `serverless:read`，请补齐端点读取权限后再运行。若当前网络允许直接连接 Modal 官方 API，且本机代理造成 SDK 连接失败，可在测试进程中设 `MODAL_DISABLE_API_PROXY=1` 后重试。

### Playwright 真实云端验收

先在 `eaveChat-page` 运行 `npm run build`，并在 Worker 目录安装 Playwright Chromium 或通过 `CHROME_CHANNEL=chrome` 使用本机 Chrome。再从 `eaveChat-worker` 运行以下命令。浏览器打开本地构建的落地页，表单提交到真实部署器代码，供应商接口及成功部署后的聊天站点使用真实网络。完整流程包含三轮回复、页面升级、最大并发更新和清理。

```powershell
node tests/live-deployment.mjs --browser modal
node tests/live-deployment.mjs --browser runpod
```

可在供应商参数后追加场景名，检查实际返回的错误是否显示为预期的中文提示。

| 场景 | 触发条件 |
| --- | --- |
| `payment` | Modal 测试工作区需要付款方式或可用余额。 |
| `quota` | Modal 测试工作区已达到预算或用量上限。 |
| `model-missing` | 用本次测试进程内配置查询一个不存在的 Hugging Face 模型版本，验证真实 404。推荐运行 `--browser modal model-missing`。 |
| `model-restricted` | 用本次测试进程内配置查询 Hugging Face 受限模型，验证页面提示和创建前拦截。 |
| `model-restricted-edge` | 本机无法连接 Hugging Face 时，通过本轮受独立密钥保护的临时 Cloudflare Worker 查询公开模型元数据。浏览器仍验证真实供应商响应对应的错误提示。 |
| `model-connection` | 当前网络确实无法访问 Hugging Face 时，检查连接提示。 |
| `worker-missing` | 首次部署并完成两轮对话后，删除本轮创建的测试 Worker，检查升级页面，并清理剩余的 GPU 资源。 |
| `worker-precheck` | 以本地已交付任务为起点，实际创建再删除独立的 Cloudflare Worker。同时改变 GPU 型号、卡数、最大 Worker 数和空闲超时，核对原配置、待应用设置、页面错误及 GPU 接口调用数。此场景不创建 GPU 资源。 |
| `credential-replacement` | 用 `--browser modal credential-replacement` 验证真实 Modal 鉴权拒绝。测试使用独立 Cloudflare Worker 和本地管理任务，随后从页面留空复用已保存的 Modal 凭据完成清理。 |
| `worker-cleanup-retry` | 以只有 Cloudflare Worker 剩余的测试任务为起点，实测无效令牌导致的清理失败，以及更换令牌后继续清理。 |
| `cleanup-interrupted` | 首轮清理先停止 GPU 资源，再用测试生成的无效 Cloudflare Token 触发真实鉴权失败。页面提示继续清理，确认 GPU 已停后改用正确 Token 删除剩余 Worker。 |
| `publish-retry` | 算力更新成功后，仅对首次 Cloudflare 发布请求使用无效凭据。验证继续部署沿用已确认算力，保留聊天记录和访问密钥。 |
| `probe-resume` | 只用于 Runpod。在收到真实验证回执后主动断开状态查询。恢复连接后，验证继续查询同一任务编号。 |
| `tab-conflict` | 两个浏览器标签页打开同一测试实例，一个清理，另一个从旧页面升级。验收只启动清理，另一页收到冲突并刷新状态。此场景使用临时 Worker，无需 GPU。 |
| `worker-access` | 在向导中提交测试生成的无效 Cloudflare Token，检查真实鉴权错误。清理用原来的有效 Token。 |
| `runpod-access` | Runpod 测试凭据缺少 Serverless 读取权限。 |

付款与超支场景使用测试账户的实际状态。若账户返回其他结果，验收会报失败。清理代码只操作本轮生成的实例名。

程序会尝试清理本轮资源并检查结果。若测试中断或显示 `cleanup pending`，用原来的凭据文件和输出中的运行 ID 继续清理。恢复所需的 SQLite 状态保存在忽略的 `.wrangler/live-smoke` 目录。Cloudflare Token 用于派生本次运行的任务密钥，清理前请保留该文件和原 Token。

```powershell
node tests/live-deployment.mjs --cleanup RUN_ID
```

自动化测试覆盖正常交付、重复提交、端点创建结果不明、凭据加密隔离、任务过期和失败处理，以及推理请求和响应格式。`npm run test:chat` 还会在本地 Worker 和 Durable Object 上通过真实 WebSocket 验证取消未完成的请求、流中断、刷新、Worker 更新后的翻页。这组聊天测试通过测试端点模拟推理服务。账户权限、缓存挂载、冷启动和实际费用可用上面的真实部署验收单独核对。

官方参考：[Cloudflare Agents](https://developers.cloudflare.com/agents/) · [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) · [Runpod 管理凭据](https://docs.runpod.io/get-started/credentials) · [Runpod 模型缓存](https://docs.runpod.io/serverless/endpoints/model-caching) · [Runpod vLLM](https://docs.runpod.io/serverless/vllm/get-started) · [聊天模型](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct)
