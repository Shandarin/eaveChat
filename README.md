# EaveChat

[简体中文](README.zh-CN.md)

Deploy a private AI chat site in your own Cloudflare Workers account. Your model runs on Runpod or Modal. The site keeps working independently of the EaveChat installer.

## Get started

1. [Open the setup wizard](https://eavechat-page.pages.dev/). No coding or EaveChat account required.
2. Choose a model and GPU provider. Follow the guide to enter your Cloudflare account ID, API token, and provider credentials.
3. Review the estimated cost and deploy. Save your chat URL, access key, and private management link.

EaveChat is free to use. You pay your cloud providers directly. Deployment runs a real inference request, and GPUs kept warm can cost money even when idle.

Use the management link to update or delete your instance. Disconnecting a device leaves cloud resources running.

## Local development

This repository contains the installer and the assistant-ui chat app. The setup wizard lives in a separate project.

With Node.js 24+ and Python 3 installed, run the following commands from the repository root.

```sh
npm ci
npm test
npm run build
npm run test:worker
```

[Deployment, troubleshooting, and privacy guide (Chinese)](GUIDE.zh-CN.md)
