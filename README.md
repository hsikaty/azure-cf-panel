# ☁️ Azure Serverless Panel (Cloudflare Edition)

基于 Cloudflare Workers + KV + D1 构建的极速、无服务器 Azure 虚拟机管理面板。
**Powered by 小龙女她爸**

## ✨ 核心特性
* **0 服务器成本**：完全依托 Cloudflare 边缘节点运行，免维护。
* **高并发支持**：基于 D1 数据库和队列机制，防超时，防阻塞。
* **全功能面板**：支持多账户切换、开机、关机、重启、删除，以及**一键换 IP** 和 **一键创建连环资源**。

## 🚀 一键部署

点击下方按钮，即可直接将本项目部署到你自己的 Cloudflare 账号中：

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sijuly/azure-cf-panel)

> **⚠️ 部署后必须执行的数据库初始化：**
> 由于本项目使用了 D1 数据库，在一键部署完成后，你需要：
> 1. 在本地克隆代码。
> 2. 运行 `npx wrangler d1 create azure-tasks` 创建数据库并填入 `wrangler.toml`。
> 3. 运行 `npx wrangler d1 execute azure-tasks --remote --file=./schema.sql` 初始化数据表。
> 4. 运行 `npm run deploy` 更新部署。

## 💻 本地开发指南
1. `npm install`
2. 创建 `.dev.vars` 文件并填入测试密钥。
3. `npm run dev` 启动本地测试。