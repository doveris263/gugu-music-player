// 公网隧道管理：主通道（Cloudflare Quick Tunnel）+ 代理/TUN 虚拟网卡检测与绕过 + 自动降级备用通道（localhost.run / serveo.net[22+443] / pinggy.io[443]）
// 以及可选的固定域名（--public-url）与 Cloudflare Named Tunnel（--tunnel-token）。
//
// 设计原则：
//   1. 零第三方依赖，仅使用 Node.js 内置模块 + 随包 cloudflared + 系统自带 OpenSSH（Win10+/macOS/Linux 均有）。
//   2. 遇到 Cloudflare 429 时不短间隔死磕重试（避免加重限流）：
//      - 若检测到代理环境变量，先清除代理直连重试一次 Cloudflare；
//      - 若仍 429，立即自动降级切换到免费免账号、无浏览器拦截页的备用 SSH 隧道（localhost.run → serveo.net[22/443] → pinggy.io[443]）。
//   3. 遇到网络/UDP 超时（非 429）时，退避后改用 --protocol http2（TCP 443）重试一次，绕过国内/校园网 UDP 7844 拦截；
//      备用通道支持 443 端口（serveo -p 443 / pinggy -p 443），可穿破封锁出站 SSH 22 端口的校园网/企业网。
//   4. probePublic() 必须校验 /api/health 返回合法 JSON 且 ok === true，避免把拦截页/错误页当成可用地址。
import { spawn, spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";

export const DEFAULT_BROKER_URL = "https://tunnel-api.253668345.xyz";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];

// 常见虚拟网卡 / TUN 代理 / VPN / 游戏加速器网卡名特征（用于向用户点名提示）
const TUN_INCLUDE_RE = /(?:wintun|clash|mihomo|\bmeta\b|sing-?box|neko(?:box|ray)|v2ray|xray|hiddify|flclash|shadowsocks|surge|loon|quantumult|shadowrocket|tun2socks|tap-?windows|wireguard|\bwg\d+\b|openvpn|nordlynx|mullvad|tailscale|zerotier|cloudflare\s*warp|\bwarp\b|\buu\b|netbooster|leigod|biubiu|xunyou|qiyou|加速器|虚拟网卡|^tun\d*$|^tap\d*$)/i;
const TUN_EXCLUDE_RE = /(?:loopback|wi-?fi|wlan|ethernet|以太网|本地连接|bluetooth|蓝牙|vmware|virtualbox|hyper-v|vethernet|docker|\bwsl\b|npcap)/i;

/** 检测本机活跃的代理/VPN/加速器 TUN 虚拟网卡，返回命中的网卡名称列表（零外部进程开销）。 */
export function detectTunAdapters(interfaces = null, platform = os.platform()) {
  let ifaces = interfaces;
  if (!ifaces) {
    try {
      ifaces = os.networkInterfaces();
    } catch {
      return [];
    }
  }
  if (!ifaces || typeof ifaces !== "object") return [];

  const found = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    const clean = String(name || "").trim();
    if (!clean) continue;
    if (TUN_EXCLUDE_RE.test(clean)) continue;
    const list = Array.isArray(addrs) ? addrs : [];
    const active = list.filter((a) => a && !a.internal);
    if (!active.length) continue;

    if (TUN_INCLUDE_RE.test(clean)) {
      found.push(clean);
      continue;
    }
    // macOS / Linux 下 utunN：仅当分配了非链路本地 IPv4 地址时视为活跃 VPN/TUN，避免误报系统自带空 utun
    if (platform !== "win32" && /^utun\d+$/i.test(clean)) {
      const hasIpv4 = active.some((a) => (a.family === "IPv4" || a.family === 4) && a.address && !a.address.startsWith("169.254."));
      if (hasIpv4) found.push(clean);
    }
  }
  return [...new Set(found)];
}

export function stripAnsiLine(line, maxLen = 180) {
  return String(line || "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "")
    .trim()
    .slice(0, maxLen);
}

/** 识别隧道错误类型，用于决定重试、绕过代理还是直接降级。 */
export function classifyTunnelError(errText) {
  const s = String(errText || "");
  if (!s.trim()) return "unknown";
  if (/\b429\b|too many requests|rate.?limit|Tunnelstore|provisioning failed/i.test(s)) return "rate_limited";
  if (/unauthorized|invalid token|\b401\b|\b403\b/i.test(s)) return "auth";
  if (/ENOENT|not found|缺失|找不到/i.test(s)) return "missing";
  if (/dial tcp|timeout|timed out|no such host|connection refused|network is unreachable|reset by peer|EOF|TLS|handshake|quic|i\/o timeout|ENOTFOUND|ECONNREFUSED/i.test(s)) {
    return "network";
  }
  return "unknown";
}

/** 检测当前进程代理环境变量、（Windows 下）系统代理设置与本机 TUN 虚拟网卡。 */
export function detectProxyEnv(env = process.env, platform = os.platform(), interfaces = null) {
  const envVars = [];
  for (const k of PROXY_ENV_KEYS) {
    const v = env && typeof env[k] === "string" ? env[k].trim() : "";
    if (v) envVars.push(k);
  }

  let systemProxyEnabled = false;
  let systemProxyServer = "";
  if (platform === "win32") {
    try {
      const r = spawnSync(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { encoding: "utf8", timeout: 1500, windowsHide: true }
      );
      if (r.status === 0 && r.stdout) {
        if (/ProxyEnable\s+REG_DWORD\s+0x1/i.test(r.stdout)) {
          systemProxyEnabled = true;
          const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(r.stdout);
          if (m) systemProxyServer = m[1].trim().slice(0, 120);
        }
      }
    } catch {}
  }

  const tunAdapters = detectTunAdapters(interfaces, platform);

  return {
    envVars,
    systemProxyEnabled,
    systemProxyServer,
    tunAdapters,
    hasAnyProxy: envVars.length > 0 || systemProxyEnabled || tunAdapters.length > 0,
  };
}

/** 生成清除代理环境变量后的子进程 env（用于绕过环境变量代理直连）。 */
export function envWithoutProxy(env = process.env) {
  const next = { ...env };
  for (const k of PROXY_ENV_KEYS) delete next[k];
  next.NO_PROXY = "*";
  next.no_proxy = "*";
  return next;
}

/** 检测系统是否可用 OpenSSH 客户端（Windows 10+、macOS、Linux 通常自带）。 */
export function hasSshClient(platform = os.platform()) {
  try {
    const cmd = platform === "win32" ? "where" : "which";
    const r = spawnSync(cmd, ["ssh"], { encoding: "utf8", timeout: 2000, windowsHide: true });
    return r.status === 0 && Boolean(String(r.stdout || "").trim());
  } catch {
    return false;
  }
}

/** 向指定 Cloudflare 边缘 IP 发送带 SNI + Host 头的 HTTPS /api/health 探活（避免提前查新子域名触发本机 DNS 负缓存）。 */
function probeHttpsAtIp(ip, parsed, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const req = https.request(
      {
        host: ip,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        servername: parsed.hostname,
        headers: {
          Host: parsed.host,
          Accept: "application/json",
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (c) => {
          if (total < 8192) {
            chunks.push(c);
            total += c.length;
          }
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              if (data && data.ok === true) return done(true);
            } catch {}
          }
          done(false);
        });
        res.on("error", () => done(false));
      }
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs);
    req.on("error", () => done(false));
    req.end();
  });
}

/** 绕过本机系统/代理 DNS 负缓存：优先用同源边缘域名（如发号机域名）或公共 DNS（1.1.1.1 / 8.8.8.8）直连 SNI 探活 /api/health。 */
async function probePublicDirectDns(cleanBase, timeoutMs = 5000, edgeHost = "") {
  let parsed;
  try {
    parsed = new URL(`${cleanBase}/api/health`);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname;
  if (!hostname || hostname === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return false;

  // 1. 若提供了同源边缘域名（例如 tunnel-api.253668345.xyz 与 gugu-xxxx.253668345.xyz 共享同一 Cloudflare 边缘 IP），
  //    直接查边缘域名的 IP 并以目标 hostname 作为 SNI/Host 探活，完全不触发新子域名的本机 NXDOMAIN 负缓存。
  if (edgeHost) {
    try {
      const r = await dns.lookup(edgeHost);
      if (r?.address && (await probeHttpsAtIp(r.address, parsed, timeoutMs))) {
        return true;
      }
    } catch {}
  }

  // 2. 回退到公共 DNS（1.1.1.1 / 8.8.8.8）解析目标域名
  let ips = [];
  try {
    const resolver = new dns.Resolver();
    resolver.setServers(["1.1.1.1", "8.8.8.8"]);
    ips = await Promise.race([
      resolver.resolve4(hostname),
      new Promise((_, rej) => setTimeout(() => rej(new Error("dns timeout")), Math.min(timeoutMs, 3000))),
    ]);
  } catch {
    return false;
  }
  if (!Array.isArray(ips) || !ips.length) return false;
  return probeHttpsAtIp(ips[0], parsed, timeoutMs);
}

/** 校验公网地址是否真正穿透到了本机服务端（必须返回 JSON 且 ok === true，拒绝 200 拦截页）。 */
export async function probePublic(base, { timeoutMs = 35000, intervalMs = 1500, fetchImpl = fetch, edgeHost = "" } = {}) {
  const cleanBase = String(base || "").replace(/\/+$/, "");
  if (!cleanBase) return false;
  const deadline = Date.now() + timeoutMs;
  const allowDirectDnsFallback = fetchImpl === fetch;
  while (Date.now() < deadline) {
    // 若指定了同源 Cloudflare 边缘域名（如新创建的专属固定子域名），优先走边缘 IP + SNI 探活，
    // 避免在刚建 DNS 的前几秒查询系统 DNS 而触发 Windows/Clash 的 NXDOMAIN 负缓存。
    if (allowDirectDnsFallback && edgeHost) {
      const okEdge = await probePublicDirectDns(cleanBase, Math.min(5000, Math.max(1500, deadline - Date.now())), edgeHost);
      if (okEdge) return true;
    } else {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 5000);
      let hitDnsMiss = false;
      try {
        const res = await fetchImpl(`${cleanBase}/api/health`, {
          signal: ctl.signal,
          headers: { Accept: "application/json" },
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data && data.ok === true) return true;
        }
      } catch (err) {
        const code = err?.cause?.code || err?.code || "";
        if (code === "ENOTFOUND" || code === "EAI_AGAIN") hitDnsMiss = true;
      } finally {
        clearTimeout(t);
      }
      if (allowDirectDnsFallback && hitDnsMiss) {
        const okDirect = await probePublicDirectDns(cleanBase, Math.min(5000, Math.max(1500, deadline - Date.now())));
        if (okDirect) return true;
      }
    }
    if (Date.now() + intervalMs >= deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/** 模拟浏览器 iframe 导航请求 /manifest.json，识别 Serveo/Pinggy 等中转警告页。
 *  注意：Node 内置 fetch (undici) 会按 Fetch 规范忽略 Sec-Fetch-* 禁设头，
 *  这里用原生 http/https 发送真实 Sec-Fetch-Mode: navigate，确保能稳定复现 Serveo 警告页。 */
export async function probeBrowserInterstitial(base, { timeoutMs = 8000, fetchImpl = null } = {}) {
  const cleanBase = String(base || "").replace(/\/+$/, "");
  if (!cleanBase) return { interstitial: false, reason: "" };
  const targetUrl = `${cleanBase}/manifest.json`;
  const headers = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "iframe",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  };

  const inspect = (ct, body) => {
    if (
      String(ct || "").toLowerCase().includes("text/html") ||
      /<!doctype\s+html|<html[\s>]|serveo\s*-\s*warning|continue to site|pinggy/i.test(String(body || "").slice(0, 1024))
    ) {
      return { interstitial: true, reason: "命中浏览器中转警告页（需点击 Continue to Site）" };
    }
    return { interstitial: false, reason: "" };
  };

  if (fetchImpl) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(targetUrl, { signal: ctl.signal, headers });
      const body = await res.text().catch(() => "");
      return inspect(res.headers?.get?.("content-type"), body);
    } catch {
      return { interstitial: false, reason: "" };
    } finally {
      clearTimeout(t);
    }
  }

  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return resolve({ interstitial: false, reason: "" });
    }
    const mod = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const done = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const req = mod.request(parsed, { method: "GET", headers }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        if (total < 4096) {
          chunks.push(c);
          total += c.length;
        }
      });
      res.on("end", () => {
        done(inspect(res.headers["content-type"], Buffer.concat(chunks).toString("utf8")));
      });
      res.on("error", () => done({ interstitial: false, reason: "" }));
    });
    const timer = setTimeout(() => {
      req.destroy();
      done({ interstitial: false, reason: "" });
    }, timeoutMs);
    req.on("error", () => done({ interstitial: false, reason: "" }));
    req.end();
  });
}

/** 轻量测速（下载 /app.js）：识别 localhost.run 免费档被限速到 ~2 KB/s 的僵尸通道。 */
export async function probeThroughput(base, { timeoutMs = 8000, minBytesPerSec = 15 * 1024, fetchImpl = fetch } = {}) {
  const cleanBase = String(base || "").replace(/\/+$/, "");
  if (!cleanBase) return { ok: true, kbps: 0 };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetchImpl(`${cleanBase}/app.js`, { signal: ctl.signal });
    if (!res.ok) return { ok: true, kbps: 0 };
    const buf = await res.arrayBuffer();
    const elapsedSec = Math.max((Date.now() - t0) / 1000, 0.05);
    const bps = buf.byteLength / elapsedSec;
    const kbps = Math.max(1, Math.round(bps / 1024));
    // 只有样本足够大（>= 10KB）才做限速判定，避免测试桩小文件误判
    if (buf.byteLength >= 10 * 1024 && bps < minBytesPerSec) {
      return { ok: false, kbps };
    }
    return { ok: true, kbps };
  } catch {
    // 8 秒内连 77KB 的 app.js 都下不完，说明速率 < 10 KB/s，严重限速
    return { ok: false, kbps: Math.max(1, Math.round(77 / (timeoutMs / 1000))) };
  } finally {
    clearTimeout(t);
  }
}

function killChildSafe(child) {
  if (!child) return;
  try {
    child.kill();
  } catch {}
}

/** 启动一次单通道隧道子进程，等待输出匹配的公网 HTTPS 地址。 */
export function spawnTunnelProcess({
  cmd,
  args,
  cwd,
  env,
  urlRegex,
  timeoutMs = 35000,
  spawnImpl = spawn,
}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ url: "", err: stripAnsiLine(err?.message || err), child: null });
      return;
    }

    let settled = false;
    let lastErr = "";
    let lastLine = "";
    const finish = (url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!url) {
        killChildSafe(child);
        resolve({ url: "", err: lastErr || lastLine || "未能获取公网地址", child: null });
      } else {
        resolve({ url, err: "", child });
      }
    };

    const onData = (chunk) => {
      const text = chunk.toString();
      for (const raw of text.split(/\r?\n/)) {
        const clean = stripAnsiLine(raw);
        if (!clean) continue;
        lastLine = clean;
        if (/ERR|failed|error|denied|429|rate.?limit|refused|timeout|closed|permission/i.test(clean)) {
          lastErr = clean;
        }
      }
      const m = urlRegex.exec(text);
      if (m) finish(m[0]);
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => {
      if (!lastErr) lastErr = `建连超时（${Math.round(timeoutMs / 1000)} 秒未返回公网地址）`;
      finish("");
    }, timeoutMs);
    child.on("exit", (code) => {
      if (!lastErr && code !== 0 && code !== null) lastErr = `进程提前退出（退出码 ${code}）`;
      finish("");
    });
    child.on("error", (err) => {
      lastErr = stripAnsiLine(err?.message || err);
      finish("");
    });
  });
}

function defaultProviders({
  cfPath,
  port,
  rootDir,
  timeoutMs,
  platform = os.platform(),
  spawnImpl = spawn,
  sshAvailable,
}) {
  const nullDev = platform === "win32" ? "NUL" : "/dev/null";
  const sshBaseArgs = [
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile=${nullDev}`,
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ExitOnForwardFailure=yes",
    "-T",
  ];

  return {
    cloudflare: ({ env = process.env, protocol = "" } = {}) => {
      const args = ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"];
      if (protocol) args.push("--protocol", protocol);
      return spawnTunnelProcess({
        cmd: cfPath,
        args,
        cwd: rootDir,
        env,
        urlRegex: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
        timeoutMs,
        spawnImpl,
      });
    },
    "localhost.run": ({ env = process.env } = {}) => {
      if (!sshAvailable) {
        return Promise.resolve({ url: "", err: "系统未找到 ssh 客户端", child: null });
      }
      return spawnTunnelProcess({
        cmd: "ssh",
        args: [...sshBaseArgs, "-R", `80:127.0.0.1:${port}`, "nokey@localhost.run"],
        cwd: rootDir,
        env,
        urlRegex: /https:\/\/[a-z0-9-]+\.lhr\.life/i,
        timeoutMs: Math.min(timeoutMs, 25000),
        spawnImpl,
      });
    },
    serveo: ({ env = process.env, sshPort = 22 } = {}) => {
      if (!sshAvailable) {
        return Promise.resolve({ url: "", err: "系统未找到 ssh 客户端", child: null });
      }
      const portArgs = sshPort && sshPort !== 22 ? ["-p", String(sshPort)] : [];
      return spawnTunnelProcess({
        cmd: "ssh",
        args: [...sshBaseArgs, ...portArgs, "-R", `80:127.0.0.1:${port}`, "serveo.net"],
        cwd: rootDir,
        env,
        urlRegex: /https:\/\/[a-z0-9-]+\.(?:serveo\.net|serveousercontent\.com)/i,
        timeoutMs: Math.min(timeoutMs, 25000),
        spawnImpl,
      });
    },
    pinggy: ({ env = process.env } = {}) => {
      if (!sshAvailable) {
        return Promise.resolve({ url: "", err: "系统未找到 ssh 客户端", child: null });
      }
      // Pinggy 免费免账号直走 443 端口，适合绕过校园网/企业网封锁 SSH 22 端口的场景
      return spawnTunnelProcess({
        cmd: "ssh",
        args: [...sshBaseArgs, "-p", "443", "-R", `0:127.0.0.1:${port}`, "a.pinggy.io"],
        cwd: rootDir,
        env,
        urlRegex: /https:\/\/[a-z0-9.-]+\.pinggy\.(?:link|io)/i,
        timeoutMs: Math.min(timeoutMs, 25000),
        spawnImpl,
      });
    },
  };
}

/**
 * 建立公网隧道（主通道 + 智能重试/代理绕过 + 多通道自动降级）。
 *
 * @returns {Promise<{
 *   url: string,
 *   provider: string,
 *   fallbackUsed: boolean,
 *   notReady?: boolean,
 *   err: string,
 *   child: import("node:child_process").ChildProcess | null,
 *   attempts: Array<{ provider: string, mode: string, ok: boolean, url?: string, err?: string, kind?: string }>,
 *   proxyInfo: ReturnType<typeof detectProxyEnv>
 * }>}
 */
/** 向自有域名发号机释放租约（用户关窗或探活失败时调用，立即回收隧道槽位）。 */
export async function releaseBrokerLease(lease, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  if (!lease || !lease.brokerUrl || !lease.tunnelId || !lease.releaseKey || !lease.hostname) return false;
  const base = String(lease.brokerUrl).replace(/\/+$/, "");
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(
      `${base}/v1/lease/${encodeURIComponent(lease.tunnelId)}?hostname=${encodeURIComponent(lease.hostname)}`,
      {
        method: "DELETE",
        signal: ctl.signal,
        headers: {
          "X-Release-Key": lease.releaseKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostname: lease.hostname, releaseKey: lease.releaseKey }),
      }
    );
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/** 向自有域名发号机申请或续用一条专属 Named Tunnel 租约。 */
export async function requestBrokerLease(brokerUrl, port, { savedLease = null, fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  const base = String(brokerUrl || "").trim().replace(/\/+$/, "");
  if (!base || !/^https?:\/\//i.test(base)) return { ok: false, err: "发号机地址无效" };
  const payload = { port: Number(port) || 8787 };
  if (
    savedLease &&
    savedLease.brokerUrl === base &&
    savedLease.tunnelId &&
    savedLease.hostname &&
    savedLease.releaseKey
  ) {
    payload.tunnelId = String(savedLease.tunnelId);
    payload.hostname = String(savedLease.hostname);
    payload.releaseKey = String(savedLease.releaseKey);
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/v1/lease`, {
      method: "POST",
      signal: ctl.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok || !data.url || !data.token) {
      return { ok: false, err: data?.error || `HTTP ${res.status}`, status: res.status };
    }
    return {
      ok: true,
      reused: Boolean(data.reused),
      url: String(data.url).replace(/\/+$/, ""),
      hostname: String(data.hostname || ""),
      tunnelId: String(data.tunnelId || ""),
      token: String(data.token),
      releaseKey: String(data.releaseKey || ""),
      brokerUrl: base,
    };
  } catch (err) {
    return { ok: false, err: stripAnsiLine(err?.message || err) || "发号机不可达" };
  } finally {
    clearTimeout(t);
  }
}

export async function establishTunnel({
  port,
  rootDir = process.cwd(),
  cfPath = "",
  cfAvailable = true,
  provider = "auto",
  publicUrl = "",
  tunnelToken = "",
  brokerUrl = DEFAULT_BROKER_URL,
  savedLease = null,
  timeoutMs = 35000,
  probeTimeoutMs = 35000,
  env = process.env,
  platform = os.platform(),
  onStatus = () => {},
  // 以下为测试注入缝
  detectProxy = detectProxyEnv,
  probe = probePublic,
  checkInterstitial = null,
  checkSpeed = null,
  checkSsh = hasSshClient,
  runners = null,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  spawnImpl = spawn,
} = {}) {
  const interstitialProbe = checkInterstitial || (runners ? async () => ({ interstitial: false, reason: "" }) : probeBrowserInterstitial);
  const speedProbe = checkSpeed || (runners ? async () => ({ ok: true, kbps: 0 }) : probeThroughput);
  const proxyInfo = detectProxy(env, platform);
  const attempts = [];
  // 降级候选池：如果备用通道命中拦截页或严重限速，先留着继续找无拦截/高速通道；若后面全灭再启用它
  let degradedCandidate = null;
  const keepDegraded = (cand) => {
    // 优先保留「有拦截页但速度快」的通道，其次才是「严重限速」通道
    if (!degradedCandidate) {
      degradedCandidate = cand;
      return;
    }
    if (degradedCandidate.slowKbps && !cand.slowKbps) {
      killChildSafe(degradedCandidate.child);
      degradedCandidate = cand;
      return;
    }
    killChildSafe(cand.child);
  };

  // 1. 用户显式提供了固定公网地址（例如自建反代 / frp / Tailscale Funnel / 已配好的 Named Tunnel）
  if (publicUrl && !tunnelToken) {
    const clean = String(publicUrl).trim().replace(/\/manifest\.json$/i, "").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(clean)) {
      return {
        url: "",
        provider: "custom",
        fallbackUsed: false,
        err: "自定义公网地址必须以 https:// 或 http:// 开头",
        child: null,
        attempts: [{ provider: "custom", mode: "direct", ok: false, err: "无效地址格式", kind: "unknown" }],
        proxyInfo,
      };
    }
    onStatus(`正在确认自定义公网地址可用：${clean} …`);
    const ready = await probe(clean, { timeoutMs: Math.min(probeTimeoutMs, 15000) });
    attempts.push({ provider: "custom", mode: "direct", ok: true, url: clean });
    return {
      url: clean,
      provider: "custom",
      fallbackUsed: false,
      notReady: !ready,
      err: "",
      child: null,
      attempts,
      proxyInfo,
    };
  }

  // 2. 用户提供了 Cloudflare Named Tunnel Token（彻底免疫 TryCloudflare 429）
  if (tunnelToken) {
    if (!cfAvailable || !cfPath) {
      return {
        url: "",
        provider: "cloudflare-named",
        fallbackUsed: false,
        err: "使用 --tunnel-token 需要 cloudflared 可执行文件",
        child: null,
        attempts: [{ provider: "cloudflare-named", mode: "token", ok: false, err: "cloudflared 缺失", kind: "missing" }],
        proxyInfo,
      };
    }
    onStatus("正在通过 Cloudflare 固定隧道（Token 模式）建连…");
    let child = null;
    try {
      child = spawnImpl(cfPath, ["tunnel", "--no-autoupdate", "run", "--token", String(tunnelToken).trim()], {
        cwd: rootDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      return {
        url: "",
        provider: "cloudflare-named",
        fallbackUsed: false,
        err: stripAnsiLine(err?.message || err),
        child: null,
        attempts: [{ provider: "cloudflare-named", mode: "token", ok: false, err: stripAnsiLine(err?.message || err), kind: "unknown" }],
        proxyInfo,
      };
    }

    const cleanCustom = String(publicUrl || "").trim().replace(/\/manifest\.json$/i, "").replace(/\/+$/, "");
    await sleep(1500);
    if (child.exitCode !== null) {
      return {
        url: "",
        provider: "cloudflare-named",
        fallbackUsed: false,
        err: `Cloudflare 固定隧道提前退出（退出码 ${child.exitCode}），请检查 Token 是否有效`,
        child: null,
        attempts: [{ provider: "cloudflare-named", mode: "token", ok: false, err: `退出码 ${child.exitCode}`, kind: "auth" }],
        proxyInfo,
      };
    }
    if (cleanCustom) {
      onStatus(`正在确认固定域名可用：${cleanCustom} …`);
      const ready = await probe(cleanCustom, { timeoutMs: probeTimeoutMs });
      attempts.push({ provider: "cloudflare-named", mode: "token", ok: true, url: cleanCustom });
      return {
        url: cleanCustom,
        provider: "cloudflare-named",
        fallbackUsed: false,
        notReady: !ready,
        err: "",
        child,
        attempts,
        proxyInfo,
      };
    }
    // 没填 --public-url 时，隧道已连上，提示用户使用自己在 Cloudflare 控制台绑定的域名
    attempts.push({ provider: "cloudflare-named", mode: "token", ok: true });
    return {
      url: "",
      provider: "cloudflare-named",
      fallbackUsed: false,
      namedOnly: true,
      err: "",
      child,
      attempts,
      proxyInfo,
    };
  }

  // 3. 自动 / 指定免费公网隧道链路
  const cleanBroker =
    brokerUrl && !/^(none|off|false|0)$/i.test(String(brokerUrl).trim())
      ? String(brokerUrl).trim().replace(/\/+$/, "")
      : "";
  const sshAvailable = runners ? true : checkSsh(platform);
  const prov = runners || defaultProviders({ cfPath, port, rootDir, timeoutMs, platform, spawnImpl, sshAvailable });
  const wanted = String(provider || "auto").toLowerCase();
  const order =
    wanted === "auto"
      ? [...(cleanBroker ? ["broker"] : []), "cloudflare", "localhost.run", "serveo", "pinggy"]
      : wanted === "broker"
        ? ["broker"]
        : wanted === "cf" || wanted === "cloudflare"
          ? ["cloudflare"]
          : wanted === "localhost.run" || wanted === "lhr"
            ? ["localhost.run"]
            : wanted === "serveo"
              ? ["serveo"]
              : wanted === "pinggy"
                ? ["pinggy"]
                : [...(cleanBroker ? ["broker"] : []), "cloudflare", "localhost.run", "serveo", "pinggy"];

  const verifyAndAccept = async (name, res, fallbackUsed, hasMoreProviders = false) => {
    onStatus(`正在确认公网地址可用（${name}）…`);
    const ready = await probe(res.url, { timeoutMs: probeTimeoutMs });
    if (ready) {
      let interstitial = false;
      let slowKbps = 0;
      if (name !== "cloudflare") {
        const nav = await interstitialProbe(res.url);
        if (nav?.interstitial) {
          interstitial = true;
          attempts.push({ provider: name, mode: "nav-check", ok: false, url: res.url, err: nav.reason || "命中浏览器拦截页", kind: "interstitial" });
        } else if (name === "localhost.run") {
          const sp = await speedProbe(res.url);
          if (sp && sp.ok === false) {
            slowKbps = sp.kbps || 2;
            attempts.push({ provider: name, mode: "speed-check", ok: false, url: res.url, err: `免费档严重限速（约 ${slowKbps} KB/s）`, kind: "slow" });
          }
        }
      }

      if ((interstitial || slowKbps > 0) && hasMoreProviders) {
        onStatus(
          interstitial
            ? `备用通道 ${name} 含浏览器拦截页，继续尝试寻找直通通道…`
            : `备用通道 ${name} 速率过慢（约 ${slowKbps} KB/s），继续尝试下一通道…`
        );
        keepDegraded({
          url: res.url,
          provider: name,
          fallbackUsed,
          notReady: false,
          interstitial,
          slowKbps,
          err: "",
          child: res.child || null,
          attempts,
          proxyInfo,
        });
        return null;
      }

      if (degradedCandidate && degradedCandidate.child !== res.child) {
        killChildSafe(degradedCandidate.child);
        degradedCandidate = null;
      }
      return {
        url: res.url,
        provider: name,
        fallbackUsed,
        notReady: false,
        interstitial,
        slowKbps,
        err: "",
        child: res.child || null,
        attempts,
        proxyInfo,
      };
    }
    // 对于 Cloudflare，DNS 传播偶尔超过探活窗口，但地址仍可能在几秒后生效；
    // 对于备用 SSH 隧道，如果探活不通过，说明可能被拦截/不通，应释放并继续尝试下一条。
    if (name === "cloudflare") {
      if (degradedCandidate) {
        killChildSafe(degradedCandidate.child);
        degradedCandidate = null;
      }
      return {
        url: res.url,
        provider: name,
        fallbackUsed,
        notReady: true,
        interstitial: false,
        slowKbps: 0,
        err: "",
        child: res.child || null,
        attempts,
        proxyInfo,
      };
    }
    killChildSafe(res.child);
    attempts.push({ provider: name, mode: "probe", ok: false, url: res.url, err: "公网探活未通过（可能存在拦截页或网络不通）", kind: "network" });
    return null;
  };

  for (let idx = 0; idx < order.length; idx++) {
    const name = order[idx];
    const isFallback = idx > 0 || (wanted === "auto" && name !== "cloudflare" && name !== "broker");

    if (name === "broker") {
      if (!cleanBroker) continue;
      if (!cfAvailable || (!cfPath && !runners)) {
        attempts.push({ provider: "broker", mode: "lease", ok: false, err: "cloudflared 缺失", kind: "missing" });
        continue;
      }
      onStatus(savedLease?.tunnelId ? "正在恢复你的专属固定公网地址…" : "正在申请专属固定公网地址（免 429）…");
      const lease = await requestBrokerLease(cleanBroker, port, { savedLease, fetchImpl, timeoutMs: 12000 });
      if (!lease.ok) {
        const errKind = classifyTunnelError(lease.err);
        attempts.push({ provider: "broker", mode: "lease", ok: false, err: lease.err, kind: errKind });
        if (order.length > idx + 1) {
          onStatus(`专属通道暂不可用（${lease.err}），自动切换其他通道…`);
        }
        continue;
      }

      let child = null;
      try {
        child = spawnImpl(
          cfPath || "cloudflared",
          ["tunnel", "--no-autoupdate", "--protocol", "http2", "run", "--token", lease.token],
          {
            cwd: rootDir,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          }
        );
      } catch (err) {
        if (!lease.reused) await releaseBrokerLease(lease, { fetchImpl });
        attempts.push({ provider: "broker", mode: "spawn", ok: false, err: stripAnsiLine(err?.message || err), kind: "unknown" });
        continue;
      }

      // 先等待 cloudflared 完成至少 1 条边缘注册，避免在 DNS 刚创建的第 1 秒触发系统 DNS 负缓存（NXDOMAIN）
      let cfRegistered = false;
      if (child && typeof child.stderr?.on === "function") {
        const waitRes = await new Promise((resolve) => {
          let settled = false;
          const done = (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(v);
          };
          const onChunk = (chunk) => {
            const text = chunk.toString();
            if (/Registered tunnel connection/i.test(text)) done({ connected: true });
          };
          child.stdout?.on("data", onChunk);
          child.stderr?.on("data", onChunk);
          child.on?.("exit", (code) => done({ exited: true, code }));
          const timer = setTimeout(() => done({ connected: false }), 12000);
        });
        if (waitRes.exited) {
          killChildSafe(child);
          if (!lease.reused) await releaseBrokerLease(lease, { fetchImpl });
          attempts.push({ provider: "broker", mode: "run", ok: false, err: `cloudflared 提前退出（退出码 ${waitRes.code}）`, kind: "network" });
          continue;
        }
        cfRegistered = Boolean(waitRes.connected);
        if (cfRegistered && !lease.reused) {
          // 首次新建的子域名多留 1.5s 给权威 DNS 同步，减少本机系统 DNS 命中 NXDOMAIN 负缓存的概率
          await sleep(1500);
        }
      } else {
        await sleep(1200);
        if (child && child.exitCode !== null && child.exitCode !== undefined) {
          killChildSafe(child);
          if (!lease.reused) await releaseBrokerLease(lease, { fetchImpl });
          attempts.push({ provider: "broker", mode: "run", ok: false, err: `cloudflared 提前退出（退出码 ${child.exitCode}）`, kind: "network" });
          continue;
        }
      }

      onStatus(`正在确认专属公网地址可用：${lease.url} …`);
      let brokerEdgeHost = "";
      try {
        brokerEdgeHost = new URL(cleanBroker).hostname;
      } catch {}
      const ready = await probe(lease.url, { timeoutMs: Math.min(probeTimeoutMs, 25000), edgeHost: brokerEdgeHost });
      if (!ready && !cfRegistered) {
        killChildSafe(child);
        if (!lease.reused) await releaseBrokerLease(lease, { fetchImpl });
        attempts.push({ provider: "broker", mode: "probe", ok: false, url: lease.url, err: "专属通道公网探活未通过", kind: "network" });
        continue;
      }

      attempts.push({ provider: "broker", mode: lease.reused ? "renew" : "lease", ok: true, url: lease.url });
      return {
        url: lease.url,
        provider: "broker",
        reused: Boolean(lease.reused),
        fallbackUsed: false,
        notReady: !ready,
        interstitial: false,
        slowKbps: 0,
        err: "",
        child,
        lease: {
          brokerUrl: lease.brokerUrl,
          tunnelId: lease.tunnelId,
          hostname: lease.hostname,
          releaseKey: lease.releaseKey,
        },
        attempts,
        proxyInfo,
      };
    }

    if (name === "cloudflare") {
      if (!cfAvailable) {
        attempts.push({ provider: "cloudflare", mode: "default", ok: false, err: "cloudflared 缺失（自动下载失败）", kind: "missing" });
        continue;
      }
      onStatus("正在建立公网隧道（Cloudflare）…");
      const r1 = await prov.cloudflare({ env });
      if (r1.url) {
        attempts.push({ provider: "cloudflare", mode: "default", ok: true, url: r1.url });
        const accepted = await verifyAndAccept("cloudflare", r1, false);
        if (accepted) return accepted;
        continue;
      }
      const kind1 = classifyTunnelError(r1.err);
      attempts.push({ provider: "cloudflare", mode: "default", ok: false, err: r1.err, kind: kind1 });

      // 429 限流：若检测到代理环境变量，绕过代理直连重试一次；否则不原地死磕，立刻切换备用隧道！
      if (kind1 === "rate_limited") {
        if (proxyInfo.envVars.length > 0) {
          onStatus("Cloudflare 返回 429，检测到代理环境变量，尝试绕过代理直连一次…");
          const rNoProxy = await prov.cloudflare({ env: envWithoutProxy(env) });
          if (rNoProxy.url) {
            attempts.push({ provider: "cloudflare", mode: "no-proxy", ok: true, url: rNoProxy.url });
            const accepted = await verifyAndAccept("cloudflare", rNoProxy, false);
            if (accepted) return accepted;
            continue;
          }
          const kindNp = classifyTunnelError(rNoProxy.err);
          attempts.push({ provider: "cloudflare", mode: "no-proxy", ok: false, err: rNoProxy.err, kind: kindNp });
        }
        if (order.length > idx + 1) {
          onStatus("Cloudflare 临时隧道限流（429），正在自动切换备用公网通道…");
        }
        continue;
      }

      // 网络/超时错误（非 429）：退避 3 秒后尝试 --protocol http2（绕过 UDP QUIC 封锁）
      if (kind1 === "network" || kind1 === "unknown") {
        onStatus("Cloudflare 首次未连上，切换 HTTP/2（TCP 443）重试一次…");
        await sleep(3000);
        const r2 = await prov.cloudflare({ env, protocol: "http2" });
        if (r2.url) {
          attempts.push({ provider: "cloudflare", mode: "http2", ok: true, url: r2.url });
          const accepted = await verifyAndAccept("cloudflare", r2, false);
          if (accepted) return accepted;
          continue;
        }
        attempts.push({ provider: "cloudflare", mode: "http2", ok: false, err: r2.err, kind: classifyTunnelError(r2.err) });
        if (order.length > idx + 1) {
          onStatus("Cloudflare 仍未连上，正在自动切换备用公网通道…");
        }
      }
      continue;
    }

    // 备用通道（localhost.run / serveo[22→443] / pinggy[443]）
    if (typeof prov[name] !== "function") continue;
    const hasMore = idx + 1 < order.length;
    const label = name === "pinggy" ? "pinggy (443)" : name;
    onStatus(`正在尝试备用公网通道（${label}）…`);
    const res = await prov[name]({ env, sshPort: name === "pinggy" ? 443 : 22 });
    if (res.url) {
      attempts.push({ provider: name, mode: name === "pinggy" ? "ssh-443" : "ssh", ok: true, url: res.url });
      const accepted = await verifyAndAccept(name, res, isFallback, hasMore);
      if (accepted) return accepted;
    } else {
      const errKind = classifyTunnelError(res.err);
      attempts.push({ provider: name, mode: name === "pinggy" ? "ssh-443" : "ssh", ok: false, err: res.err, kind: errKind });
      // serveo 支持 443 端口：若默认 22 端口因网络/防火墙失败，自动改走 443 端口重试一次
      if (name === "serveo" && errKind !== "missing") {
        onStatus("备用通道 serveo 22 端口未通，尝试改走 443 端口…");
        const res443 = await prov.serveo({ env, sshPort: 443 });
        if (res443.url) {
          attempts.push({ provider: "serveo", mode: "ssh-443", ok: true, url: res443.url });
          const accepted443 = await verifyAndAccept("serveo", res443, isFallback, hasMore);
          if (accepted443) return accepted443;
        } else {
          attempts.push({ provider: "serveo", mode: "ssh-443", ok: false, err: res443.err, kind: classifyTunnelError(res443.err) });
        }
      }
    }
  }

  // 所有无拦截高速通道均未成功，但之前保留了一个降级可用通道（如带 Continue to Site 的 serveo），启用它避免彻底不可用
  if (degradedCandidate) {
    return { ...degradedCandidate, attempts, proxyInfo };
  }

  const lastErr =
    [...attempts].reverse().find((a) => a.err)?.err ||
    "所有公网隧道通道均未连上";
  return {
    url: "",
    provider: "",
    fallbackUsed: false,
    err: lastErr,
    child: null,
    attempts,
    proxyInfo,
  };
}

/** 根据完整尝试记录与代理/TUN 环境生成准确、可操作的中文排错建议（不再误导用户）。 */
export function buildTunnelFailureAdvice({ attempts = [], proxyInfo = {} } = {}) {
  const cf429 = attempts.some((a) => a.provider === "cloudflare" && a.kind === "rate_limited");
  const hasProxy = Boolean(proxyInfo?.hasAnyProxy);
  const tunList = Array.isArray(proxyInfo?.tunAdapters) ? proxyInfo.tunAdapters : [];
  const proxyDetail = [];
  if (tunList.length) proxyDetail.push(`虚拟网卡/TUN（${tunList.join("、")}）`);
  if (proxyInfo?.envVars?.length) proxyDetail.push(`环境变量 ${proxyInfo.envVars.join("/")}`);
  if (proxyInfo?.systemProxyEnabled) {
    proxyDetail.push(`Windows 系统代理${proxyInfo.systemProxyServer ? `（${proxyInfo.systemProxyServer}）` : ""}`);
  }

  if (cf429) {
    const why = hasProxy
      ? `Cloudflare 拒绝建隧道（429 限流），且检测到本机开启了代理/虚拟网卡（${proxyDetail.join("、")}），同时所有备用通道（含 443 端口）未连上`
      : "Cloudflare 对当前运营商出口 IP 触发了 429 限流（本机未检测到代理/VPN），且所有备用通道（含 443 端口）未连上";
    const steps = tunList.length
      ? [
          `1. 检测到本机存在虚拟网卡/TUN（${tunList.join("、")}），它会在系统底层劫持全部流量导致换手机热点出口 IP 依然不变——请先关闭代理软件的「TUN 模式」或彻底退出 VPN/加速器，再重新双击启动`,
          "2. 如果必须开代理，请切换到冷门/独享节点，或在代理规则中将 trycloudflare.com、lhr.life、serveo.net、a.pinggy.io 设为直连（DIRECT）",
          "3. 若当前网络仍被全面拦截，可让同团网络正常的任意队友双击运行「点这个启动程序」（GM 身份与点歌控制权不受影响），或使用 --tunnel-token / --public-url 固定通道",
        ]
      : hasProxy
        ? [
            "1. 先彻底关闭代理软件 / VPN / 加速器（包括 Clash/v2rayN 的「系统代理」与「TUN 虚拟网卡模式」），再重新双击启动（开着代理时即使换手机热点，出口 IP 依然是同一个机场节点，会一直 429）",
            "2. 如果必须开代理，请切换到冷门/独享节点，或在代理规则中将 trycloudflare.com、lhr.life、serveo.net、a.pinggy.io 设为直连（DIRECT）",
            "3. 若当前网络仍受限，可让同团网络正常的任意队友双击运行「点这个启动程序」（GM 照常控制点歌），或使用免费的 Cloudflare 固定隧道 --tunnel-token <令牌> --public-url https://你的域名",
          ]
        : [
            "1. 本机未检测到代理，说明当前宽带/热点的运营商共享公网 IP 触发了 Cloudflare 429 限流：请尝试切换手机热点（或开关手机飞行模式刷新 IP）后重试，或让同团网络正常的队友代开黑框（GM 照常控制点歌）",
            "2. 如电脑装有卡巴斯基等杀毒软件拦截了备用 SSH 通道，可暂时放行系统 ssh.exe 或改用不需要 SSH 的固定通道",
            "3. 长期根治（无 429、不弹杀软、无拦截页）：使用免费的 Cloudflare 固定隧道（--tunnel-token）或自带公网地址（--public-url https://你的域名）",
          ];
    return { why, steps, limited: true };
  }

  const netBad = attempts.some((a) => a.kind === "network");
  const why = netBad
    ? "这台电脑连不上 Cloudflare 与备用公网通道（含 443 端口；多半是代理、加速器、防火墙或校园/公司网络拦截）"
    : "所有公网隧道通道均未能建立连接";
  const steps = [
    tunList.length
      ? `1. 检测到本机虚拟网卡/TUN（${tunList.join("、")}），请先关闭 TUN 模式或退出 VPN/加速器后重试`
      : hasProxy
        ? `1. 检测到本机代理（${proxyDetail.join("、")}），请先关闭代理/加速器或切换可用节点后重试`
        : "1. 关闭代理、加速器、VPN，或检查 Windows 防火墙是否放行了 cloudflared / ssh",
    "2. 换手机热点测试（测试前请先关闭电脑上的 VPN / TUN 模式 / 加速器），或让同团网络正常的队友双击启动程序（GM 照常控制点歌）",
    "3. 如有自己的公网域名/内网穿透（如 SakuraFrp / Cloudflare 固定隧道），可用 --public-url https://你的域名 直接启动",
  ];
  return { why, steps, limited: false };
}
