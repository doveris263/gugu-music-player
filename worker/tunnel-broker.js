// 咕咕点歌台（GuGu Music Player）专属动态公网隧道发号机（Cloudflare Worker）
//
// 作用：
//   为每个启动咕咕点歌台的用户动态分配一个单级子域名（gugu-xxxxxxxx.<BASE_DOMAIN>）
//   与专属 Cloudflare Named Tunnel Token，流量直连「用户电脑 ↔ Cloudflare ↔ 玩家」，
//   完全不经过维护者电脑，彻底免疫 TryCloudflare 429 与第三方隧道拦截页。
//
// 安全与隔离硬约束：
//   1. 严格仅管理以 TUNNEL_PREFIX（默认 "gugu-"）开头且匹配 ^gugu-[a-f0-9]{8}$ 的隧道与 DNS，
//      绝不会读取、修改或删除维护者的其他隧道（如 gemini-bridge / bridge.<BASE_DOMAIN>）。
//   2. Ingress 强制写死 http://127.0.0.1:<port>（端口限制 1024..65535），杜绝开放代理滥用。
//   3. 单级子域名（gugu-xxxxxxxx.<BASE_DOMAIN>），确保 Cloudflare 免费通用 SSL 证书自动覆盖。
//   4. 释放接口采用无状态 HMAC-SHA256 releaseKey 校验（常量时间比对），无需 KV/数据库。
//   5. 默认保留用户专属隧道 30 天（装一次后重启仍沿用同一地址，不用重新粘贴）；
//      Cron 定时任务每小时自动回收超期离线隧道与孤儿 DNS 记录，并在逼近 850 条软上限时
//      按「最久未使用（LRU）」自动淘汰旧的离线 gugu-* 隧道，留出 150 条安全余量。
//   6. 不下发 CORS * 头（客户端为 Node.js 桌面端），防止跨站网页脚本滥用发号接口。
//
// 必须配置的 Cloudflare Secrets（严禁写入源码或仓库）：
//   - CF_ACCOUNT_ID    Cloudflare 账户 ID
//   - CF_ZONE_ID       域名所在 Zone ID
//   - CF_API_TOKEN     最小权限 API Token（仅需 Account:Cloudflare Tunnel:Edit + Zone:DNS:Edit）
//   - RELEASE_SECRET   （可选）用于签名 releaseKey 的随机密钥；未设置时回退使用 CF_API_TOKEN

const CF_API = "https://api.cloudflare.com/client/v4";

function getConfig(env = {}) {
  const baseDomain = String(env.BASE_DOMAIN || "253668345.xyz").trim().toLowerCase();
  const prefix = String(env.TUNNEL_PREFIX || "gugu-").trim().toLowerCase();
  const maxTunnels = Math.max(10, Math.min(950, Number(env.MAX_TUNNELS || 850)));
  const maxPerIpPerHour = Math.max(1, Math.min(120, Number(env.MAX_PER_IP_PER_HOUR || 50)));
  const cleanupMaxAgeHours = Math.max(1, Math.min(2160, Number(env.CLEANUP_MAX_AGE_HOURS || 720)));
  return { baseDomain, prefix, maxTunnels, maxPerIpPerHour, cleanupMaxAgeHours };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isManagedTunnelName(name, prefix = "gugu-") {
  const re = new RegExp(`^${escapeRe(prefix)}[a-f0-9]{8}$`);
  return re.test(String(name || ""));
}

export function isManagedDnsName(hostname, baseDomain, prefix = "gugu-") {
  const re = new RegExp(`^${escapeRe(prefix)}[a-f0-9]{8}\\.${escapeRe(baseDomain)}$`, "i");
  return re.test(String(hostname || ""));
}

function randomHex(bytes = 4) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

export async function signReleaseKey(secret, tunnelId, hostname) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${tunnelId}:${String(hostname || "").toLowerCase()}`)
  );
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyReleaseKey(secret, tunnelId, hostname, provided) {
  if (!secret || !tunnelId || !hostname || !provided) return false;
  const expected = await signReleaseKey(secret, tunnelId, hostname);
  return timingSafeEqualStr(expected, String(provided).trim());
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function cfFetch(env, path, init = {}) {
  const res = await fetch(`${CF_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    const detail = data?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare API 失败 (${path}): ${detail}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function listAllTunnels(env) {
  const all = [];
  for (let page = 1; page <= 12; page++) {
    const data = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel?is_deleted=false&per_page=100&page=${page}`);
    const batch = Array.isArray(data.result) ? data.result : [];
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function listManagedDnsRecords(env, cfg) {
  const out = [];
  for (let page = 1; page <= 12; page++) {
    const data = await cfFetch(env, `/zones/${env.CF_ZONE_ID}/dns_records?type=CNAME&per_page=100&page=${page}`);
    const batch = Array.isArray(data.result) ? data.result : [];
    for (const r of batch) {
      if (isManagedDnsName(r.name, cfg.baseDomain, cfg.prefix) && String(r.content || "").endsWith(".cfargotunnel.com")) {
        out.push(r);
      }
    }
    if (batch.length < 100) break;
  }
  return out;
}

async function deleteDnsByHostname(env, cfg, hostname) {
  if (!isManagedDnsName(hostname, cfg.baseDomain, cfg.prefix)) return 0;
  const data = await cfFetch(env, `/zones/${env.CF_ZONE_ID}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`);
  let deleted = 0;
  for (const r of data.result || []) {
    if (isManagedDnsName(r.name, cfg.baseDomain, cfg.prefix)) {
      await cfFetch(env, `/zones/${env.CF_ZONE_ID}/dns_records/${r.id}`, { method: "DELETE" });
      deleted++;
    }
  }
  return deleted;
}

async function deleteTunnelSafe(env, cfg, tunnelId, tunnelName) {
  if (!isManagedTunnelName(tunnelName, cfg.prefix)) return false;
  await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}`, { method: "DELETE" });
  return true;
}

export async function cleanupStaleTunnels(env, { targetMax = 0 } = {}) {
  const cfg = getConfig(env);
  const cutoffMs = Date.now() - cfg.cleanupMaxAgeHours * 60 * 60 * 1000;
  const tunnels = await listAllTunnels(env);
  const managed = tunnels.filter((t) => isManagedTunnelName(t.name, cfg.prefix));
  const liveIds = new Set();
  const offlineCandidates = [];
  let deletedTunnels = 0;
  let deletedDns = 0;

  for (const t of managed) {
    const createdAt = Date.parse(t.created_at || "") || 0;
    const inactiveAt = Date.parse(t.conns_inactive_at || t.connections_inactive_at || "") || createdAt;
    const activeConns = Array.isArray(t.connections) ? t.connections.length : 0;
    const isOffline = t.status !== "healthy" && activeConns === 0;
    const isStale = isOffline && createdAt > 0 && inactiveAt < cutoffMs;
    if (isStale) {
      const hostname = `${t.name}.${cfg.baseDomain}`;
      try {
        deletedDns += await deleteDnsByHostname(env, cfg, hostname);
      } catch {}
      try {
        if (await deleteTunnelSafe(env, cfg, t.id, t.name)) deletedTunnels++;
      } catch {}
    } else {
      liveIds.add(t.id);
      if (isOffline) offlineCandidates.push({ t, lastActive: inactiveAt });
    }
  }

  // 若逼近上限（如 850 条），按 LRU（最久未在线）淘汰离线隧道，留出缓冲余量
  let remaining = managed.length - deletedTunnels;
  if (targetMax > 0 && remaining > targetMax && offlineCandidates.length > 0) {
    offlineCandidates.sort((a, b) => a.lastActive - b.lastActive);
    for (const { t } of offlineCandidates) {
      if (remaining <= targetMax) break;
      const hostname = `${t.name}.${cfg.baseDomain}`;
      try {
        deletedDns += await deleteDnsByHostname(env, cfg, hostname);
      } catch {}
      try {
        if (await deleteTunnelSafe(env, cfg, t.id, t.name)) {
          deletedTunnels++;
          remaining--;
          liveIds.delete(t.id);
        }
      } catch {}
    }
  }

  // 清理孤儿 DNS（记录还在但对应隧道已不存在）
  const dnsRecords = await listManagedDnsRecords(env, cfg);
  for (const r of dnsRecords) {
    const tid = String(r.content || "").replace(/\.cfargotunnel\.com$/i, "");
    if (!liveIds.has(tid)) {
      try {
        await cfFetch(env, `/zones/${env.CF_ZONE_ID}/dns_records/${r.id}`, { method: "DELETE" });
        deletedDns++;
      } catch {}
    }
  }

  return { checked: managed.length, deletedTunnels, deletedDns, remaining };
}

// 轻量按 IP 限流（基于 Cloudflare Cache API，无需绑定 KV；同一边缘节点生效）
async function checkRateLimit(request, maxPerHour) {
  if (typeof caches === "undefined" || !caches.default) return true;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const bucket = Math.floor(Date.now() / (60 * 60 * 1000));
  const key = new Request(`https://ratelimit.local/ip/${encodeURIComponent(ip)}/b/${bucket}`);
  try {
    const prev = await caches.default.match(key);
    const count = prev ? Number(await prev.text()) || 0 : 0;
    if (count >= maxPerHour) return false;
    await caches.default.put(
      key,
      new Response(String(count + 1), {
        headers: { "Cache-Control": "max-age=3600" },
      })
    );
  } catch {}
  return true;
}

async function tryReuseLease(env, cfg, body, port) {
  const tunnelId = String(body.tunnelId || "").trim();
  const hostname = String(body.hostname || "").trim().toLowerCase();
  const releaseKey = String(body.releaseKey || "").trim();
  if (!tunnelId || !hostname || !releaseKey) return null;
  if (!/^[a-f0-9-]{36}$/i.test(tunnelId)) return null;
  if (!isManagedDnsName(hostname, cfg.baseDomain, cfg.prefix)) return null;

  const secret = env.RELEASE_SECRET || env.CF_API_TOKEN;
  const ok = await verifyReleaseKey(secret, tunnelId, hostname, releaseKey);
  if (!ok) return null;

  try {
    const info = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}`);
    const remote = info.result;
    if (!remote || remote.deleted_at) return null;
    const remoteName = String(remote.name || "");
    if (!isManagedTunnelName(remoteName, cfg.prefix)) return null;
    if (`${remoteName}.${cfg.baseDomain}`.toLowerCase() !== hostname) return null;

    // 同步更新本地端口（防止用户换了端口后旧地址失效）
    await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`, {
      method: "PUT",
      body: JSON.stringify({
        config: {
          ingress: [
            { hostname, service: `http://127.0.0.1:${port}` },
            { service: `http://127.0.0.1:${port}` },
          ],
        },
      }),
    });

    const tokenRes = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/token`);
    const token = tokenRes.result || "";
    if (!token) return null;

    return {
      ok: true,
      reused: true,
      url: `https://${hostname}`,
      hostname,
      tunnelId,
      token,
      releaseKey,
      expiresHint: `长期保留（离线超过 ${Math.round(cfg.cleanupMaxAgeHours / 24)} 天或名额将满时自动淘汰）`,
    };
  } catch {
    return null;
  }
}

async function handleLease(request, env) {
  const cfg = getConfig(env);
  if (!env.CF_ACCOUNT_ID || !env.CF_ZONE_ID || !env.CF_API_TOKEN) {
    return jsonResp({ ok: false, error: "发号机尚未完成密钥配置" }, 503);
  }

  let body = {};
  try {
    body = await request.json();
  } catch {}
  const port = Number(body.port ?? 8787);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return jsonResp({ ok: false, error: "无效端口（需为 1024-65535 的整数）" }, 400);
  }

  // 优先复用用户上次保存的专属地址（HMAC 校验通过且远端隧道仍在，免新占名额）
  const reused = await tryReuseLease(env, cfg, body, port);
  if (reused) {
    return jsonResp(reused, 200);
  }

  const allowed = await checkRateLimit(request, cfg.maxPerIpPerHour);
  if (!allowed) {
    return jsonResp({ ok: false, error: "请求过于频繁，请稍后再试（每小时最多申请有限条通道）" }, 429);
  }

  // 检查容量上限，如逼近上限先按 LRU 自动回收最久未在线的离线隧道
  let all = await listAllTunnels(env);
  let managedCount = all.filter((t) => isManagedTunnelName(t.name, cfg.prefix)).length;
  if (managedCount >= cfg.maxTunnels) {
    const cleaned = await cleanupStaleTunnels(env, { targetMax: Math.max(10, cfg.maxTunnels - 20) });
    managedCount = cleaned.remaining;
    if (managedCount >= cfg.maxTunnels) {
      return jsonResp({ ok: false, error: "专属隧道名额暂满，请稍后再试" }, 503);
    }
  }

  const name = `${cfg.prefix}${randomHex(4)}`;
  const hostname = `${name}.${cfg.baseDomain}`;
  let tunnelId = "";
  let dnsCreated = false;

  try {
    const created = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel`, {
      method: "POST",
      body: JSON.stringify({ name, config_src: "cloudflare" }),
    });
    tunnelId = created.result?.id || "";
    if (!tunnelId) throw new Error("未返回 Tunnel ID");

    // 写死只允许转发到用户本机 127.0.0.1:<port>
    await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`, {
      method: "PUT",
      body: JSON.stringify({
        config: {
          ingress: [
            { hostname, service: `http://127.0.0.1:${port}` },
            { service: `http://127.0.0.1:${port}` },
          ],
        },
      }),
    });

    const tokenRes = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/token`);
    const token = tokenRes.result || "";
    if (!token) throw new Error("未返回 Tunnel Token");

    await cfFetch(env, `/zones/${env.CF_ZONE_ID}/dns_records`, {
      method: "POST",
      body: JSON.stringify({
        type: "CNAME",
        name: hostname,
        content: `${tunnelId}.cfargotunnel.com`,
        proxied: true,
        ttl: 1,
      }),
    });
    dnsCreated = true;

    const secret = env.RELEASE_SECRET || env.CF_API_TOKEN;
    const releaseKey = await signReleaseKey(secret, tunnelId, hostname);

    return jsonResp(
      {
        ok: true,
        reused: false,
        url: `https://${hostname}`,
        hostname,
        tunnelId,
        token,
        releaseKey,
        expiresHint: `长期保留（离线超过 ${Math.round(cfg.cleanupMaxAgeHours / 24)} 天或名额将满时自动淘汰）`,
      },
      201
    );
  } catch (err) {
    // 任一步骤失败立即回滚，避免留下半成品占用名额
    if (dnsCreated) {
      await deleteDnsByHostname(env, cfg, hostname).catch(() => {});
    }
    if (tunnelId) {
      await deleteTunnelSafe(env, cfg, tunnelId, name).catch(() => {});
    }
    return jsonResp({ ok: false, error: err?.message || "创建专属隧道失败" }, 502);
  }
}

async function handleRelease(request, env, tunnelId) {
  const cfg = getConfig(env);
  if (!/^[a-f0-9-]{36}$/i.test(String(tunnelId || ""))) {
    return jsonResp({ ok: false, error: "无效 Tunnel ID" }, 400);
  }
  const url = new URL(request.url);
  let releaseKey = request.headers.get("X-Release-Key") || "";
  if (!releaseKey) {
    const auth = request.headers.get("Authorization") || "";
    if (auth.startsWith("Bearer ")) releaseKey = auth.slice(7).trim();
  }
  let hostname = url.searchParams.get("hostname") || "";
  if ((!releaseKey || !hostname) && request.headers.get("Content-Type")?.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    if (!releaseKey && body.releaseKey) releaseKey = String(body.releaseKey);
    if (!hostname && body.hostname) hostname = String(body.hostname);
  }
  if (!isManagedDnsName(hostname, cfg.baseDomain, cfg.prefix)) {
    return jsonResp({ ok: false, error: "不允许释放非托管子域名" }, 403);
  }

  const secret = env.RELEASE_SECRET || env.CF_API_TOKEN;
  const ok = await verifyReleaseKey(secret, tunnelId, hostname, releaseKey);
  if (!ok) {
    return jsonResp({ ok: false, error: "释放密钥无效" }, 403);
  }

  // 二次校验远端隧道名称确实属于 gugu-* 前缀
  const info = await cfFetch(env, `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}`);
  const remoteName = info.result?.name || "";
  if (!isManagedTunnelName(remoteName, cfg.prefix) || `${remoteName}.${cfg.baseDomain}`.toLowerCase() !== hostname.toLowerCase()) {
    return jsonResp({ ok: false, error: "隧道标识不匹配，拒绝删除" }, 403);
  }

  await deleteDnsByHostname(env, cfg, hostname).catch(() => {});
  await deleteTunnelSafe(env, cfg, tunnelId, remoteName);
  return jsonResp({ ok: true, deleted: true });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return jsonResp({ ok: false, error: "Method Not Allowed" }, 405);
    }
    const url = new URL(request.url);
    const cfg = getConfig(env);

    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      return jsonResp({
        ok: true,
        service: "gugu-tunnel-broker",
        baseDomain: cfg.baseDomain,
        prefix: cfg.prefix,
        maxTunnels: cfg.maxTunnels,
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/lease") {
      return handleLease(request, env);
    }
    const delMatch = /^\/v1\/lease\/([a-f0-9-]{36})$/i.exec(url.pathname);
    if (request.method === "DELETE" && delMatch) {
      return handleRelease(request, env, delMatch[1]);
    }
    return jsonResp({ ok: false, error: "Not Found" }, 404);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      cleanupStaleTunnels(env)
        .then((res) => console.log("cleanup:", JSON.stringify(res)))
        .catch((err) => console.error("cleanup failed:", err?.message || err))
    );
  },
};
