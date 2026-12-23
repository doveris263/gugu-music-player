# 咕咕点歌台（GuGu Music Player）全面代码体检与公网隧道 429 维修报告

- **项目路径**：`D:\咕咕点歌台`（`project-aae11022`）
- **基线版本**：`package.json` `1.2.2`（基线提交 `12b4d1e`，分支 `main`）
- **运行环境**：Node `v24.18.1` (`win32 x64`)、`cloudflared 2026.10.7`、Windows 内置 OpenSSH
- **报告日期**：2026-12-23

---

## 一、真实用户报错现场回顾

- **用户反馈**：
  > 「话说遇到这种情况怎么处理，我上周四遇到这个以后没再打开了，今天打开还是这样，换热点、等十几分钟重开也没变化？」
- **终端关键输出**：
  - `Node v24.18.1 · win32 x64`
  - `第 1 次没连上，正在重试...`
  - `公网隧道没连上 -- 这个插件现在只有你自己能打开，玩家那边是空的`
  - `原因: Cloudflare 拒绝了这次建隧道（同一个网络短时间内建得太多）`
  - `quick tunnel provisioning failed with status 429`
  - `当前版本 v1.2.1 / 已是最新版本`

---

## 二、根因深度分析

### 2.1 为什么“隔了一周 + 换手机热点 + 等十几分钟重开”仍持续报 `429`？

1. **主因：本机代理 / VPN / TUN 虚拟网卡导致换热点后出口 IP 根本没变**
   - 许多 Windows 用户常驻代理软件（如 Clash / v2rayN / Sing-box 的系统代理或 **TUN 模式**）或游戏加速器。
   - 即使把电脑从宽带切换到手机热点，只要代理/TUN 模式仍开着，`cloudflared` 向 `api.trycloudflare.com` 发起的建隧道请求依然走**同一个共享代理节点出口 IP**。
   - 公共机场/共享节点本身就被大量用户高频使用，长期处于 Cloudflare TryCloudflare 限流黑名单（429 / `TUN-11063`），因此不管隔一周还是等十几分钟，都会秒返 429。
   - 旧版 `scripts/setup.mjs` 直接继承了 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 环境变量，既未检测也未尝试绕过，也没有提醒用户检查 VPN / TUN。
2. **次因：运营商 CGNAT 共享出口 IP + Cloudflare 收紧 TryCloudflare 免费限流**
   - 国内 4G/5G 手机热点与家庭宽带普遍位于运营商级 NAT（CGNAT）之后，大量用户共用同一组公网 IPv4 出口，容易被 TryCloudflare 临时隧道接口按出口 IP 触发 `429`。
3. **代码与产品层缺陷（放大了故障面）**
   - **单点强依赖 TryCloudflare**：此前无任何备用公网通道，Cloudflare 一报 429 就直接宣告失败。
   - **无效短间隔重试**：旧版 `scripts/setup.mjs` 遇到 429 仅等 2 秒即再次请求 TryCloudflare，既无助于解除限流，还会进一步延长限流窗口。
   - **误导性排错文案**：旧提示直接建议「急着用就换手机热点，马上就能建起来」，未指出 VPN/代理/TUN 陷阱，导致用户换了热点依然踩坑。
   - **本机探活细节**：旧版 `waitHealth()` 使用 `http://localhost:${PORT}`，在部分 Windows IPv6 优先环境下可能与监听 `0.0.0.0` 出现解析延迟或错配。

### 2.2 为什么终端显示 `v1.2.1` 却提示「已是最新版本」（而本地仓库已是 `1.2.2`）？

- 核查 `server/update.js`：自动更新通过请求 `https://api.github.com/repos/doveris263/gugu-music-player/releases/latest` 获取最新版本。
- 实测实时请求 GitHub API：
  - `/releases/latest` 返回 `200`，`tag_name` 为 **`v1.2.1`**；
  - `/releases` 列表中最新一项也是 `v1.2.1`；
  - 本机 `git tag -l` 虽然存在 `v1.2.2`，但 **GitHub 上尚未基于 `v1.2.2` 创建并发布正式 Release（及对应 `.zip` 压缩包附件）**。
- 因此客户端 `v1.2.1` 拿到的最新版本仍是 `v1.2.1`，必然显示「已是最新版本」。

---

## 三、工程修复方案与全模块代码体检结果

### 3.1 公网隧道多通道降级与代理处理（核心任务一）

1. **新增独立隧道管理模块 `scripts/tunnel.mjs`（零第三方依赖）**
   - **代理检测与绕过**：`detectProxyEnv()` 同时检测进程环境变量（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 及小写变体）与 Windows 注册表系统代理（`HKCU\...\Internet Settings` 的 `ProxyEnable`/`ProxyServer`）；`envWithoutProxy()` 生成剥离代理并设置 `NO_PROXY=*` 的子进程环境。
   - **错误精准分类**：`classifyTunnelError()` 区分 `rate_limited`（429 / `TUN-11063` / `provisioning failed`）、`network`（超时/UDP 阻塞/TLS 握手失败）、`auth`、`missing`。
   - **智能重试与自动降级链路（`establishTunnel()`）**：
     1. 优先尝试 **Cloudflare Quick Tunnel**；
     2. 若遇 **429 限流**：不盲目短间隔死磕；若检测到代理环境变量，先清除代理直连重试 1 次 Cloudflare；若仍失败，**立即自动降级**到免费免账号、且**无浏览器拦截页**的备用 OpenSSH 隧道 **`localhost.run`**（`*.lhr.life`）→ 若失败再继续降级到 **`serveo.net`**（`*.serveo.net` / `*.serveousercontent.com`）；
     3. 若遇 **网络/UDP 超时**（非 429）：退避 3 秒后追加 `--protocol http2`（走 TCP 443）重试 Cloudflare，绕过校园网/运营商 UDP 7844 封锁，仍失败再降级备用通道；
     4. **严格公网探活（`probePublic()`）**：请求 `<公网地址>/api/health` 时强制校验 HTTP 200 **且**返回合法 JSON `data.ok === true`，彻底防止把第三方拦截页/错误页误判为可用地址；
     5. **可选固定通道**：支持 `--tunnel auto|cloudflare|localhost.run|serveo`、`--public-url <URL>`、`--tunnel-token <TOKEN>`（及对应环境变量 `GUGU_TUNNEL_PROVIDER`、`GUGU_PUBLIC_URL`、`GUGU_TUNNEL_TOKEN`）。
2. **重构 `scripts/setup.mjs`**
   - 接入 `establishTunnel()` 与 `buildTunnelFailureAdvice()`，备用通道接管时明确展示通道名称；全部失败时结合代理检测结果给出准确可操作的中文建议（重点提醒关闭 VPN / 代理 / TUN 模式），并向 `错误日志.md` 记录完整尝试链路与脱敏后的代理状态。
   - `waitHealth()` 改为 `http://127.0.0.1:${PORT}/api/health`，规避 Windows IPv6 `::1` 解析问题。
   - 子进程生命周期改用 `Set` + `trackChild()` + `killAllChildren()` + `process.on("exit")`，确保异常退出或切换通道时彻底清理 `cloudflared` / `ssh` 残留子进程。
   - `ensureCloudflared()` 下载请求增加 `AbortSignal.timeout(90000)` 防止网络挂死。
3. **日志与脱敏增强（`server/log.js`）**
   - 扩展 `sanitizeText()` 脱敏规则，覆盖 `*.lhr.life`、`*.serveo.net`、`*.serveousercontent.com` 备用隧道域名及 `--tunnel-token` / `tunnelToken` 凭证。
   - 在 `guessHint()` 中新增 Cloudflare 429 限流专项诊断提示，并在核心文件清单中补充 `scripts/tunnel.mjs`。

### 3.2 全面代码审计与 Bug 修复（核心任务二）

| 模块文件 | 发现问题 | 修复内容 |
| --- | --- | --- |
| `server/index.js` | `pipeUpstream()` 监听 `req.on("close")` 销毁上游流——在 Node 18+/24 下 GET 请求的 `req` `close` 事件会在响应发完前提前触发，存在音频流截断隐患 | 改为监听 `res.on("close", () => { if (!res.writableEnded) stream.destroy(); })` |
| `server/index.js` | `serveStatic()` 与 `serveFileRange()` 直接 `fs.createReadStream(...).pipe(res)`，缺少流错误监听与客户端断连销毁，Windows 下易引发文件句柄泄漏与 `EBUSY` 锁文件 | 新增 `pipeFileStream(res, rs)` 统一处理 `rs.on("error")` 与 `res.on("close")` 提前销毁 |
| `server/index.js` | `proxyRemote()` 的上游 `fetch()` 无超时且客户端断开时不取消请求，慢源/死源可能长期挂起连接 | 增加 `AbortController`（20s 响应头超时，收到头后清除）+ 客户端提前断开时 `ac.abort()` |
| `server/index.js` | `readJson()` 超过大小限制 reject 后未标记完成，后续 `data`/`end` 仍继续处理 | 增加 `done` 守卫、清空缓存块并调用 `req.resume()` 干净排空 |
| `server/index.js` | 路由参数 `decodeURIComponent(m[i + 1])` 未包裹 `try/catch`，畸形编码（如 `/api/rooms/%E0%A4%A/now`）触发 500 未捕获异常 | 包裹 `try/catch`，非法编码返回 HTTP `400` |
| `server/rooms.js` | Windows 下杀软/索引器瞬时占用目标 JSON 时原子 `renameSync` 可能抛 `EBUSY`/`EPERM` | `save()` 增加 `EBUSY`/`EPERM` 回退写入并清理 `.tmp` |
| `server/rooms.js` | `playlist clear` 清空歌单时仅清空内存数组，未删除磁盘上已上传的本地音频文件，导致 `data/tracks/` 长期残留孤儿文件 | `clear` 时同步 `fs.unlinkSync` 清理对应 `kind === "upload"` 本地音频文件 |
| `server/update.js` | 检查更新与下载压缩包均无超时；`zipPath` 拼接 `v${latest}` 在 `latest` 已含 `v` 前缀时会拼出 `vv1.2.2.zip`；直接写目标文件中断易留损坏包 | 增加 `AbortSignal.timeout(15000 / 120000)`、规范化版本号前缀、采用 `.tmp` 原子落盘并失败自动清理 |
| `public/engine.js` | 重复注册了两个 `this.audio.addEventListener("playing", ...)`；切歌分支未重置 `this.buffering` 与 `this.stallReported` | 合并为单个 `playing` 监听；切歌时重置 `buffering` / `stallReported` |
| `public/app.js` | 临时调试开关 `PROBE_LIFECYCLE = true` 遗留在线上代码中，每次打开面板都会在 2 分钟内向服务端发送 12 次 `panel-tick` 上报；`importPlaylistCsv` 在 401/403 时无重试次数限制；`APP_BUILD` 停留在旧日期 | `PROBE_LIFECYCLE` 改为 URL 带 `?probe=1` 才启用；`importPlaylistCsv` 增加 `retried` 守卫最多重试 1 次；更新 `APP_BUILD = "2026-12-23"` |
| `排错助手.md`、`README.md` | 缺少 429 / 代理 TUN 模式排查说明、备用隧道说明与 GitHub Release 更新机制说明；版本号基线停留在旧版 | 同步更新两份文档的版本基线、429 排错指引与多隧道/固定域名用法 |

---

## 四、改动文件清单

- **新增**：
  - `scripts/tunnel.mjs`
  - `docs/audit_and_fix_report_20261223.md`
- **修改**：
  - `scripts/setup.mjs`
  - `server/index.js`
  - `server/rooms.js`
  - `server/log.js`
  - `server/update.js`
  - `public/engine.js`
  - `public/app.js`
  - `tools/selftest.mjs`
  - `排错助手.md`
  - `README.md`

---

## 五、测试与自检结果

1. **语法检查（`runtime/node.exe --check`）**：全部 9 个新增/改动 JS/MJS 文件通过（exit code `0`）。
2. **发布安全自检（`node tools/check-release.mjs`）**：**0 项严重问题**（仅提示本机 6 个常规忽略目录 `data/`、`.bin/` 等，`.gitignore` 已覆盖）。
3. **服务端端到端自检（`node tools/selftest.mjs`）**：**60 通过 / 0 失败**（在原有 51 项基础上新增第 `[10]` 组 9 项自动化用例，覆盖 429 分类、代理检测与剥离、Cloudflare 429 绕过代理并降级 `localhost.run` → `serveo`、`probePublic` 拦截页过滤、`--public-url`、畸形 URI 400、清空歌单文件清理、新脱敏规则）。
4. **Edge 无头浏览器 UI 端到端测试（`node tools/uitest.mjs`，`Edg/159.0.4402.72`）**：**66 通过 / 0 失败**（覆盖 GM/玩家视图、播放/暂停/停止/拖动进度条/单曲循环、本地上传与 B 站音轨真实播放、窄屏、握手时序、长轮询与轮询兜底、分类目录等全部场景）。

---

## 六、后续发布建议

1. **解决 v1.2.1 用户收不到更新的问题**：本次改动验收后，建议打新版本 tag（例如 `v1.2.3`）并在 GitHub 仓库的 **Releases** 页面正式创建 Release 并上传对应的打包 `.zip` 附件，旧版 `v1.2.1` 用户下次启动即可自动检测到更新。
2. 按项目纪律，本次维修未自动执行 `git commit`、`git push` 或发布操作，全部改动保留在本地工作区供你审阅后提交。
