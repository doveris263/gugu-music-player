# 咕咕点歌台 · 专属隧道发号机部署指南（3 分钟完成）

本目录包含一个**零外部依赖、免费运行在 Cloudflare Workers** 上的动态隧道发号机。部署完成后，每个打开咕咕点歌台的用户都会自动领到一个属于自己电脑的 `gugu-xxxxxxxx.253668345.xyz` 地址：

- 流量直连「用户电脑 ↔ Cloudflare 边缘 ↔ 玩家」，**不走你的电脑**；
- 彻底免疫 TryCloudflare `429` 限流、无 Serveo 拦截页、不运行 `ssh.exe`（不触发卡巴斯基误报）；
- **绝不会影响 `gemini-bridge` / `bridge.253668345.xyz`**（仅管理 `gugu-` 前缀的隧道与 DNS）。

---

## 第 1 步：创建最小权限 Cloudflare API Token

打开 Cloudflare 控制台 → 右上角头像 → **My Profile → API Tokens → Create Token → Create Custom Token**：

- **Permissions（只勾这两项）**：
  1. `Account` → `Cloudflare Tunnel` → `Edit`
  2. `Zone` → `DNS` → `Edit`
- **Account Resources**：Include → 选择你的账户（记录下右侧或总览页的 **Account ID**）
- **Zone Resources**：Include → Specific zone → `253668345.xyz`（在域名概览页右侧记录 **Zone ID**）
- 生成后复制 API Token（只显示一次，**切勿提交到 Git**）。

---

## 第 2 步：部署 Worker（二选一）

### 方式 A：网页端直接粘贴（最简单，无需安装 Node/CLI）

1. Cloudflare 控制台左侧 → **Workers & Pages → Create → Create Worker**，命名为 `gugu-tunnel-broker`，点 **Deploy**。
2. 点 **Edit code**，把本目录 `tunnel-broker.js` 的全部内容粘贴进去覆盖保存，点 **Deploy**。
3. 进入 Worker 的 **Settings → Variables and Secrets**：
   - 添加以下 **Secrets**（Encrypt 加密保存）：
     - `CF_ACCOUNT_ID`：你的 Cloudflare Account ID
     - `CF_ZONE_ID`：`253668345.xyz` 的 Zone ID
     - `CF_API_TOKEN`：第 1 步创建的 API Token
     - `RELEASE_SECRET`：随便输一串 32 位以上随机字符（用于签名释放密钥）
   - 添加以下 **Variables**：
     - `BASE_DOMAIN` = `253668345.xyz`
     - `TUNNEL_PREFIX` = `gugu-`
     - `MAX_TUNNELS` = `850`
     - `MAX_PER_IP_PER_HOUR` = `6`
     - `CLEANUP_MAX_AGE_HOURS` = `2`
4. 进入 **Settings → Domains & Routes → Add → Custom Domain**：输入 `tunnel-api.253668345.xyz` 并保存。
5. 进入 **Settings → Trigger Events → Cron Triggers → Add Cron Trigger**：输入 `0 * * * *`（每小时自动回收离线隧道）。

### 方式 B：用 Wrangler CLI 部署

```bash
cd worker
npx wrangler login
npx wrangler secret put CF_ACCOUNT_ID
npx wrangler secret put CF_ZONE_ID
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put RELEASE_SECRET
npx wrangler deploy
```

---

## 第 3 步：验证发号机是否生效

打开浏览器访问：

```
https://tunnel-api.253668345.xyz/health
```

看到 `{"ok":true,"service":"gugu-tunnel-broker",...}` 即表示上线成功！之后所有新版咕咕点歌台用户双击启动都会**自动优先走专属通道**。

> 如需临时跳过发号机，启动时可加 `--no-broker` 或环境变量 `GUGU_BROKER_URL=none`。
