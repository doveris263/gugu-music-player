// 日志与错误报告：
//   1. 同时打到控制台和 data/server.log（常规日志）
//   2. 只要出现错误，就自动生成 / 更新「错误日志.md」（含环境、堆栈、上下文、时间线），
//      并自动脱敏令牌、密钥、Windows 用户名，方便用户直接发给豆包等 AI 排查修复。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_BYTES = 5 * 1024 * 1024; // server.log 超过 5MB 滚成 .old
const MAX_ERRORS = 120; // errors.jsonl 最多保留 120 条
const MAX_TIMELINE = 50; // 错误日志里附带最近 50 条时间线
const MD_DISPLAY_ERRORS = 40; // 错误日志.md 展示最近 40 条详情
const TUNNEL_HOST = "try" + "cloudflare" + ".com";
const TUNNEL_RE = new RegExp(`https:\\/\\/[a-z0-9-]+\\.${TUNNEL_HOST.replace(/\./g, "\\.")}`, "gi");
const BACKUP_TUNNEL_RE = /https:\/\/[a-z0-9.-]+\.(lhr\.life|serveo\.net|serveousercontent\.com|pinggy\.link|pinggy\.io)/gi;

let stream = null;
let written = 0;
let filePath = "";
let dataDirPath = "";
let errorsJsonlPath = "";
let errorLogPath = "";
let meta = {
  version: "1.2.3",
  port: null,
  host: "",
  needsKey: false,
  preload: false,
  argv: [],
};
const timeline = [];

function pad(n, w = 2) {
  return String(n).padStart(w, "0");
}

function stamp(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fullStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${stamp(d)}`;
}

// ---------- 脱敏 ----------
export function sanitizeText(input, maxLen = 4000) {
  let s = String(input ?? "");
  // 去掉 ANSI 颜色码
  s = s.replace(/\x1b\[[0-9;]*m/g, "");
  // Bearer token
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<REDACTED>");
  // URL 参数里的 token / adminKey / key / secret
  s = s.replace(/([?&](?:token|adminKey|admin_key|key|secret)=)[^&#\s"'`]+/gi, "$1<REDACTED>");
  // 命令行参数 --admin-key / --tunnel-token xxx 或 =xxx
  s = s.replace(/(--(?:admin-key|tunnel-token)[=\s]+)("[^"]*"|'[^']*'|\S+)/gi, "$1<REDACTED>");
  // JSON / 键值对里的敏感字段
  s = s.replace(
    /("(?:token|adminKey|admin_key|tunnelToken|releaseKey|brokerToken|authorization|cookie|set-cookie|password|secret)"\s*:\s*")([^"]+)(")/gi,
    "$1<REDACTED>$3"
  );
  // 本机用户名（Windows / macOS / Linux）
  s = s.replace(/([A-Za-z]:\\+Users\\+)([^\\/\s"'`:]+)/gi, "$1<USER>");
  s = s.replace(/(\/Users\/)([^/\s"'`:]+)/g, "$1<USER>");
  s = s.replace(/(\/home\/)([^/\s"'`:]+)/g, "$1<USER>");
  // 公网临时隧道域名（防止误公开当前地址）
  s = s.replace(TUNNEL_RE, `https://<TUNNEL>.${TUNNEL_HOST}`);
  s = s.replace(BACKUP_TUNNEL_RE, "https://<TUNNEL>.$1");
  if (s.length > maxLen) s = s.slice(0, maxLen) + `\n...（已截断，原长 ${s.length} 字符）`;
  return s;
}

const SENSITIVE_KEY = /^(token|adminkey|admin_key|tunneltoken|releasekey|brokertoken|authorization|cookie|set-cookie|password|secret)$/i;

export function sanitizeData(val, depth = 0, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return sanitizeText(val, 2000);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (val instanceof Error) {
    return {
      name: val.name,
      message: sanitizeText(val.message, 1000),
      code: val.code,
      statusCode: val.statusCode,
      stack: sanitizeText(val.stack || "", 4000),
    };
  }
  if (depth >= 5) return "[层级过深，已省略]";
  if (typeof val !== "object") return String(val);
  if (seen.has(val)) return "[循环引用]";
  seen.add(val);
  if (Array.isArray(val)) return val.slice(0, 30).map((x) => sanitizeData(x, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(val).slice(0, 40)) {
    out[k] = SENSITIVE_KEY.test(k) ? "<REDACTED>" : sanitizeData(v, depth + 1, seen);
  }
  return out;
}

function safe(v) {
  try {
    return typeof v === "object" ? JSON.stringify(sanitizeData(v)) : String(v);
  } catch {
    return String(v);
  }
}

function pushTimeline(line) {
  timeline.push(sanitizeText(line, 500));
  if (timeline.length > MAX_TIMELINE) timeline.splice(0, timeline.length - MAX_TIMELINE);
}

// ---------- 常见错误诊断提示 ----------
function guessHint(entry) {
  const hay = `${entry.category || ""} ${entry.message || ""} ${entry.code || ""} ${entry.route || ""} ${
    typeof entry.context === "string" ? entry.context : JSON.stringify(entry.context || "")
  }`;
  if (/EADDRINUSE|已被占用/.test(hay)) {
    return "端口已被占用：通常是上一次的窗口没关，或别的程序占用了端口。关掉旧窗口，或运行 `点这个启动程序.bat --port 9000`。";
  }
  if (/ENOENT/.test(hay)) {
    return "找不到文件或目录：检查安装包是否解压完整（不要直接在压缩包里双击运行），或音频文件是否被移动/删除。";
  }
  if (/EBUSY|EPERM|EACCES/.test(hay)) {
    return "文件被占用或权限不足：检查杀毒软件、播放器或网盘同步是否锁住了文件，或换到桌面等有写权限的目录。";
  }
  if (/大会员|付费|没有可用音轨/.test(hay)) {
    return "目标 B 站视频可能是付费、大会员或版权限定视频，无法匿名提取音轨；请换免费公开视频或上传本地音频。";
  }
  if (/WBI|bilibili|-403|-352|B 站接口|风控|短链接解析失败/i.test(hay)) {
    return "B 站解析或代理失败：可能是 B 站接口风控（-403/-352）、WBI 签名校验变化或直链过期；可重点排查 `server/bilibili.js` 与 `server/index.js` 的 `proxyRemote`。";
  }
  if (/NotAllowedError|audio-blocked/i.test(hay)) {
    return "浏览器拦截了自动播放：需要用户在插件面板里点一次「开启声音」按钮（属浏览器安全策略）。";
  }
  if (/audio-error/i.test(hay)) {
    const code = Number(entry.context?.code || entry.code || 0);
    if (code === 2) return "音频加载网络错误（code=2）：检查服务端窗口是否还在运行、公网隧道是否断开。";
    if (code === 3) return "音频解码错误（code=3）：文件可能损坏或编码不受浏览器支持（可转码为 MP3/M4A）。";
    if (code === 4) return "音频源不可用或格式不支持（code=4）：检查 `/audio/:room/:id` 返回的 Content-Type、状态码或 B 站直链是否已过期。";
    return "前端 `<audio>` 播放出错：检查网络连通性、服务端 `/audio/` 响应头与音频文件编码。";
  }
  if (/audio-stall/i.test(hay)) {
    return "播放卡顿 / 缓冲不足：通常与 Cloudflare 隧道延迟或上行带宽有关，可检查网络或尝试降低音频码率。";
  }
  if (/\b429\b|rate.?limit|quick tunnel provisioning failed|Tunnelstore/i.test(hay)) {
    return "Cloudflare 免费临时隧道触发 429 限流：最常见原因是本机开着代理/VPN/Clash TUN 模式/加速器（导致换手机热点出口 IP 仍是同一共享节点），或运营商 CGNAT 共享 IP 被限流。请先彻底关闭代理与 TUN 后重试，程序也支持自动降级到备用通道（localhost.run / serveo.net[22+443] / pinggy.io[443]），或让同团队友代开黑框，或使用 `--public-url` / `--tunnel-token` 彻底告别 429。";
  }
  if (/cloudflared|隧道|tunnel|GitHub/i.test(hay)) {
    return "公网隧道下载或建连失败：国内网络常连不上 GitHub/Cloudflare，可检查代理或手动将 `cloudflared.exe` 放入 `.bin/` 或 `runtime/`，或改用 `--tunnel localhost.run` / `--public-url`。";
  }
  if (/主持密钥|需要主持密钥|admin.?key/i.test(hay)) {
    return "服务端启用了主持密钥（`--admin-key`），请在插件界面的密钥输入框填写一致的密钥，或去掉启动参数重试。";
  }
  if (/主持在活动|423/.test(hay)) {
    return "房间已有其他 GM 正在控制（心跳 90 秒内有效）。等待对方关页面 90 秒后接管，或让对方点「让出控制权」。";
  }
  if (/sse-error|sync-error|longpoll-failed|sse-buffered/i.test(hay)) {
    return "实时同步流异常（常见于反向代理或隧道缓冲 SSE）：插件会自动切换长轮询/轮询；若仍断连，检查隧道与 `/api/rooms/:room/wait`。";
  }
  if (/JSON|SyntaxError/i.test(hay)) {
    return "JSON 解析失败：上游接口可能返回了 HTML 错误页或风控页面（非 JSON），检查 HTTP 状态码与原始响应。";
  }
  if (/ReferenceError|TypeError|Unhandled|unhandledrejection|js-error|boot-error/i.test(hay)) {
    return "程序代码异常：请直接结合下方错误堆栈、文件名与行号定位问题。";
  }
  return "";
}

// ---------- 初始化与配置 ----------
export function initLog(dataDir, opts = {}) {
  dataDirPath = path.resolve(dataDir);
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : "";
  errorsJsonlPath = path.join(dataDirPath, "errors.jsonl");
  if (opts.errorLogPath) {
    errorLogPath = path.resolve(opts.errorLogPath);
  } else if (rootDir && dataDirPath === path.join(rootDir, "data")) {
    // 默认运行模式：把「错误日志.md」直接放在启动脚本旁边，方便用户一眼看到
    errorLogPath = path.join(rootDir, "错误日志.md");
  } else {
    // 自定义数据目录（或单元测试临时目录）：放进 dataDir，避免污染项目根目录
    errorLogPath = path.join(dataDirPath, "错误日志.md");
  }
  if (opts.version) meta.version = opts.version;
  if (opts.meta) updateLogMeta(opts.meta);

  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
    filePath = path.join(dataDirPath, "server.log");
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_BYTES) {
      fs.renameSync(filePath, path.join(dataDirPath, "server.old.log"));
    }
    stream = fs.createWriteStream(filePath, { flags: "a" });
    stream.on("error", () => {
      stream = null;
    });
  } catch {
    stream = null;
  }
}

export function updateLogMeta(patch = {}) {
  meta = {
    ...meta,
    ...patch,
    argv: patch.argv ? patch.argv.map((a) => sanitizeText(a, 200)) : meta.argv,
  };
}

export function getErrorLogPath() {
  return errorLogPath || path.join(process.cwd(), "错误日志.md");
}

// ---------- 常规日志 ----------
function write(line) {
  if (!stream) return;
  try {
    stream.write(line + "\n");
    written += line.length;
    if (written > MAX_BYTES) {
      written = 0;
      stream.end();
      try {
        fs.renameSync(filePath, path.join(path.dirname(filePath), "server.old.log"));
      } catch {}
      stream = fs.createWriteStream(filePath, { flags: "a" });
    }
  } catch {
    stream = null;
  }
}

export function log(...args) {
  const text = args.map((a) => (typeof a === "string" ? a : safe(a))).join(" ");
  console.log(text);
  const line = /^\d\d:\d\d:\d\d /.test(text) ? text : `${stamp()}  ${text}`;
  write(line);
  pushTimeline(line);
}

export function logQuiet(...args) {
  const text = args.map((a) => (typeof a === "string" ? a : safe(a))).join(" ");
  const line = /^\d\d:\d\d:\d\d /.test(text) ? text : `${stamp()}  ${text}`;
  write(line);
  pushTimeline(line);
}

export function logError(...args) {
  const text = args.map((a) => (typeof a === "string" ? a : safe(a))).join(" ");
  console.error(...args);
  const line = `${stamp()}  [错误] ${text}`;
  write(line);
  pushTimeline(line);

  // 自动沉淀进 错误日志.md
  const errObj = args.find((a) => a instanceof Error) || null;
  recordError({
    category: "服务端错误",
    source: "server",
    message: errObj ? errObj.message || text : text,
    error: errObj,
    code: errObj?.code || errObj?.statusCode || undefined,
    context: errObj && text !== errObj.message ? { logText: text } : undefined,
  });
}

// ---------- 错误日志.md 读写 ----------
function readExistingErrors() {
  if (!errorsJsonlPath || !fs.existsSync(errorsJsonlPath)) return [];
  try {
    const raw = fs.readFileSync(errorsJsonlPath, "utf8");
    const list = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        list.push(JSON.parse(line));
      } catch {}
    }
    return list;
  } catch {
    return [];
  }
}

function renderMarkdown(errors) {
  const counts = new Map();
  for (const e of errors) {
    const key = e.category || "未分类";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const summary = [...counts.entries()].map(([k, v]) => `\`${k}\` ${v} 次`).join("、") || "无";
  const shown = errors.slice(-MD_DISPLAY_ERRORS).reverse(); // 最新的排最前，方便 AI 第一眼看到
  const now = new Date();
  const safeDataDir = sanitizeText(dataDirPath || "./data");

  const lines = [
    "# 咕咕点歌台 · 错误日志",
    "",
    "> 本文件在程序出现错误时自动生成或更新。可以直接把本文件（可连同同目录的 `排错助手.md`）发送给 **豆包** 或其他 AI 排查修复。",
    "> 已自动对控制令牌（token）、主持密钥（adminKey）、本机用户名及临时隧道域名做脱敏处理。",
    "",
    "## 给豆包 / AI 的排查说明",
    "",
    "这是一个 **Owlbear Rodeo（OBR）房间音乐插件「咕咕点歌台」**（零依赖 Node.js 18+ 后端 + 原生 ESM 前端 + 可选 cloudflared 隧道）。",
    "",
    "核心文件职责：",
    "- `点这个启动程序.bat` / `scripts/setup.mjs` / `scripts/tunnel.mjs`：启动入口、环境检查、端口冲突提示、代理检测与多通道公网隧道",
    "- `server/index.js`：HTTP 路由、静态资源、Range 音频分发、分片上传、音频直链、歌单表格导入导出、B 站代理、SSE / 长轮询、`/api/report` 上报",
    "- `server/update.js`：GitHub Releases 自动更新检查与下载",
    "- `server/rooms.js`：房间状态、主持权（90s 心跳）、歌单与分类、时间锚点同步、JSON 落盘",
    "- `server/bilibili.js`：B 站链接解析、WBI 签名与音轨地址刷新",
    "- `server/log.js`：常规日志与本文件（`错误日志.md`）生成及脱敏",
    "- `public/index.html` / `public/app.js`：浮窗界面（DM 控制台与玩家视图）",
    "- `public/background.html` / `public/background.js` / `public/engine.js`：音频引擎、时间轴纠偏与断线降级",
    "- `public/lib.js`：API 封装、BroadcastChannel 总线、OBR SDK 初始化与握手消息回放",
    "",
    "请结合下方「运行环境」「详细错误记录（最新在前）」「最近诊断与请求时间线」定位根因，说明可能原因，并给出具体到文件和行号的修复方案。",
    "",
    "---",
    "",
    "## 运行环境",
    "",
    `- **版本**：v${meta.version || "1.2.3"}`,
    `- **最后更新时间**：${fullStamp(now)}（${now.toISOString()}）`,
    `- **操作系统 / 架构**：${os.platform()} ${os.arch()}（${os.release()}）`,
    `- **Node.js 版本**：${process.version}`,
    `- **监听配置**：\`${meta.host || "0.0.0.0"}:${meta.port ?? "未启动"}\`（主持密钥：${meta.needsKey ? "已启用" : "未启用"}，预置曲目：${meta.preload ? "是" : "否"}）`,
    `- **启动参数**：\`${sanitizeText((meta.argv || []).join(" ")) || "(默认)"}\``,
    `- **数据目录**：\`${safeDataDir}\``,
    `- **累计错误数**：${errors.length} 条（下方展示最近 ${shown.length} 条，按时间从新到旧排列）`,
    `- **错误分类汇总**：${summary}`,
    "",
    "---",
    "",
    "## 详细错误记录",
    "",
  ];

  shown.forEach((e, idx) => {
    const num = errors.length - idx;
    lines.push(`### #${num} [${e.time || "未知时间"}] 【${e.category || "错误"}】${sanitizeText(e.message || "未知错误", 300).replace(/\r?\n/g, " ")}`);
    lines.push(`- **来源**：\`${e.source || "unknown"}\``);
    if (e.status !== undefined && e.status !== null && e.status !== "") lines.push(`- **HTTP 状态**：\`${e.status}\``);
    if (e.code !== undefined && e.code !== null && e.code !== "") lines.push(`- **错误码**：\`${sanitizeText(e.code, 80)}\``);
    if (e.route) lines.push(`- **路由 / 位置**：\`${sanitizeText(e.route, 200)}\``);
    if (e.hint) lines.push(`- **自动诊断提示**：${e.hint}`);
    if (e.context && (typeof e.context !== "object" || Object.keys(e.context).length)) {
      lines.push("- **上下文详情**：");
      lines.push("  ```json");
      const jsonText = JSON.stringify(sanitizeData(e.context), null, 2);
      for (const jl of jsonText.split("\n")) lines.push("  " + jl);
      lines.push("  ```");
    }
    if (e.stack) {
      lines.push("- **错误堆栈**：");
      lines.push("  ```text");
      for (const sl of sanitizeText(e.stack, 4000).split("\n")) lines.push("  " + sl);
      lines.push("  ```");
    }
    lines.push("");
  });

  lines.push("---");
  lines.push("");
  lines.push("## 最近诊断与请求时间线（最多 50 条）");
  lines.push("");
  if (timeline.length) {
    lines.push("```text");
    for (const t of timeline) lines.push(t);
    lines.push("```");
  } else {
    lines.push("（本次运行暂无额外时间线记录）");
  }

  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## 说明");
  lines.push("");
  lines.push("- 如同时存在 `data/server.log`，也可以一并提供以补充更早的历史记录。");
  lines.push("- 本文件已在 `.gitignore` 中忽略；如问题已修复，直接删除 `错误日志.md` 即可，下次再出错会自动重新生成。");
  lines.push("");
  return lines.join("\n");
}

export function recordError({
  category = "运行时错误",
  source = "server",
  message = "",
  error = null,
  code = undefined,
  status = undefined,
  route = "",
  context = undefined,
  hint = "",
} = {}) {
  if (!errorLogPath) {
    // 兜底：若 initLog 尚未调用（如极早期异常）
    const fallbackData = path.join(process.cwd(), "data");
    initLog(fallbackData, { rootDir: process.cwd() });
  }

  try {
    const errMsg = message || error?.message || String(error || "未知错误");
    const entry = {
      time: fullStamp(),
      iso: new Date().toISOString(),
      category: String(category),
      source: String(source),
      message: sanitizeText(errMsg, 1000),
      code: code ?? error?.code ?? undefined,
      status: status ?? error?.statusCode ?? undefined,
      route: route ? sanitizeText(route, 200) : undefined,
      context: context !== undefined ? sanitizeData(context) : undefined,
      stack: error?.stack ? sanitizeText(error.stack, 4000) : undefined,
    };
    entry.hint = hint || guessHint(entry) || undefined;

    const existing = readExistingErrors();
    existing.push(entry);
    const trimmed = existing.slice(-MAX_ERRORS);

    if (dataDirPath) {
      fs.mkdirSync(dataDirPath, { recursive: true });
      fs.writeFileSync(errorsJsonlPath, trimmed.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    }

    fs.mkdirSync(path.dirname(errorLogPath), { recursive: true });
    const md = renderMarkdown(trimmed);
    const tmp = `${errorLogPath}.tmp`;
    try {
      fs.writeFileSync(tmp, md, "utf8");
      fs.renameSync(tmp, errorLogPath);
    } catch {
      fs.writeFileSync(errorLogPath, md, "utf8");
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
    return errorLogPath;
  } catch {
    return "";
  }
}

/** 将前端上报的 kind 判断是否属于需要写入 错误日志.md 的错误/告警。 */
export function isReportError(kind, detail) {
  const k = String(kind || "");
  if (/(^|-)(error|fail|blocked|stall|rejection)$/.test(k)) return true;
  if (k === "folder-move" && detail && detail.ok === false) return true;
  if ((k === "sync-fallback" || k === "sync-longpoll") && detail?.reason === "longpoll-failed") return true;
  return false;
}
