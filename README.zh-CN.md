# EaveChat

[English](README.md)

在自己的 Cloudflare Workers 账户里部署私人 AI 聊天网站，模型运行在 Runpod 或 Modal 上。部署完成后，网站可以独立运行。

## 开始部署

1. [打开部署向导](https://eavechat-page.pages.dev/)，无需编程或注册 EaveChat 账号。
2. 选择模型和 GPU 服务商，按向导填写 Cloudflare 账户 ID、API 令牌和服务商凭据。
3. 核对预估费用，确认部署。保存聊天网址、访问密钥和私密管理链接。

EaveChat 免费，云服务费由你直接支付给服务商。部署时会发起一次真实推理请求，常驻 GPU 即使空闲也可能计费。

用管理链接更新或删除实例。仅断开设备连接，云资源仍会继续运行。

## 本地开发

本仓库包含部署器和基于 assistant-ui 的聊天应用。部署向导由独立项目维护。

安装 Node.js 24 或更高版本和 Python 3 后，在仓库根目录运行以下命令。

```sh
npm ci
npm test
npm run build
npm run test:worker
```

[部署、故障排查与隐私指南](GUIDE.zh-CN.md)
