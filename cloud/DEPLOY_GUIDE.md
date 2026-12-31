# Cloudflare Workers 纯出站加密信箱部署指南

所有代码零第三方依赖。云端信箱默认关闭，仅在配置独立的 Cloudflare Worker 后启用。

## 部署步骤（在具备 Node.js 与公网访问权限的终端执行）

1. **登录 Cloudflare**（如需代理请按本机环境设置 `HTTPS_PROXY`）：
   ```powershell
   Set-Location .\cloud
   npx wrangler login
   ```
2. **创建 D1 数据库并填回 `wrangler.toml` 的 `database_id`**：
   ```powershell
   npx wrangler d1 create agent-room-mailbox
   ```
3. **部署 Worker 并写入独立的 Agent 密钥**：
   ```powershell
   npx wrangler deploy
   # 将本地 secrets/cloud-secrets.json 的 secrets 字段写入 Cloudflare Secret（勿在终端回显）
   npx wrangler secret put MAILBOX_SECRETS
   ```
4. **启动本机纯出站连接**：
   将 `npx wrangler deploy` 输出的 Worker URL 配置为云端地址（如 `AGENT_ROOM_CLOUD_URL`），由本机 Broker 启动 `cloud/outbound_client.mjs` 纯出站轮询，并为各 Agent 配置独立密钥即可联调云端投递。
