// 一键启动脚本：检查环境 → 起服务 →（可选）拉一条公网隧道（主通道 + 自动降级备用通道）→ 打印可粘贴的安装链接。
//
// 用法：
//   node scripts/setup.mjs                                  正常启动（Cloudflare 优先，429/失败时自动降级备用通道）
//   node scripts/setup.mjs --no-tunnel                      只在本机/局域网跑
//   node scripts/setup.mjs --tunnel localhost.run           指定公网隧道（auto | cloudflare | localhost.run | serveo）
//   node scripts/setup.mjs --public-url https://你的域名    使用自备固定公网地址（跳过免费临时隧道）
//   node scripts/setup.mjs --tunnel-token <token> --public-url https://你的域名  使用 Cloudflare 固定隧道
//   node scripts/setup.mjs --port 9000
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initLog, recordError, getErrorLogPath } from "../server/log.js";
import { establishTunnel, buildTunnelFailureAdvice, releaseBrokerLease, DEFAULT_BROKER_URL } from "./tunnel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_DIR = path.join(ROOT, ".bin");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PREFERRED_PORT = Number(arg("port", process.env.PORT || 8787));
let PORT = PREFERRED_PORT;
const TUNNEL_PROVIDER = String(arg("tunnel", process.env.GUGU_TUNNEL_PROVIDER || "auto")).trim().toLowerCase();
const PUBLIC_URL_OVERRIDE = String(arg("public-url", process.env.GUGU_PUBLIC_URL || "")).trim();
const TUNNEL_TOKEN = String(arg("tunnel-token", process.env.GUGU_TUNNEL_TOKEN || "")).trim();
const BROKER_URL = argv.includes("--no-broker")
  ? "none"
  : String(arg("broker-url", process.env.GUGU_BROKER_URL || DEFAULT_BROKER_URL)).trim();
const WANT_TUNNEL = !argv.includes("--no-tunnel") && TUNNEL_PROVIDER !== "none";
const DATA_DIR = path.resolve(arg("data", process.env.DATA_DIR || path.join(ROOT, "data")));
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version || "1.2.6";
  } catch {
    return "1.2.6";
  }
})();
initLog(DATA_DIR, { rootDir: ROOT, version: APP_VERSION, meta: { port: PREFERRED_PORT, host: "0.0.0.0", argv } });

const c = {
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  red: "\x1b[31m",
  reset: "\x1b[0m",
};
const say = (...a) => console.log(...a);

function box(lines) {
  const width = Math.max(...lines.map((l) => displayWidth(l))) + 2;
  say("");
  say(c.green + "  ┌" + "─".repeat(width) + "┐" + c.reset);
  for (const l of lines) {
    const pad = " ".repeat(Math.max(0, width - displayWidth(l)));
    say(c.green + "  │ " + c.reset + l + pad + c.green + " │" + c.reset);
  }
  say(c.green + "  └" + "─".repeat(width) + "┘" + c.reset);
  say("");
}
// 把地址直接放进剪贴板：省掉「选中 → 复制」这一步，也就不带空格了
function copyToClipboard(text) {
  try {
    const p = os.platform();
    const cmd = p === "win32" ? "clip" : p === "darwin" ? "pbcopy" : "xclip";
    const args = p === "linux" ? ["-selection", "clipboard"] : [];
    const cp = spawnSync(cmd, args, { input: text, timeout: 3000 });
    return cp.status === 0;
  } catch {
    return false;
  }
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
// 终端里汉字/全角符号占两格，按显示宽度算才不会把边框撑歪
function displayWidth(s) {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const code = ch.codePointAt(0);
    w += code >= 0x1100 && (
      code <= 0x115f ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f)
    ) ? 2 : 1;
  }
  return w;
}

// ---------- 0. 应用上次下载的更新 ----------
// 必须在起服务之前替换 public/server/scripts，新代码才会被加载。
try {
  const { applyPendingUpdate } = await import("../server/update.js");
  const applied = applyPendingUpdate();
  if (applied.applied) say(c.green + `  已更新到 v${applied.version}` + c.reset);
} catch {}

// ---------- 1. 环境检查 ----------
const major = Number(process.versions.node.split(".")[0]);
if (major < 18) {
  say(c.red + `\n  Node.js 版本太低（当前 ${process.version}），需要 18 或更高。` + c.reset);
  say(`  请到 https://nodejs.org 装一个 LTS 版本再来。\n`);
  process.exit(1);
}
say(c.dim + `  Node ${process.version} · ${os.platform()} ${os.arch()}` + c.reset);

for (const needed of ["server/index.js", "public/manifest.json"]) {
  if (!fs.existsSync(path.join(ROOT, needed))) {
    const msg = `缺少文件：${needed}`;
    recordError({ category: "启动环境", source: "scripts/setup.mjs", message: msg, context: { needed } });
    say(c.red + `\n  ${msg}\n  请在完整的项目目录里运行这个脚本。\n` + c.reset);
    say(c.dim + `  已生成详尽错误日志：${getErrorLogPath()}（可直接发给豆包等 AI 排查修复）\n` + c.reset);
    process.exit(1);
  }
}

// ---------- 2. 起服务 ----------
// 清理逻辑必须先声明：子进程可能在下面任何 await 之前就退出（例如端口被占用），
// 那时如果 shutdown 还没定义、closing 还在 TDZ，就会抛 ReferenceError 盖住真正的错误。
const children = new Set();
let closing = false;
let activeLease = null;
function trackChild(ch) {
  if (!ch) return ch;
  children.add(ch);
  ch.once("exit", () => children.delete(ch));
  return ch;
}
function killAllChildren() {
  for (const ch of children) {
    try {
      ch.kill();
    } catch {}
  }
  children.clear();
}
const BROKER_LEASE_FILE = path.join(BIN_DIR, "broker-lease.json");
function loadSavedBrokerLease() {
  try {
    const data = JSON.parse(fs.readFileSync(BROKER_LEASE_FILE, "utf8"));
    if (data && data.brokerUrl && data.tunnelId && data.hostname && data.releaseKey) return data;
  } catch {}
  return null;
}
function saveBrokerLease(lease, url) {
  try {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    fs.writeFileSync(
      BROKER_LEASE_FILE,
      JSON.stringify({ ...lease, url, updatedAt: Date.now() }, null, 2) + "\n",
      "utf8"
    );
  } catch {}
}

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  killAllChildren();
  // 专属固定地址租约保留在账号中以便下次启动复用（由服务端 30 天超期与 LRU 策略管理），
  // 仅停止本机子进程，不再在正常关窗时删除隧道。
  activeLease = null;
  setTimeout(() => process.exit(code), 300).unref?.();
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("exit", () => killAllChildren());
process.on("uncaughtException", (err) => {
  const p = recordError({ category: "启动脚本异常", source: "scripts/setup.mjs", message: err?.message || String(err), error: err });
  say(c.red + `\n  出错了：${err && err.message ? err.message : err}\n` + c.reset);
  if (p) say(c.dim + `  已生成详尽错误日志：${p}（可直接发给豆包等 AI 排查修复）\n` + c.reset);
  shutdown(1);
});

// 端口三态探测：
//   ours —— 同一端口上已经有「我们这个插件」在跑（最常见：上次的窗口没关）
//   busy —— 被别的程序占用
//   free —— 可用
async function probePort(port, timeoutMs = 1200) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/manifest.json`, { signal: ctl.signal });
    if (!res.ok) return "busy";
    const m = await res.json().catch(() => null);
    return m && typeof m.name === "string" && m.name.includes("咕咕点歌台") ? "ours" : "busy";
  } catch {
    return "free";
  } finally {
    clearTimeout(timer);
  }
}

async function pickPort(start) {
  for (let p = start; p < start + 20; p += 1) {
    const state = await probePort(p);
    if (state === "free") return { port: p, state };
    if (state === "ours") return { port: p, state };
  }
  return { port: start, state: "busy" };
}

// 上次成功启动时记录的地址（用来告诉用户"已经在跑的是哪个地址"）
function lastKnownUrl() {
  try {
    const v = fs.readFileSync(path.join(BIN_DIR, "last-url.txt"), "utf8").trim();
    return /^https?:\/\//.test(v) ? v : "";
  } catch {
    return "";
  }
}

{
  const state = await probePort(PREFERRED_PORT);
  if (state === "ours") {
    const known = lastKnownUrl();
    say("");
    say(`  ${c.yellow}已经有一个咕咕点歌台在运行了${c.reset}（端口 ${PREFERRED_PORT}）。`);
    say(`  ${c.bold}直接切回那个窗口就能看到安装地址${c.reset}，不用再开第二个。`);
    if (known) {
      say("");
      say(`  上次的地址：${c.cyan}${known}${c.reset}`);
      say(`  ${c.dim}（如果那个窗口重启过，地址会变，以窗口里显示的为准）${c.reset}`);
    }
    say("");
    process.exit(0);
  }
  if (state === "busy") {
    const picked = await pickPort(PREFERRED_PORT + 1);
    if (picked.state === "free") {
      say(`  ${c.dim}端口 ${PREFERRED_PORT} 被别的程序占用，改用 ${picked.port}${c.reset}`);
      PORT = picked.port;
    } else if (picked.state === "ours") {
      say("");
      say(`  ${c.yellow}咕咕点歌台正在 ${picked.port} 端口上运行${c.reset}，直接切回那个窗口即可。`);
      say("");
      process.exit(0);
    } else {
      say("");
      const p = recordError({
        category: "端口占用",
        source: "scripts/setup.mjs",
        message: `端口被占用，且 ${PREFERRED_PORT} 起的 20 个端口都不可用`,
        context: { preferredPort: PREFERRED_PORT },
      });
      say(`  ${c.red}端口被占用，且 ${PREFERRED_PORT} 起的 20 个端口都不可用。${c.reset}`);
      say(`  ${c.dim}关掉别的程序后重试，或手动指定：点这个启动程序.bat --port 9000${c.reset}`);
      if (p) say(`  ${c.dim}已生成详尽错误日志：${p}（可直接发给豆包等 AI 排查修复）${c.reset}`);
      say("");
      process.exit(1);
    }
  }
}

const serverArgs = [path.join(ROOT, "server/index.js"), "--port", String(PORT)];
if (process.env.DATA_DIR || argv.includes("--data")) serverArgs.push("--data", DATA_DIR);
const server = trackChild(
  spawn(process.execPath, serverArgs, {
    cwd: ROOT,
    stdio: ["ignore", "inherit", "inherit"],
  })
);
let serverUp = false;
server.on("exit", (code) => {
  if (!serverUp) {
    // 退出码 2 = 服务端已经解释过端口冲突，这里只补一句怎么办，避免同样的字重复两遍
    if (code === 2) {
      say(c.dim + `  也可以先关掉占用 ${PORT} 的那个窗口（比如之前开着的本插件终端）。\n` + c.reset);
    } else {
      const p = recordError({
        category: "启动失败",
        source: "scripts/setup.mjs",
        message: `服务端提前退出（退出码 ${code}）`,
        code: String(code),
        context: { port: PORT },
      });
      say(c.red + `\n  服务启动失败（退出码 ${code}）。\n` + c.reset);
      say(c.dim + `  换个端口再试：点这个启动程序.bat --port 9000` + c.reset);
      if (p) say(c.dim + `  已生成详尽错误日志：${p}（可直接发给豆包等 AI 排查修复）\n` + c.reset);
    }
    shutdown(1);
    return;
  }
  say(c.dim + "\n  服务已退出，正在关闭…\n" + c.reset);
  shutdown(0);
});

// 判断"是不是我这次起的服务在响应"。
// 端口冲突时子进程会在 100ms 内退出，而旧实例可能仍然在同一个端口上正常响应，
// 所以先等一个稳定期，再要求连续两次健康检查都通过、且子进程还活着。
async function waitHealth(timeoutMs = 15000) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(700);
  if (server.exitCode !== null) return false;
  const started = Date.now();
  let streak = 0;
  while (Date.now() - started < timeoutMs) {
    if (server.exitCode !== null) return false;
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      streak = r.ok ? streak + 1 : 0;
      if (streak >= 2) return true;
    } catch {
      streak = 0;
    }
    await sleep(350);
  }
  return false;
}

if (!(await waitHealth())) {
  if (server.exitCode === null) {
    const p = recordError({
      category: "启动超时",
      source: "scripts/setup.mjs",
      message: `服务在 15 秒内未响应 /api/health（端口 ${PORT}）`,
      context: { port: PORT },
    });
    if (p) say(c.dim + `  已生成详尽错误日志：${p}（可直接发给豆包等 AI 排查修复）` + c.reset);
  }
  say(c.red + "\n  服务没有响应，请检查上面的报错。\n" + c.reset);
  shutdown(1);
}
serverUp = true;

// ---------- 3. 可选：公网隧道 ----------
let publicUrl = "";

const cfName = os.platform() === "win32" ? "cloudflared.exe" : "cloudflared";
// 随包自带的优先（放在 runtime/ 里，和 node.exe 一起）；其次是以前下载过的 .bin/
const cfBundled = path.join(ROOT, "runtime", cfName);
const cfDownloaded = path.join(BIN_DIR, cfName);
const cfPath = fs.existsSync(cfBundled) ? cfBundled : cfDownloaded;

function cfAsset() {
  const p = os.platform();
  if (p === "win32") return { url: "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe", file: cfName, tgz: false };
  if (p === "darwin") return { url: "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz", file: "cloudflared.tar.gz", tgz: true };
  return { url: "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", file: cfName, tgz: false };
}

async function ensureCloudflared() {
  if (fs.existsSync(cfPath) && fs.statSync(cfPath).size > 1024 * 1024) return true;
  const asset = cfAsset();
  say(c.dim + `  首次运行：下载 cloudflared（约 50MB，只需一次）…` + c.reset);
  try {
    const res = await fetch(asset.url, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(BIN_DIR, { recursive: true });
    const tmp = path.join(BIN_DIR, asset.file);
    fs.writeFileSync(tmp, buf);
    if (asset.tgz) {
      const { execFileSync } = await import("node:child_process");
      execFileSync("tar", ["-xzf", tmp, "-C", BIN_DIR]);
      fs.unlinkSync(tmp);
      fs.chmodSync(cfPath, 0o755);
    } else {
      fs.renameSync(tmp, cfPath);
      if (os.platform() !== "win32") fs.chmodSync(cfPath, 0o755);
    }
    return true;
  } catch (err) {
    const p = recordError({
      category: "公网隧道",
      source: "scripts/setup.mjs",
      message: `cloudflared 自动下载失败：${err.message}`,
      error: err,
      context: { target: cfDownloaded },
    });
    say(c.yellow + `  cloudflared 自动下载失败（${err.message}），将尝试备用公网通道…` + c.reset);
    say(c.dim + `  如需手动安装 cloudflared，可下载后放到：${cfDownloaded}` + c.reset);
    if (p) say(c.dim + `  错误详情已写入：${p}（可直接发给豆包等 AI 排查）` + c.reset);
    return false;
  }
}

let tunnelReady = false;
let tunnelErr = "";
let tunnelResult = null;
let savedLeaseAtStart = null;
if (WANT_TUNNEL) {
  const needCf = !PUBLIC_URL_OVERRIDE && (TUNNEL_TOKEN || TUNNEL_PROVIDER === "auto" || TUNNEL_PROVIDER === "broker" || TUNNEL_PROVIDER === "cloudflare" || TUNNEL_PROVIDER === "cf");
  const cfAvailable = needCf ? await ensureCloudflared() : fs.existsSync(cfPath);
  const perTry = Number(process.env.GUGU_TUNNEL_TIMEOUT || 35000);
  savedLeaseAtStart = loadSavedBrokerLease();
  tunnelResult = await establishTunnel({
    port: PORT,
    rootDir: ROOT,
    cfPath,
    cfAvailable,
    provider: TUNNEL_PROVIDER,
    publicUrl: PUBLIC_URL_OVERRIDE,
    tunnelToken: TUNNEL_TOKEN,
    brokerUrl: BROKER_URL,
    savedLease: savedLeaseAtStart,
    timeoutMs: perTry,
    onStatus: (msg) => say(c.dim + `  ${msg}` + c.reset),
  });
  if (tunnelResult.child) trackChild(tunnelResult.child);
  if (tunnelResult.lease) {
    activeLease = tunnelResult.lease;
    saveBrokerLease(tunnelResult.lease, tunnelResult.url);
  }
  publicUrl = tunnelResult.url;
  tunnelErr = tunnelResult.err;
  tunnelReady = Boolean(tunnelResult.url) && !tunnelResult.notReady;
}

// ---------- 4. 结果 ----------
const localBase = `http://localhost:${PORT}`;
const localUrl = `${localBase}/manifest.json`;
const hasPublic = Boolean(publicUrl);
const installUrl = hasPublic ? `${publicUrl}/manifest.json` : "";

// 只有拿到公网地址才写 last-url.txt：本地地址对玩家没意义，也不该被当成安装地址
if (hasPublic) {
  try {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    fs.writeFileSync(path.join(BIN_DIR, "last-url.txt"), installUrl + "\n", "utf8");
  } catch {}
}

if (hasPublic) {
  const copied = copyToClipboard(installUrl);
  say("");
  if (tunnelResult?.provider === "broker") {
    const leaseReplaced =
      !tunnelResult.reused &&
      Boolean(savedLeaseAtStart?.hostname) &&
      savedLeaseAtStart.hostname !== tunnelResult.lease?.hostname;
    if (leaseReplaced) {
      say(`  ${c.yellow}${c.bold}你上次的固定地址已过期/被回收，已为你换新并复制到剪贴板，请在 OBR 中重新粘贴一次。${c.reset}`);
    } else {
      say(
        `  ${c.green}${c.bold}` +
          (tunnelResult.reused
            ? "已恢复你的专属固定地址（装一次永久有效，不用再重粘）"
            : "已建立你的专属固定地址（已保存本机，下次重启地址不变）") +
          c.reset
      );
    }
    say("");
  } else if (tunnelResult?.fallbackUsed) {
    say(`  ${c.yellow}${c.bold}已自动切换到备用公网通道（${tunnelResult.provider}）${c.reset}`);
    if (tunnelResult.interstitial) {
      say(`  ${c.yellow}注意：该备用通道带浏览器警告页——首次在 OBR 里打开面板如看到英文「Continue to Site」，点一次即可正常显示。${c.reset}`);
      say(`  ${c.dim}（若面板出现锁图标「发送了无效的响应」，多为卡巴斯基等杀软的「加密连接扫描」拦截了临时域名证书）${c.reset}`);
    } else if (tunnelResult.slowKbps > 0) {
      say(`  ${c.yellow}注意：该备用通道当前免费档限速（约 ${tunnelResult.slowKbps} KB/s），加载音乐可能较慢。${c.reset}`);
    } else {
      say(`  ${c.dim}Cloudflare 临时隧道本次受限，已无缝启用备用通道，玩家可正常使用。${c.reset}`);
    }
    if (tunnelResult.proxyInfo?.tunAdapters?.length) {
      say(`  ${c.dim}提示：检测到本机虚拟网卡/TUN（${tunnelResult.proxyInfo.tunAdapters.join("、")}）；如需恢复 Cloudflare 通道，关闭 TUN/代理后重启即可。${c.reset}`);
    } else if (tunnelResult.proxyInfo?.hasAnyProxy) {
      say(`  ${c.dim}提示：检测到本机开启了代理；如需恢复 Cloudflare 通道，关闭代理/TUN 后重启即可。${c.reset}`);
    }
    say("");
  }
  if (!tunnelReady) {
    say(`  ${c.yellow}地址已生成，但公网还没完全生效${c.reset}`);
    say(`  ${c.dim}等 10～30 秒再粘进扩展；粘进去打不开就等一会儿重试一次。${c.reset}`);
    say("");
  }
  say(`  ${c.bold}扩展安装地址${c.reset}` + (copied ? `  ${c.green}（已自动复制到剪贴板）${c.reset}` : ""));
  say("");
  // 这一行只有地址本身：无缩进、无边框、无尾部补空格。
  // 三击即可整行选中，复制出来不会带上空格。
  say(`${c.cyan}${c.bold}${installUrl}${c.reset}`);
  say("");
  say(`  ${c.bold}安装方法${c.reset}：左下角三个点 → Extension → 右上角加号 → 粘贴（末尾必须保留 /manifest.json）`);
  say(`  ${c.dim}（地址已复制，直接粘贴即可；没复制成功就三击上面那行地址，漏掉 /manifest.json 会报「无效的 JSON」）${c.reset}`);
  say("");
} else if (tunnelResult?.namedOnly) {
  say("");
  say(`  ${c.green}${c.bold}Cloudflare 固定隧道已连接${c.reset}`);
  say(`  ${c.dim}请在 OBR 中粘贴你在 Cloudflare 控制台绑定的域名 + /manifest.json${c.reset}`);
  say(`  ${c.dim}下次启动可同时传入 --public-url https://你的域名 以自动显示和复制完整地址。${c.reset}`);
  say("");
} else if (WANT_TUNNEL) {
  say("");
  say(`  ${c.red}${c.bold}公网隧道没连上${c.reset}${c.red} —— 这个插件现在只有你自己能打开，玩家那边是空的${c.reset}`);
  const advice = buildTunnelFailureAdvice({
    attempts: tunnelResult?.attempts || [],
    proxyInfo: tunnelResult?.proxyInfo || {},
  });
  say(`  ${c.dim}原因：${advice.why}${c.reset}`);
  if (tunnelErr) say(`  ${c.dim}${tunnelErr}${c.reset}`);
  say("");
  say(`  ${c.bold}怎么办${c.reset}`);
  for (const s of advice.steps) say(`  ${c.dim}${s}${c.reset}`);
  say("");
  const errPath = recordError({
    category: "公网隧道",
    source: "scripts/setup.mjs",
    message: `公网隧道未连接：${advice.why}`,
    context: {
      port: PORT,
      tunnelErr,
      proxyInfo: tunnelResult?.proxyInfo,
      attempts: tunnelResult?.attempts,
    },
  });
  if (errPath) say(`  ${c.dim}已生成详尽错误日志：${errPath}（可直接发给豆包等 AI 排查修复）${c.reset}`);
  say(`  ${c.dim}下面这个只能这台电脑打开，不要拿它装到房间里：${localUrl}${c.reset}`);
  say("");
} else {
  say("");
  say(`  ${c.yellow}本机模式${c.reset}${c.dim}（没开公网隧道，只有这台电脑能访问）${c.reset}`);
  say("");
  say(`${c.cyan}${c.bold}${localUrl}${c.reset}`);
  say("");
}
say(
  `  ${c.dim}` +
    (tunnelResult?.provider === "broker"
      ? "提示：这个窗口要一直开着；关掉后下次重启仍会沿用同一个地址（无需重新安装）。"
      : "提示：这个窗口要一直开着；关掉或重启后地址会变，需要重新安装一次。") +
    c.reset
);
say("");

// ---------- 5. 后台检查更新（不阻塞启动） ----------
try {
  const { checkForUpdate, downloadUpdate, getUpdateState, currentVersion } = await import("../server/update.js");
  const cur = currentVersion();
  say(`  ${c.dim}当前版本 v${cur}${c.reset}`);
  const st = getUpdateState();
  if (st.autoUpdate) {
    checkForUpdate()
      .then(async (r) => {
        if (!r.ok) {
          say(`  ${c.dim}检查更新失败（${r.error || "网络不通"}），不影响使用${c.reset}`);
          return;
        }
        if (!r.hasUpdate) {
          say(`  ${c.dim}已是最新版本${c.reset}`);
          return;
        }
        say(`  ${c.green}发现新版本 ${r.latest}${c.reset}，正在后台下载…`);
        const d = await downloadUpdate((m) => say(`  ${c.dim}${m}${c.reset}`));
        if (d.ok) {
          say("");
          say(`  ${c.green}${c.bold}新版本 ${r.latest} 已下载完成${c.reset}`);
          say(`  ${c.bold}请关闭这个窗口，再双击「点这个启动程序」${c.reset}`);
          say(`  ${c.dim}重新启动后就是新版本，歌单和设置都会保留。${c.reset}`);
          say("");
        } else {
          say(`  ${c.yellow}自动下载失败${c.reset}：${d.error}`);
        }
      })
      .catch(() => {});
  } else {
    say(`  ${c.dim}自动更新已关闭${c.reset}`);
  }
} catch {}

