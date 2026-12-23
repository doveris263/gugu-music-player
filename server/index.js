// 咕咕点歌台 —— 服务端（零依赖，Node 18+）
//
//   node server/index.js [--port 8787] [--data ./data] [--admin-key xxx] [--preload "歌.mp3"]
//
// 做四件事：托管扩展页面 / 存 GM 上传的音乐并按 Range 分发 / 代理 B 站音轨 / 同步播放状态。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";

import { Store, uid, cleanRoomId, cleanFolder, buildNow, buildState } from "./rooms.js";
import { initLog, log, logError, logQuiet, recordError, isReportError, getErrorLogPath, sanitizeText } from "./log.js";
import { resolveBilibili, refreshBilibili, BILI_HEADERS } from "./bilibili.js";
import { checkForUpdate, downloadUpdate, getUpdateState, currentVersion } from "./update.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");

// ---------- 配置 ----------
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(arg("port", process.env.PORT || 8787));
const HOST = arg("host", "0.0.0.0");
const DATA_DIR = path.resolve(arg("data", process.env.DATA_DIR || path.join(ROOT, "data")));
const ADMIN_KEY = arg("admin-key", process.env.MUSIC_ADMIN_KEY || "");
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 80) * 1024 * 1024;
const PRELOAD = arg("preload", process.env.PRELOAD_FILE || "");
const VERBOSE = argv.includes("--verbose") || process.env.VERBOSE === "1";

const store = new Store(DATA_DIR);
initLog(DATA_DIR, {
  rootDir: ROOT,
  version: currentVersion(),
  meta: { port: PORT, host: HOST, needsKey: Boolean(ADMIN_KEY), preload: Boolean(PRELOAD), argv },
});

function writeFatalAndPrint(category, message, error, extra = {}) {
  console.error(message);
  if (error?.stack) console.error(error.stack);
  const p = recordError({ category, source: "server/index.js", message, error, ...extra });
  if (p) console.error(`  已生成详尽错误日志：${p}（可直接发给豆包等 AI 排查修复）`);
}

process.on("uncaughtException", (err) => {
  writeFatalAndPrint("未捕获异常", `服务端未捕获异常：${err?.message || err}`, err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  writeFatalAndPrint("未处理的 Promise 拒绝", `服务端未处理的异步错误：${err.message}`, err);
});

// ---------- MIME / 上传白名单 ----------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
};
const AUDIO = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
};
const mimeFor = (p) => MIME[path.extname(p).toLowerCase()] || "application/octet-stream";
const audioMimeFor = (p) => AUDIO[path.extname(p).toLowerCase()] || "";
const isAudio = (p) => Boolean(audioMimeFor(p));
/** 拒收文案也只从这份清单派生，不另写一份格式名字。 */
const AUDIO_LIST = Object.keys(AUDIO).map((f) => f.slice(1)).join(" / ");

/** 按文件头判断真实类型（很多人把 mp4 改名成 .aac）。 */
function sniffAudio(file) {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    const s = buf.toString("latin1");
    if (s.slice(4, 8) === "ftyp") return /m4a|mp4|iso|dash|msnv|qt/i.test(s.slice(8, 12)) ? "audio/mp4" : "";
    if (buf[0] === 0xff && (buf[1] === 0xf1 || buf[1] === 0xf9)) return "audio/aac";
    if (buf[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(buf[1])) return "audio/mpeg";
    if (s.startsWith("ID3")) return "audio/mpeg";
    if (s.startsWith("OggS")) return "audio/ogg";
    if (s.startsWith("RIFF")) return "audio/wav";
    if (s.startsWith("fLaC")) return "audio/flac";
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "audio/webm";
  } catch {}
  return "";
}

// ---------- HTTP 小工具 ----------
function cors(req, res) {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  if (origin) res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

function json(req, res, status, body) {
  if (res.writableEnded) return;
  const data = Buffer.from(JSON.stringify(body ?? {}));
  cors(req, res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
}

const text = (req, res, status, body) => {
  const data = Buffer.from(String(body), "utf8");
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": data.length });
  res.end(data);
};

const readJson = (req, limit = 512 * 1024) =>
  new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        req.resume();
        return reject(Object.assign(new Error("请求体过大"), { statusCode: 413 }));
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("JSON 解析失败"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });

const parseUrl = (req) => {
  const raw = req.url || "/";
  const i = raw.indexOf("?");
  return i === -1
    ? { pathname: raw, search: new URLSearchParams() }
    : { pathname: raw.slice(0, i), search: new URLSearchParams(raw.slice(i + 1)) };
};

function pipeFileStream(res, rs) {
  rs.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end();
    } else {
      res.destroy();
    }
  });
  res.on("close", () => {
    if (!res.writableEnded) rs.destroy();
  });
  rs.pipe(res);
}

function serveStatic(req, res, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return text(req, res, 400, "Bad path"), true;
  }
  if (rel.endsWith("/")) rel += "index.html";
  const abs = path.resolve(PUBLIC_DIR, "." + path.posix.normalize(rel));
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) return text(req, res, 403, "Forbidden"), true;

  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return serveStatic(req, res, rel.replace(/\/?$/, "/") + "index.html");

  const ext = path.extname(abs).toLowerCase();
  const noCache = [".html", ".json", ".js", ".css"].includes(ext);
  res.writeHead(200, {
    "Content-Type": mimeFor(abs),
    "Content-Length": stat.size,
    "Cache-Control": noCache ? "no-cache" : "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Private-Network": "true",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  pipeFileStream(res, fs.createReadStream(abs));
  return true;
}

/** 本地文件 + Range（拖进度条依赖）。 */
function serveFileRange(req, res, absPath, contentType) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return false;
  }
  cors(req, res);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", contentType || mimeFor(absPath));
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { "Content-Length": stat.size });
    if (req.method === "HEAD") return res.end(), true;
    pipeFileStream(res, fs.createReadStream(absPath));
    return true;
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) {
    res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
    res.end();
    return true;
  }
  let start = m[1] === "" ? stat.size - Number(m[2]) : Number(m[1]);
  let end = m[2] === "" || m[1] === "" ? stat.size - 1 : Number(m[2]);
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start > end || start >= stat.size) {
    res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
    res.end();
    return true;
  }
  end = Math.min(end, stat.size - 1);
  res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
  if (req.method === "HEAD") return res.end(), true;
  pipeFileStream(res, fs.createReadStream(absPath, { start, end }));
  return true;
}

function pipeUpstream(req, res, upstream, contentType) {
  const headers = {
    "Content-Type": contentType || upstream.headers.get("content-type") || "application/octet-stream",
    "Cache-Control": "no-store",
    "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
  };
  for (const [from, to] of [
    ["content-length", "Content-Length"],
    ["content-range", "Content-Range"],
  ]) {
    const v = upstream.headers.get(from);
    if (v) headers[to] = v;
  }
  cors(req, res);
  res.writeHead(upstream.status, headers);
  if (req.method === "HEAD" || !upstream.body) {
    res.end();
    return true;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on("error", () => res.destroy());
  // Node 18+/24 里 GET 请求的 req 'close' 会在响应发完前触发，必须监听 res 'close'
  res.on("close", () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.pipe(res);
  return true;
}

// ---------- SSE 广播 ----------
const subs = new Map(); // roomId -> Set<{res, gm}>

// 长轮询等待者：反向代理会把 SSE 缓冲住，但「会结束的普通响应」一定送得到。
// 请求挂在这儿，一有状态变化立刻回包，客户端拿到就发下一个。
const waiters = new Map(); // roomId -> Set<{res, gm, timer}>

function resolveWaiters(roomId) {
  const set = waiters.get(roomId);
  if (!set?.size) return;
  const room = store.get(roomId);
  const now = buildNow(room);
  let state = "";
  try {
    state = JSON.stringify(buildState(room));
  } catch {}
  for (const w of set) {
    try {
      clearTimeout(w.timer);
      const payload = { seq: room.playback.seq, now };
      if (w.gm && state) payload.state = JSON.parse(state);
      json(w.req, w.res, 200, payload);
    } catch {}
  }
  set.clear();
}

function publish(roomId) {
  const set = subs.get(roomId);
  if (set?.size) {
    const room = store.get(roomId);
    const nowFrame = `event: now\ndata: ${JSON.stringify(buildNow(room))}\n\n`;
    let stateFrame = "";
    try {
      stateFrame = `event: state\ndata: ${JSON.stringify(buildState(room))}\n\n`;
    } catch {}
    for (const c of set) {
      try {
        if (c.gm && stateFrame) c.res.write(stateFrame);
        c.res.write(nowFrame);
      } catch {
        set.delete(c);
      }
    }
  }
  resolveWaiters(roomId);
  scheduleAutoAdvance(roomId);
}

// 服务端按时长自动切歌：GM 关页面音乐也不会断在半路
const roomTimers = new Map();
function scheduleAutoAdvance(roomId) {
  if (roomTimers.has(roomId)) clearTimeout(roomTimers.get(roomId));
  roomTimers.delete(roomId);
  const room = store.get(roomId);
  const p = room.playback;
  if (!p.playing || !p.trackId) return;
  const track = room.playlist.find((t) => t.id === p.trackId);
  const duration = Number(track?.duration || 0);
  if (!duration) return; // 时长未知就交给 GM 客户端的 ended
  const remaining = duration - store.position(room);
  if (remaining <= 0.2) {
    // 已经播到（或越过）结尾——典型情况是把进度条拖到最后。
    // 这时候如果直接 return，就再也不会触发结尾处理：单曲循环不重复、列表也不切歌，
    // 听感上就是"一拖进度条，循环就失效了"。所以补一个很短的定时器收尾。
    const tail = setTimeout(() => {
      roomTimers.delete(roomId);
      store.apply(roomId, { type: "ended" });
      publish(roomId);
    }, 300);
    tail.unref?.();
    roomTimers.set(roomId, tail);
    return;
  }
  const timer = setTimeout(() => {
    roomTimers.delete(roomId);
    store.apply(roomId, { type: "ended" });
    publish(roomId);
  }, remaining * 1000 + 120);
  timer.unref?.();
  roomTimers.set(roomId, timer);
}

// ---------- 预置曲目 ----------
function preloadInto(roomId) {
  if (!PRELOAD) return;
  const src = path.resolve(PRELOAD);
  if (!fs.existsSync(src)) return console.warn(`[preload] 文件不存在：${src}`);
  if (store.get(roomId).playlist.length) return;

  const rawName = path.basename(src);
  if (!isAudio(rawName)) return console.warn(`[preload] 不支持的扩展名：${rawName}`);
  const id = uid(6);
  const ext = path.extname(rawName).toLowerCase();
  const dest = path.join(store.tracksDir(roomId), `${id}${ext}`);
  try {
    fs.copyFileSync(src, dest);
  } catch (err) {
    return console.warn(`[preload] 复制失败：${err.message}`);
  }
  const track = store.addTrack(roomId, {
    id,
    kind: "upload",
    title: rawName.replace(/\.[^.]+$/, ""),
    artist: "预置曲目",
    fileName: `${id}${ext}`,
    mime: sniffAudio(dest) || audioMimeFor(rawName),
    size: fs.statSync(dest).size,
    duration: 0,
  });
  store.apply(roomId, { type: "select", trackId: id });
  log(`[preload] 已为房间 ${roomId} 预置：${track.title}`);
}

// ---------- 路由 ----------
const baseUrlFor = (req) => {
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`.replace(/\/$/, "");
};

const bearer = (req, search) => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  return m ? m[1].trim() : search?.get("token") || "";
};

function guard(req, res, roomId, token) {
  const auth = store.authorize(roomId, token);
  if (!auth.ok) {
    json(req, res, auth.code || 403, { error: auth.error });
    return null;
  }
  return auth.room;
}

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const regex = new RegExp("^" + pattern.replace(/:([A-Za-z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
  routes.push({ method, regex, keys, handler });
};

route("GET", "/api/health", (req, res) =>
  json(req, res, 200, {
    ok: true,
    version: currentVersion(),
    time: Date.now(),
    needsKey: Boolean(ADMIN_KEY),
    maxUpload: MAX_UPLOAD,
    // 支持格式的唯一来源：选择器的 accept、界面文案、服务端白名单都出自它
    formats: Object.keys(AUDIO),
  })
);

route("POST", "/api/report", async (req, res) => {
  let body = {};
  try {
    body = await readJson(req, 64 * 1024);
  } catch {}
  log("[前端上报] " + JSON.stringify(body));
  if (isReportError(body?.kind, body?.detail)) {
    const detail = body.detail && typeof body.detail === "object" ? body.detail : {};
    recordError({
      category: `前端:${body.kind || "error"}`,
      source: `client:${body.client || "unknown"}`,
      message: detail.message || detail.error || detail.reason || String(body.kind || "前端错误"),
      error: detail.stack ? { message: detail.message || detail.error || String(body.kind), stack: detail.stack } : null,
      code: detail.code || detail.name || undefined,
      status: detail.status || undefined,
      route: body.href ? sanitizeText(body.href, 200) : "",
      context: { kind: body.kind, client: body.client, at: body.at, detail },
    });
  }
  cors(req, res);
  res.writeHead(204);
  res.end();
});

route("POST", "/api/rooms/:room/claim", async (req, res, p) => {
  const body = await readJson(req);
  const result = store.claim(p.room, {
    clientId: String(body.clientId || ""),
    name: String(body.name || "DM"),
    token: String(body.token || ""),
    adminKey: String(body.adminKey || ""),
    requiredKey: ADMIN_KEY,
  });
  if (!result.ok) return json(req, res, result.code || 403, { error: result.error, owner: result.owner });
  if (result.fresh) preloadInto(p.room);
  publish(p.room);
  json(req, res, 200, result);
});

route("POST", "/api/rooms/:room/release", (req, res, p, search) => {
  if (!store.release(p.room, bearer(req, search))) return json(req, res, 403, { error: "令牌无效" });
  publish(p.room);
  json(req, res, 200, { ok: true });
});

route("POST", "/api/rooms/:room/heartbeat", (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  json(req, res, 200, { ok: true });
});

route("GET", "/api/rooms/:room/now", (req, res, p) => json(req, res, 200, buildNow(store.get(p.room))));

/**
 * 长轮询：挂住请求，等状态变化再回包。
 * seq 已经不一样（客户端落后或领先）就立刻返回，否则最多等 timeout 毫秒。
 */
route("GET", "/api/rooms/:room/wait", (req, res, p, search) => {
  const room = store.get(p.room);
  const since = Number(search.get("since"));
  const timeout = Math.min(30000, Math.max(1000, Number(search.get("t")) || 25000));
  const gm = Boolean(search.get("token")) && store.authorize(p.room, search.get("token")).ok;

  const cur = room.playback.seq;
  if (!Number.isFinite(since) || cur !== since) {
    const payload = { seq: cur, now: buildNow(room) };
    if (gm) payload.state = buildState(room);
    return json(req, res, 200, payload);
  }

  const waiter = { req, res, gm, timer: null };
  if (!waiters.has(p.room)) waiters.set(p.room, new Set());
  waiters.get(p.room).add(waiter);

  const cleanup = () => {
    clearTimeout(waiter.timer);
    waiters.get(p.room)?.delete(waiter);
  };
  waiter.timer = setTimeout(() => {
    cleanup();
    // 超时就回当前状态，客户端会立刻再挂一个
    const payload = { seq: store.get(p.room).playback.seq, now: buildNow(store.get(p.room)), timeout: true };
    if (gm) payload.state = buildState(store.get(p.room));
    json(req, res, 200, payload);
  }, timeout);
  waiter.timer.unref?.();
  req.on("close", cleanup);
  res.on("close", cleanup);
});

route("GET", "/api/rooms/:room/state", (req, res, p, search) => {
  const room = guard(req, res, p.room, bearer(req, search));
  if (!room) return;
  json(req, res, 200, buildState(room));
});

route("GET", "/api/rooms/:room/events", (req, res, p, search) => {
  const gm = Boolean(search.get("token")) && store.authorize(p.room, search.get("token")).ok;
  cors(req, res);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");
  // 顶开缓冲区：部分反向代理要攒够一定字节才愿意往下游吐数据，
  // 开头先灌一段注释无关痛痒，但能让 SSE 立刻开始流动。
  res.write(": " + " ".repeat(2048) + "\n\n");

  const client = { res, gm };
  if (!subs.has(p.room)) subs.set(p.room, new Set());
  subs.get(p.room).add(client);

  const room = store.get(p.room);
  if (gm) res.write(`event: state\ndata: ${JSON.stringify(buildState(room))}\n\n`);
  res.write(`event: now\ndata: ${JSON.stringify(buildNow(room))}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepAlive);
    }
  }, 25000);
  const drop = () => {
    clearInterval(keepAlive);
    subs.get(p.room)?.delete(client);
  };
  req.on("close", drop);
  res.on("close", drop);
  res.on("error", drop);
});

route("POST", "/api/rooms/:room/command", async (req, res, p, search) => {
  const room = guard(req, res, p.room, bearer(req, search));
  if (!room) return;
  const body = await readJson(req);
  const result = store.apply(p.room, body);
  log(`  [指令] ${JSON.stringify(body).slice(0, 90)} -> ${result.ok ? "ok" : result.error}`);
  if (!result.ok) return json(req, res, 400, result);
  publish(p.room);
  // now 一并返回：面板可以直接推给后台引擎，省掉引擎再问一次服务器的往返
  json(req, res, 200, { ok: true, state: buildState(store.get(p.room)), now: buildNow(store.get(p.room)) });
});

// ---------- 分片上传 ----------
// 一次性 POST 整个文件，在隧道链路上断一次就得从头再来（玩家反馈的「偶尔网络错误」）。
// 切成 4~8MB 的片子独立重试，抖动只影响一片；服务端按偏移追加，偏移对不上就让客户端续传。
const CHUNK_MAX = 8 * 1024 * 1024;
const UPLOAD_TMP = path.join(DATA_DIR, "tmp");
fs.mkdirSync(UPLOAD_TMP, { recursive: true });
const uploads = new Map(); // uploadId -> { room, file, size, name, at }

function dropUpload(uploadId) {
  const st = uploads.get(uploadId);
  if (!st) return;
  uploads.delete(uploadId);
  fs.unlink(st.file, () => {});
}

// 半截上传最长留 2 小时，之后连文件一起清掉
setInterval(() => {
  const now = Date.now();
  for (const [id, st] of uploads) if (now - st.at > 2 * 3600e3) dropUpload(id);
}, 10 * 60e3).unref?.();

/**
 * 上传事件的留痕行（F6）：一条事件一行，四字段固定齐全 —— 房间、文件名、已收字节、耗时。
 * 已收字节写成「已收/总」；总字节未知时写 ?，不编数字。文件名里的换行抹平，守住一条一行。
 */
function logUpload(event, { room = "", name = "", received = 0, total = null, cost = null, detail = "" } = {}) {
  const recv = Number(received) || 0;
  const tot = Number.isFinite(total) ? String(total) : "?";
  const ms = Number.isFinite(cost) ? String(cost) : "?";
  const file = String(name || "-")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 160);
  log(`[upload] ${event} room=${room || "-"} file=${file} received=${recv}/${tot} cost=${ms}ms` + (detail ? ` detail=${detail}` : ""));
}

function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      // 带上已经收到的字节数：中断与超限的留痕要写「已收多少」，不然那行日志只能写个 0
      reject(Object.assign(err, { received: size }));
    };
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        fail(Object.assign(new Error("分片过大"), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
    req.on("aborted", () => fail(Object.assign(new Error("连接中断"), { statusCode: 400 })));
  });
}

// 追加一个分片；offset 必须是服务端已有的字节数，否则返回 409 + received 让客户端续上
route("POST", "/api/rooms/:room/tracks/chunk", async (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const t0 = Date.now();

  const uploadId = String(search.get("id") || "");
  if (!/^[A-Za-z0-9]{8,40}$/.test(uploadId)) return json(req, res, 400, { error: "上传标识无效" });
  const name = String(search.get("name") || "音频").slice(0, 160);
  const offset = Number(search.get("offset") || 0);
  const prev = uploads.get(uploadId);
  // 这一片本来应该传到的位置：已收字节 + 本片的 Content-Length（分块传输没这个头时就只能算作已收字节），
  // 拿它当留痕里的「总共」
  const total = offset + Math.max(0, Number(req.headers["content-length"]) || 0);
  const note = (event, received, detail) =>
    logUpload(event, { room: p.room, name, received, total, cost: Date.now() - t0, detail });

  if (!isAudio(name)) {
    note("reject-format", prev?.size || 0, "格式不支持");
    return json(req, res, 415, { error: `不支持的格式，请上传 ${AUDIO_LIST}` });
  }

  let buf;
  try {
    buf = await readBuffer(req, CHUNK_MAX);
  } catch (err) {
    // 分片读到半路断开：以前这里什么都不记，别人的机器上传失败时无从查起
    if (err.statusCode === 400) note("chunk-abort", (prev?.size || 0) + (err.received || 0), "连接中断");
    return json(req, res, err.statusCode || 400, { error: err.message });
  }
  if (!buf.length) return json(req, res, 400, { error: "空分片" });

  let st = prev;
  if (!st) {
    if (offset !== 0) {
      note("reject-expired", 0, "没有这个上传记录");
      return json(req, res, 410, { error: "上传已过期，请重新上传", expired: true });
    }
    st = { room: p.room, file: path.join(UPLOAD_TMP, `${uploadId}.part`), size: 0, name, at: Date.now() };
    uploads.set(uploadId, st);
  }
  if (st.room !== p.room) return json(req, res, 403, { error: "上传标识不属于这个房间" });
  if (offset !== st.size) return json(req, res, 409, { error: "位置不匹配", received: st.size });
  if (st.size + buf.length > MAX_UPLOAD) {
    note("reject-size", st.size, `超过 ${Math.round(MAX_UPLOAD / 1024 / 1024)}MB 上限`);
    dropUpload(uploadId);
    return json(req, res, 413, { error: `文件超过 ${Math.round(MAX_UPLOAD / 1024 / 1024)}MB` });
  }

  try {
    await fs.promises.appendFile(st.file, buf);
  } catch (err) {
    note("chunk-fail", st.size, err.message || "写入磁盘失败");
    dropUpload(uploadId);
    logError("[upload]", err);
    return json(req, res, 500, { error: "写入磁盘失败" });
  }
  st.size += buf.length;
  st.at = Date.now();
  json(req, res, 200, { ok: true, received: st.size });
});

// 收尾：把 .part 落到曲目目录并建条目
route("POST", "/api/rooms/:room/tracks/commit", async (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const t0 = Date.now();

  const uploadId = String(search.get("id") || "");
  const st = uploads.get(uploadId);
  if (!st || st.room !== p.room) {
    logUpload("reject-expired", {
      room: p.room,
      name: String(search.get("name") || "-"),
      received: 0,
      cost: Date.now() - t0,
      detail: "没有这个上传记录",
    });
    return json(req, res, 410, { error: "上传已过期，请重新上传", expired: true });
  }

  const rawName = String(search.get("name") || st.name || "音频").slice(0, 160);
  const note = (event, detail) =>
    logUpload(event, { room: p.room, name: rawName, received: st.size, total: st.size, cost: Date.now() - t0, detail });
  if (!isAudio(rawName)) {
    note("reject-format", "格式不支持");
    dropUpload(uploadId);
    return json(req, res, 415, { error: `不支持的格式，请上传 ${AUDIO_LIST}` });
  }
  if (!st.size) {
    dropUpload(uploadId);
    return json(req, res, 400, { error: "空文件" });
  }

  const id = uid(6);
  const ext = path.extname(rawName).toLowerCase();
  const dest = path.join(store.tracksDir(p.room), `${id}${ext}`);
  try {
    await fs.promises.rename(st.file, dest);
  } catch (err) {
    note("commit-fail", err.message || "写入磁盘失败");
    logError("[upload]", err);
    dropUpload(uploadId);
    return json(req, res, 500, { error: "写入磁盘失败" });
  }
  uploads.delete(uploadId);

  const track = store.addTrack(p.room, {
    id,
    kind: "upload",
    title: rawName.replace(/\.[^.]+$/, "").slice(0, 120),
    artist: "本地文件",
    fileName: `${id}${ext}`,
    mime: sniffAudio(dest) || audioMimeFor(rawName),
    size: st.size,
    duration: Number(search.get("duration")) || 0,
    folder: cleanFolder(search.get("folder") || ""),
  });
  log(`  [上传] ${rawName} ${(st.size / 1024 / 1024).toFixed(1)}MB`);
  publish(p.room);
  json(req, res, 200, { ok: true, track });
});

// 上传本地音乐（原始字节流，避免 multipart）
route("POST", "/api/rooms/:room/tracks", (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const t0 = Date.now();

  const rawName = String(search.get("name") || "音频").slice(0, 160);
  if (!isAudio(rawName)) {
    logUpload("reject-format", { room: p.room, name: rawName, received: 0, cost: Date.now() - t0, detail: "格式不支持" });
    return json(req, res, 415, { error: `不支持的格式，请上传 ${AUDIO_LIST}` });
  }
  const duration = Number(search.get("duration")) || 0;
  const ext = path.extname(rawName).toLowerCase();
  const id = uid(6);
  const fileName = `${id}${ext}`;
  const dest = path.join(store.tracksDir(p.room), fileName);
  const out = fs.createWriteStream(dest);

  let size = 0;
  let failed = false;
  let finished = false;
  let shouldDelete = false;
  const started = Date.now();
  req.on("aborted", () => {
    if (failed) return;
    shouldDelete = true;
    out.destroy();
    log(
      `  [上传中断] ${rawName} 已收 ${(size / 1024 / 1024).toFixed(1)}MB，` +
        `用时 ${((Date.now() - started) / 1000).toFixed(0)}s`
    );
  });
  req.on("close", () => {
    if (!req.complete && !finished && !failed) {
      shouldDelete = true;
      out.destroy();
    }
  });
  out.on("close", () => {
    if (shouldDelete) fs.unlink(dest, () => {});
  });
  const fail = (code, msg, err = null) => {
    if (failed) return;
    failed = true;
    shouldDelete = true;
    try {
      req.unpipe(out);
    } catch {}
    try {
      req.resume();
    } catch {}
    out.destroy();
    if (code >= 500 || code === 413) {
      recordError({
        category: "上传音频",
        source: "server/index.js",
        message: msg,
        error: err,
        status: code,
        route: `POST /api/rooms/${p.room}/tracks`,
        context: { rawName, size, maxUpload: MAX_UPLOAD },
      });
    }
    json(req, res, code, { error: msg });
  };

  req.on("data", (c) => {
    if (failed) return;
    size += c.length;
    if (size > MAX_UPLOAD) fail(413, `文件超过 ${Math.round(MAX_UPLOAD / 1024 / 1024)}MB`);
  });
  out.on("error", (err) => fail(500, "写入磁盘失败", err));
  req.pipe(out);

  out.on("finish", () => {
    if (failed) return;
    if (!size) return fail(400, "空文件");
    finished = true;
    const track = store.addTrack(p.room, {
      id,
      kind: "upload",
      title: rawName.replace(/\.[^.]+$/, "").slice(0, 120),
      artist: "本地文件",
      fileName,
      mime: sniffAudio(dest) || audioMimeFor(rawName),
      size,
      duration,
      folder: cleanFolder(search.get("folder") || ""),
    });
    publish(p.room);
    json(req, res, 200, { ok: true, track });
  });
});

route("GET", "/api/update", async (req, res) => {
  json(req, res, 200, getUpdateState());
});

route("POST", "/api/update/check", async (req, res) => {
  const r = await checkForUpdate();
  json(req, res, 200, r);
});

route("POST", "/api/update/download", async (req, res) => {
  try {
    const r = await downloadUpdate((m) => log("  [更新] " + m));
    json(req, res, 200, r);
  } catch (err) {
    json(req, res, 200, { ok: false, error: String(err.message || err) });
  }
});

route("POST", "/api/update/auto", async (req, res) => {
  const { enabled } = await readJson(req);
  const { setAutoUpdate } = await import("./update.js");
  json(req, res, 200, { ok: true, autoUpdate: setAutoUpdate(Boolean(enabled)) });
});

route("POST", "/api/rooms/:room/tracks/bilibili", async (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const { url, folder } = await readJson(req);
  if (!url) return json(req, res, 400, { error: "请提供 B 站链接" });
  try {
    const track = store.addTrack(p.room, { ...(await resolveBilibili(url)), folder: cleanFolder(folder || "") });
    publish(p.room);
    json(req, res, 200, { ok: true, track });
  } catch (err) {
    const status = err.statusCode || 502;
    recordError({
      category: "B站解析",
      source: "server/bilibili.js",
      message: err.message || "解析失败",
      error: err,
      status,
      route: `POST /api/rooms/${p.room}/tracks/bilibili`,
      context: { url, bodyPreview: err.bodyPreview },
    });
    json(req, res, status, { error: err.message || "解析失败" });
  }
});

// 任意音频直链：不解析、不下载，原样存进歌单，播放时由 /audio 连到源站转发。
// 与 B 站的区别：这里没有「重新解析」这一步 —— 源站删了文件或换了地址，就是失效，没有补救。
function urlTrackFrom(rawUrl, title) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw Object.assign(new Error("这不是一个有效的链接"), { statusCode: 400 });
  }
  if (!/^https?:$/.test(u.protocol)) {
    throw Object.assign(new Error("只支持 http / https 链接"), { statusCode: 400 });
  }
  const base = decodeURIComponent(u.pathname.split("/").pop() || "");
  if (/\.m3u8$/i.test(base)) {
    throw Object.assign(new Error("不支持 m3u8 播放列表，请用单个音频文件的直链"), { statusCode: 400 });
  }
  const ext = (/\.([^.]+)$/.exec(base) || [])[0]?.toLowerCase() || "";
  if (ext && !AUDIO[ext]) {
    throw Object.assign(new Error(`这个链接不是支持的音频格式（${AUDIO_LIST}）`), { statusCode: 400 });
  }
  return {
    kind: "url",
    url: u.toString(),
    srcUrl: u.toString(),
    title: String(title || base.replace(/\.[^.]+$/, "") || u.hostname).slice(0, 120),
    artist: u.hostname,
    mime: ext ? audioMimeFor(base) : "",
    duration: 0,
  };
}

route("POST", "/api/rooms/:room/tracks/url", async (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const { url, folder, title } = await readJson(req);
  if (!url) return json(req, res, 400, { error: "请提供音频链接" });
  try {
    const track = store.addTrack(p.room, { ...urlTrackFrom(url, title), folder: cleanFolder(folder || "") });
    publish(p.room);
    json(req, res, 200, { ok: true, track });
  } catch (err) {
    json(req, res, err.statusCode || 502, { error: err.message || "链接不可用" });
  }
});

// ---------- 歌单表格：导出 / 导入（仅 GM） ----------
// 本地曲目在表里记的是服务端自己的存储名 —— 浏览器从来拿不到用户的原始磁盘路径，
// 而音频文件本来就存在 data/tracks/<房间>/ 下，所以「不换电脑、不重新上传」也能还原。
const CSV_HEAD = ["序号", "曲名", "歌手", "分类", "类型", "链接", "时长", "文件标识"];

const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** 极简 CSV 解析：引号包裹、引号内逗号/换行、"" 转义。Excel 另存为「CSV UTF-8」即可。 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r") continue;
    else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

/** 把表格字节解成文本：BOM 优先，否则先试严格 UTF-8，失败再按 GB18030 解。
    Excel 在中文 Windows 上默认另存的「CSV（逗号分隔）」就是 GBK，
    按 UTF-8 硬读会把表头读成乱码，服务端就认不出「曲名」「类型」两列。 */
function decodeCsvBytes(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("gb18030").decode(buf);
  }
}

route("GET", "/api/rooms/:room/export", (req, res, p, search) => {
  const room = guard(req, res, p.room, bearer(req, search));
  if (!room) return;
  const rows = [CSV_HEAD];
  room.playlist.forEach((t, i) => {
    const bili = t.kind === "bilibili";
    const isUrl = t.kind === "url";
    rows.push([
      i + 1,
      t.title || "",
      t.artist || "",
      t.folder || "",
      bili ? "B站" : isUrl ? "URL" : "本地",
      bili
        ? `https://www.bilibili.com/video/${t.bvid || ""}${Number(t.page) > 1 ? `?p=${Number(t.page)}` : ""}`
        : isUrl
          ? t.url || t.srcUrl || ""
          : t.fileName || "",
      Math.round(Number(t.duration) || 0),
      bili ? `${t.bvid || ""}#${t.cid || ""}` : isUrl ? t.url || t.srcUrl || "" : t.fileName || "",
    ]);
  });
  const buf = Buffer.from("\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n", "utf8");
  const name = `gugu-playlist-${p.room}-${new Date().toISOString().slice(0, 10)}.csv`;
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Length": buf.length,
    "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  res.end(buf);
});

route("POST", "/api/rooms/:room/import", async (req, res, p, search) => {
  const room = guard(req, res, p.room, bearer(req, search));
  if (!room) return;
  let body = null;
  try {
    body = await readJson(req, 8 * 1024 * 1024);
  } catch {
    body = null;
  }
  // 前端传的是原始字节（base64），编码在这里判：BOM → UTF-8 → GB18030
  let csv = "";
  if (body && typeof body.csvBase64 === "string" && body.csvBase64) {
    try {
      csv = decodeCsvBytes(Buffer.from(body.csvBase64, "base64"));
    } catch {
      return json(req, res, 400, { error: "表格内容读不出来：编码无法识别，请另存为「CSV UTF-8」再试" });
    }
  } else if (body && typeof body.csv === "string") {
    csv = body.csv;
  }
  if (!csv.trim()) return json(req, res, 400, { error: "没有收到表格内容" });

  const rows = parseCsv(csv);
  if (rows.length < 2) return json(req, res, 400, { error: "表格里没有数据行" });
  const head = rows[0].map((h) => String(h).trim());
  // 表头容错：别的工具导出的表常写「歌名」「类别」「地址」，认下来免得用户手动改表头
  const colAny = (...names) => {
    for (const n of names) {
      const i = head.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const cTitle = colAny("曲名", "歌名", "歌曲名", "名称", "标题");
  const cType = colAny("类型", "类别", "格式");
  if (cTitle < 0 || cType < 0) {
    return json(req, res, 400, {
      error: `表格缺列：至少要「曲名」和「类型」。当前表头读到的是：${head.join(" / ") || "（空）"}`,
    });
  }
  const cArtist = colAny("歌手", "作者", "艺人");
  const cFolder = colAny("分类", "文件夹", "歌单");
  const cLink = colAny("链接", "地址", "url", "URL");
  const cDur = colAny("时长", "长度");
  const cKey = colAny("文件标识", "文件名", "标识");

  // 导入改成「任务 + 轮询」。以前是一条 NDJSON 长连接，一面处理一面往下推：
  // 中间任何一层代理缓冲、或者连接被提前关掉，前端就直接 Failed to fetch，进度停在原地。
  // 现在 POST 立刻回一个 jobId，前端每 250ms 拉一次快照，网络再差也不会挂着等。
  const job = {
    id: uid(),
    room: p.room,
    total: rows.length - 1,
    done: 0,
    added: 0,
    skipped: 0,
    failed: 0,
    line: 0,
    title: "",
    finished: false,
    at: Date.now(),
    details: { skipped: [], failed: [] },
  };
  for (const [k, v] of importJobs) if (job.at - v.at > 5 * 60_000) importJobs.delete(k);
  importJobs.set(job.id, job);

  json(req, res, 200, { jobId: job.id, total: job.total });

  // 响应已经发出去了，下面这段在后台接着跑，进度写进 job 等前端来拉
  void runImportJob(job, p.room, rows, { cTitle, cType, cArtist, cFolder, cLink, cDur, cKey });
});

/** 正在跑的导入任务：jobId -> 快照。前端轮询这张表，5 分钟后自动清掉。 */
const importJobs = new Map();

async function runImportJob(job, roomId, rows, cols) {
  const { cTitle, cType, cArtist, cFolder, cLink, cDur, cKey } = cols;
  const pick = (r, i) => (i >= 0 && r[i] !== undefined ? String(r[i]).trim() : "");
  const room = store.get(roomId);
  if (!room) {
    job.finished = true;
    return;
  }

  // 判断「重复」的身份：本地按服务端存储名，B 站按 bvid + cid（改曲名不影响判断）
  const haveLocal = new Set(
    room.playlist.filter((t) => t.kind === "upload" && t.fileName).map((t) => t.fileName)
  );
  const haveBili = new Set(
    room.playlist.filter((t) => t.kind === "bilibili").map((t) => `${t.bvid || ""}#${t.cid || ""}`)
  );
  const haveUrl = new Set(
    room.playlist.filter((t) => t.kind === "url").map((t) => t.url || t.srcUrl || "")
  );

  const added = [];
  const skipped = [];
  const failed = [];

  // 表里写了目标房间没有的分类时，旧行为是 addTrack 里静默清空（folder 不在 room.folders 就去掉），
  // 结果是导入报「新增 28 首」而分类全丢，没人会发现。这里按表新建分类，并把名单回给前端。
  const createdFolders = [];
  const folderFor = (raw) => {
    const name = cleanFolder(raw);
    if (!name) return "";
    if (!room.folders.includes(name)) {
      room.folders.push(name);
      createdFolders.push(name);
    }
    return name;
  };

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const title = pick(r, cTitle);
    const line = i + 1;
    const nA = added.length,
      nS = skipped.length;
    // 类型列只当提示，真正的判据是「链接长什么样」：
    // 有的表格在这一列写的是文件格式（mp3 / flac），照字面分类会把直链误判成缺文件的本地曲目。
    const label = pick(r, cType).toLowerCase();
    const keyRaw = pick(r, cKey);
    const linkRaw = pick(r, cLink);
    const httpish = /^https?:\/\//i.test(linkRaw) || /^https?:\/\//i.test(keyRaw);
    const biliish =
      /bilibili\.com|b23\.tv/i.test(linkRaw) ||
      /bilibili\.com|b23\.tv/i.test(keyRaw) ||
      /^BV[0-9A-Za-z]+$/i.test(String(keyRaw).split("#")[0] || "");
    const kind =
      /站|bilibili|b23/.test(label) || biliish
        ? "bilibili"
        : /url|直链|链接|http/.test(label) || httpish
          ? "url"
          : "local";
    try {
      if (kind === "url") {
        // 通用直链：表里「链接」列就是地址本身，导入时不用重新解析，只做格式校验
        const link = pick(r, cLink) || pick(r, cKey);
        if (!link) {
          failed.push({ line, title, reason: "URL 行缺少链接" });
          continue;
        }
        let made = null;
        try {
          made = urlTrackFrom(link, title);
        } catch (err) {
          failed.push({ line, title, reason: err.message });
          continue;
        }
        if (haveUrl.has(made.url)) {
          skipped.push({ line, title: title || made.title });
          continue;
        }
        added.push(
          store.addTrack(roomId, {
            ...made,
            artist: pick(r, cArtist) || made.artist,
            duration: Number(pick(r, cDur)) || 0,
            folder: folderFor(pick(r, cFolder)),
          })
        );
        haveUrl.add(made.url);
      } else if (kind === "bilibili") {
        const key = String(keyRaw || "");
        const cidHint = key.includes("#") ? key.split("#")[1].trim() : "";
        const link = linkRaw || `https://www.bilibili.com/video/${key.split("#")[0]}`;
        if (!/bilibili|b23/.test(link)) {
          failed.push({ line, title, reason: "B 站行缺少可用链接" });
          continue;
        }
        // 用表格里的 cid 反查分P：链接里只有视频号，照它解析会还原成第 1P
        const parsed = await resolveBilibili(link, { cidHint });
        const biliKey = `${parsed.bvid || ""}#${parsed.cid || ""}`;
        if (haveBili.has(biliKey)) {
          skipped.push({ line, title: parsed.title });
          continue;
        }
        added.push(store.addTrack(roomId, { ...parsed, folder: folderFor(pick(r, cFolder)) }));
        haveBili.add(biliKey);
      } else {
        const raw = pick(r, cKey) || pick(r, cLink);
        const fileName = path.basename(String(raw || ""));
        if (!fileName) {
          failed.push({ line, title, reason: "本地行缺少文件标识" });
          continue;
        }
        if (!isAudio(fileName)) {
          failed.push({ line, title, reason: `不是支持的音频格式（${AUDIO_LIST}）` });
          continue;
        }
        if (haveLocal.has(fileName)) {
          skipped.push({ line, title: title || fileName });
          continue;
        }
        const abs = path.join(store.tracksDir(roomId), fileName);
        let size = 0;
        try {
          size = (await fs.promises.stat(abs)).size;
        } catch {
          size = 0;
        }
        if (!size) {
          failed.push({ line, title, reason: "服务端找不到这个音频文件（可能已被删除）" });
          continue;
        }
        added.push(
          store.addTrack(roomId, {
            kind: "upload",
            title: (title || fileName.replace(/\.[^.]+$/, "")).slice(0, 120),
            artist: pick(r, cArtist) || "本地文件",
            fileName,
            mime: audioMimeFor(fileName),
            size,
            duration: Number(pick(r, cDur)) || 0,
            folder: folderFor(pick(r, cFolder)),
          })
        );
        haveLocal.add(fileName);
      }
    } catch (err) {
      failed.push({ line, title, reason: err.message || "解析失败" });
    } finally {
      // continue 也会走到这里，所以每一行恰好推进一步进度
      job.done = i;
      job.line = line;
      job.title =
        (added.length > nA ? added.at(-1).title : skipped.length > nS ? skipped.at(-1).title : title) ||
        title;
      job.added = added.length;
      job.skipped = skipped.length;
      job.failed = failed.length;
      job.at = Date.now();
    }
  }

  if (added.length) publish(roomId);
  if (createdFolders.length) store.save(roomId);
  job.details = { skipped, failed, createdFolders };
  job.finished = true;
  job.at = Date.now();
}

route("GET", "/api/rooms/:room/import/:job", (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  const job = importJobs.get(p.job);
  if (!job || job.room !== p.room) return json(req, res, 404, { error: "导入任务不存在或已过期" });
  json(req, res, 200, {
    total: job.total,
    done: job.done,
    added: job.added,
    skipped: job.skipped,
    failed: job.failed,
    line: job.line,
    title: job.title,
    finished: job.finished,
    details: job.finished ? job.details : undefined,
  });
});

route("DELETE", "/api/rooms/:room/tracks/:id", (req, res, p, search) => {
  if (!guard(req, res, p.room, bearer(req, search))) return;
  if (!store.removeTrack(p.room, p.id)) return json(req, res, 404, { error: "曲目不存在" });
  publish(p.room);
  json(req, res, 200, { ok: true });
});

// 音频分发：玩家也要能取到当前曲目，所以不做鉴权（id 是随机串）
const audioHandler = async (req, res, p) => {
  const track = store.getTrack(p.room, p.id);
  if (!track) return json(req, res, 404, { error: "曲目不存在" });
  if (track.kind === "upload") {
    const abs = path.join(store.tracksDir(p.room), track.fileName || "");
    if (!serveFileRange(req, res, abs, track.mime)) json(req, res, 404, { error: "文件已丢失" });
    return;
  }
  return proxyRemote(req, res, p.room, track);
};
route("GET", "/audio/:room/:id", audioHandler);
route("HEAD", "/audio/:room/:id", audioHandler);

async function proxyRemote(req, res, roomId, track, retried = false) {
  if (track.kind === "bilibili" && (!track.srcUrl || (track.expiresAt && track.expiresAt - 60_000 < Date.now()))) {
    try {
      Object.assign(track, await refreshBilibili(track));
      store.save(roomId);
    } catch (err) {
      recordError({
        category: "B站代理",
        source: "server/index.js",
        message: `B 站音轨刷新失败：${err.message}`,
        error: err,
        status: 502,
        route: `GET /audio/${roomId}/${track.id}`,
        context: { bvid: track.bvid, cid: track.cid, hasOldSrc: Boolean(track.srcUrl) },
      });
      if (!track.srcUrl) return json(req, res, 502, { error: `B 站音轨失效：${err.message}` });
    }
  }

  const headers = { "Accept-Encoding": "identity" };
  Object.assign(headers, track.kind === "bilibili" ? BILI_HEADERS : { "User-Agent": BILI_HEADERS["User-Agent"] });
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  const tUp = Date.now();
  const ac = new AbortController();
  const headerTimer = setTimeout(() => ac.abort(new Error("上游音频响应超时")), 20000);
  const onPrematureClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", onPrematureClose);
  try {
    upstream = await fetch(track.srcUrl, { headers, redirect: "follow", signal: ac.signal });
    clearTimeout(headerTimer);
    res.off("close", onPrematureClose);
  } catch (err) {
    clearTimeout(headerTimer);
    res.off("close", onPrematureClose);
    if (res.writableEnded || res.destroyed) return;
    recordError({
      category: "音频代理",
      source: "server/index.js",
      message: `上游音频不可用：${err.message}`,
      error: err,
      status: 502,
      route: `GET /audio/${roomId}/${track.id}`,
      context: { kind: track.kind, bvid: track.bvid },
    });
    return json(req, res, 502, { error: `上游音频不可用：${err.message}` });
  }

  if ([403, 470].includes(upstream.status) && track.kind === "bilibili" && !retried) {
    try {
      Object.assign(track, await refreshBilibili(track));
      store.save(roomId);
      return proxyRemote(req, res, roomId, track, true);
    } catch (err) {
      recordError({
        category: "B站代理",
        source: "server/index.js",
        message: `B 站音轨 403/470 重试刷新失败：${err.message}`,
        error: err,
        status: upstream.status,
        route: `GET /audio/${roomId}/${track.id}`,
        context: { bvid: track.bvid, cid: track.cid },
      });
    }
  }
  if (upstream.status >= 400) {
    recordError({
      category: "音频代理",
      source: "server/index.js",
      message: `音频源返回 ${upstream.status}`,
      status: upstream.status,
      route: `GET /audio/${roomId}/${track.id}`,
      context: { kind: track.kind, bvid: track.bvid, retried },
    });
    return json(req, res, upstream.status, { error: `音频源返回 ${upstream.status}` });
  }

  const upMs = Date.now() - tUp;
  if (upMs > 700) log(`  [音频] ${track.kind} 上游响应 ${upMs}ms（${track.title || ""}）`);
  pipeUpstream(req, res, upstream, track.mime && track.mime !== "video/mp4" ? track.mime : "audio/mp4");
}

// ---------- 启动 ----------
function logRequest(req, res, pathname, t0) {
  const interesting =
    res.statusCode >= 400 ||
    pathname === "/" ||
    pathname === "/manifest.json" ||
    pathname.startsWith("/js/") ||
    pathname.startsWith("/api/") && !pathname.endsWith("/events");
  if (!interesting) return;
  const line = `${new Date().toLocaleTimeString("zh-CN", { hour12: false })}  ${req.method} ${pathname} -> ${res.statusCode} ${Date.now() - t0}ms`;
  // 默认只写日志文件，终端只留「安装地址 + 装法」；需要看实时请求用 --verbose
  if (VERBOSE) log(line);
  else logQuiet(line);
}

const server = http.createServer(async (req, res) => {
  const { pathname, search } = parseUrl(req);
  const t0 = Date.now();
  res.on("finish", () => logRequest(req, res, pathname, t0));

  if (req.method === "OPTIONS") {
    cors(req, res);
    res.writeHead(204);
    return res.end();
  }

  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      try {
        r.keys.forEach((k, i) => {
          params[k] = decodeURIComponent(m[i + 1]);
        });
      } catch {
        return json(req, res, 400, { error: "请求路径无效" });
      }
      if (params.room) {
        params.room = cleanRoomId(params.room);
        if (!params.room) return json(req, res, 400, { error: "房间号无效" });
      }
      return await r.handler(req, res, params, search);
    }
    if ((req.method === "GET" || req.method === "HEAD") && serveStatic(req, res, pathname === "/" ? "/index.html" : pathname)) return;
    json(req, res, 404, { error: "Not found" });
  } catch (err) {
    const status = err.statusCode || 500;
    console.error("[server]", err);
    logQuiet(`[错误] ${req.method} ${pathname} -> ${status}: ${err.message || err}`);
    recordError({
      category: "接口异常",
      source: "server/index.js",
      message: err.message || "服务器错误",
      error: err,
      status,
      route: `${req.method} ${pathname}`,
    });
    json(req, res, status, { error: err.message || "服务器错误" });
  }
});

// 慢链路上传一个大文件可能要几分钟，Node 18+ 默认 requestTimeout=300s 会在中途把连接掐掉
server.requestTimeout = 0;
server.headersTimeout = 60000;

/**
 * 启动时的恢复工作：
 *   1. 重新挂上自动切歌的定时器（否则重启时正在播的歌永远不会自动切下一首）
 *   2. 清掉歌单里已经不存在的音频文件（data/ 不能只增不减）
 * 只处理 JSON 能正常解析的房间；解析失败的一律跳过，绝不删文件。
 */
function restoreRooms() {
  let files = [];
  try {
    files = fs.readdirSync(store.roomsDir).filter((f) => f.endsWith(".json"));
  } catch {
    return { rooms: 0, resumed: 0, removed: 0 };
  }

  let resumed = 0;
  let removed = 0;
  const now = Date.now();

  for (const f of files) {
    const roomId = cleanRoomId(f.replace(/\.json$/, ""));
    if (!roomId || roomId !== f.replace(/\.json$/, "")) continue;

    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(store.roomsDir, f), "utf8").replace(/^\uFEFF/, ""));
    } catch {
      continue; // 存档坏了就跳过，不碰它的音频
    }

    // ---- 清理孤儿音频 ----
    try {
      const dir = store.tracksDir(roomId);
      const keep = new Set((raw.playlist || []).map((t) => t.fileName).filter(Boolean));
      for (const name of fs.readdirSync(dir)) {
        if (keep.has(name)) continue;
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        // 最近 10 分钟内动过的文件可能正在上传/预置，跳过
        if (now - st.mtimeMs < 10 * 60 * 1000) continue;
        fs.unlinkSync(p);
        removed += 1;
      }
    } catch {}

    // ---- 恢复自动切歌 ----
    const p = raw.playback;
    if (p?.playing && p?.trackId) {
      try {
        scheduleAutoAdvance(roomId);
        resumed += 1;
      } catch {}
    }
  }
  return { rooms: files.length, resumed, removed };
}

server.on("error", (err) => {
  // 端口被占用时不要让 Node 抛未处理的 error 事件（会打出一大段堆栈），
  // 给一句能看懂的提示后干净退出，由启动脚本负责收尾。
  if (err && err.code === "EADDRINUSE") {
    logError(`端口 ${PORT} 已被占用：可能是上一次的窗口还开着，或别的程序占用了它。`);
    log("  换个端口再试：在命令行里运行  点这个启动程序.bat --port 9000");
    log(`  已生成详尽错误日志：${getErrorLogPath()}（可直接发给豆包等 AI 排查修复）`);
    process.exit(2);
  }
  logError(`服务启动失败：${err && err.message ? err.message : err}`, err);
  log(`  已生成详尽错误日志：${getErrorLogPath()}（可直接发给豆包等 AI 排查修复）`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  // 启动横幅默认不打印：真正要看的只有「安装地址」，由 setup 脚本负责显示。
  // 需要排查时用 --verbose 或 VERBOSE=1 打开这些细节。
  const r = restoreRooms();

  // 标题和分隔线始终保留，其它细节只在 --verbose 时打印
  log("");
  log("  咕咕点歌台 已启动");
  log("  --------------------------------------------------");

  if (VERBOSE) {
    const shown = HOST === "0.0.0.0" ? "localhost" : HOST;
    log(`  监听地址     : http://${shown}:${PORT}`);
    log(`  数据目录     : ${DATA_DIR}`);
    if (ADMIN_KEY) log("  主持密钥     : 已启用");
    if (PRELOAD) log(`  预置曲目     : ${PRELOAD}`);
    if (r.rooms) {
      log(`  恢复房间     : ${r.rooms} 个（${r.resumed} 个正在播放，已恢复自动切歌）`);
      if (r.removed) log(`  清理孤儿文件 : ${r.removed} 个`);
    }
    log("");
  } else if (r.removed) {
    // 清理属于异常情况，即使安静模式也要留一行
    log(`  已清理 ${r.removed} 个失效的音频文件`);
  }
  log("");
});

// 优雅退出：先关掉挂着的 SSE 与长轮询，客户端能立刻重连，不用等超时
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  for (const set of subs.values()) {
    for (const c of set) {
      try {
        c.res.end();
      } catch {}
    }
  }
  subs.clear();
  for (const set of waiters.values()) {
    for (const w of set) {
      try {
        clearTimeout(w.timer);
        w.res.end();
      } catch {}
    }
  }
  waiters.clear();
  for (const t of roomTimers.values()) {
    try {
      clearTimeout(t);
    } catch {}
  }
  roomTimers.clear();

  server.close(() => process.exit(0));
  const force = setTimeout(() => process.exit(0), 1500);
  force.unref?.();
}

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, shutdown);
