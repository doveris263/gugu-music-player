// 服务端端到端自检：在进程内拉起服务器，跑真实 HTTP 流程。
// 运行：node tools/selftest.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8799;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "bard-test-"));
process.env.PORT = String(PORT);
process.env.DATA_DIR = DATA;

const BASE = `http://127.0.0.1:${PORT}`;
const ROOM = "testroom1";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    const r = fn();
    // 异步回调会"先返回 Promise"，断言其实没跑就记为通过——这里直接拦住
    if (r && typeof r.then === "function") throw new Error("check 回调不能是 async：请先 await 取值，再同步断言");
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail++;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
};

/** 静音 WAV 素材。 */
function wav(seconds = 1, rate = 8000) {
  const n = seconds * rate;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  return b;
}

const json = async (res) => ({ status: res.status, body: await res.json().catch(() => null) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.chdir(ROOT);
await import(pathToFileURL(path.join(ROOT, "server/index.js")).href);
await sleep(400);

console.log("\n[1] 基础");
const health = await json(await fetch(`${BASE}/api/health`));
check("health 正常且带服务器时间", () => {
  assert.equal(health.status, 200);
  assert.ok(Math.abs(health.body.time - Date.now()) < 5000);
});

const manifest = await json(await fetch(`${BASE}/manifest.json`));
check("manifest 可被 OBR 读取", () => {
  assert.equal(manifest.body.manifest_version, 1);
  // 用 OBR 规范的根相对路径（以 / 开头），避免 OBR 直接拼接 origin + path 产生带尾点的 https://域名./... 畸形 URL
  assert.equal(manifest.body.action.popover, "/");
  assert.equal(manifest.body.background_url, "/background.html");
  assert.equal(manifest.body.icon, "/icon.png");
  // 边栏按钮用单色简化版（OBR 会对它做单色遮罩）
  assert.equal(manifest.body.action.icon, "/icon-action.svg");
  assert.ok(fs.existsSync(path.join(ROOT, "public/icon.png")));
  assert.ok(manifest.body.name.length <= 45);
  assert.equal(manifest.body.author, "鸽翅");
});

check("前端资源没有根路径引用（GitHub Pages 子路径可用）", () => {
  for (const f of ["public/index.html", "public/background.html"]) {
    const html = fs.readFileSync(path.join(ROOT, f), "utf8");
    const bad = [...html.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(bad, [], `${f} 里还有：${bad.join(", ")}`);
  }
});

check("部署配置 config.js 存在", () => {
  assert.ok(fs.existsSync(path.join(ROOT, "public/config.js")));
});

console.log("\n[2] SDK 依赖必须本地化（OBR 里 404 的根因）");
const sdkSrc = fs.readFileSync(path.join(ROOT, "public/sdk/obr.js"), "utf8");
check("SDK 里没有 /npm/ 绝对路径依赖", () => {
  const abs = [...sdkSrc.matchAll(/from\s*["'](\/npm\/[^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual(abs, [], `仍有：${abs.join(", ")}`);
});
check("SDK 依赖文件齐全", () => {
  for (const f of ["uuid-9.0.1.js", "immer-10.1.1.js", "js-base64-3.7.7.js"]) {
    assert.ok(fs.existsSync(path.join(ROOT, "public/sdk/vendor", f)), `缺 ${f}`);
  }
});

console.log("\n[3] 主持权");
const gm = await json(
  await fetch(`${BASE}/api/rooms/${ROOM}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: "gm-1", name: "地下城主" }),
  })
);
check("GM 能取得控制权", () => {
  assert.equal(gm.status, 200);
  assert.ok(gm.body.token.length > 20);
});
const gmToken = gm.body.token;

const second = await json(
  await fetch(`${BASE}/api/rooms/${ROOM}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: "gm-2", name: "另一个GM" }),
  })
);
check("主持在线时别人抢不走（423）", () => assert.equal(second.status, 423));

const noToken = await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`));
check("无令牌读完整歌单被拒（403）", () => assert.equal(noToken.status, 403));

console.log("\n[4] 上传与分发");
const wavBuf = wav(1);
const up = await json(
  await fetch(`${BASE}/api/rooms/${ROOM}/tracks?name=${encodeURIComponent("测试曲目.wav")}&duration=1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${gmToken}` },
    body: wavBuf,
  })
);
check("上传本地音频成功", () => {
  assert.equal(up.status, 200);
  assert.equal(up.body.track.title, "测试曲目");
  assert.equal(up.body.track.size, wavBuf.length);
});
const trackId = up.body.track.id;

const anonUp = await fetch(`${BASE}/api/rooms/${ROOM}/tracks?name=x.wav`, { method: "POST", body: wavBuf });
check("无令牌上传被拒（403）", () => assert.equal(anonUp.status, 403));

const bad = await fetch(`${BASE}/api/rooms/${ROOM}/tracks?name=${encodeURIComponent("坏.html")}`, {
  method: "POST",
  headers: { Authorization: `Bearer ${gmToken}` },
  body: "<script>",
});
check("非音频被拒（415）", () => assert.equal(bad.status, 415));

const audioUrl = `${BASE}/audio/${ROOM}/${trackId}`;
const full = await fetch(audioUrl);
const fullBuf = Buffer.from(await full.arrayBuffer());
check("音频字节与原文件一致", () => {
  assert.equal(full.status, 200);
  assert.equal(fullBuf.length, wavBuf.length);
  assert.equal(fullBuf.subarray(0, 4).toString(), "RIFF");
});

const part = await fetch(audioUrl, { headers: { Range: "bytes=100-199" } });
const partBuf = Buffer.from(await part.arrayBuffer());
check("Range 返回 206 且片段正确", () => {
  assert.equal(part.status, 206);
  assert.equal(partBuf.length, 100);
  assert.match(part.headers.get("content-range"), /^bytes 100-199\//);
});

console.log("\n[5] 播放控制");
const cmd = (body, token = gmToken) =>
  fetch(`${BASE}/api/rooms/${ROOM}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }).then(json);

const sel = await cmd({ type: "select", trackId });
check("GM 选曲成功", () => assert.equal(sel.status, 200));

const now = await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`));
check("now 返回正在播放的曲目", () => {
  assert.equal(now.body.track.id, trackId);
  assert.equal(now.body.playback.playing, true);
});
check("now 不含歌单（玩家看不到）", () => {
  assert.equal(now.body.playlist, undefined);
  assert.equal(now.body.settings, undefined);
});

const fake = await cmd({ type: "pause" }, "deadbeef");
check("伪造令牌被拒（403）", () => assert.equal(fake.status, 403));

const anon = await json(
  await fetch(`${BASE}/api/rooms/${ROOM}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "pause" }),
  })
);
check("玩家直接调指令接口被拒（403）", () => assert.equal(anon.status, 403));

await cmd({ type: "seek", position: 42 });
const seeked = await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`));
check("seek 生效", () => assert.ok(Math.abs(seeked.body.playback.position - 42) < 6));

await cmd({ type: "settings", hideTitle: true });
const hiddenNow = await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`));
check("隐藏曲名生效", () => assert.equal(hiddenNow.body.track.title, null));
await cmd({ type: "settings", hideTitle: false });

console.log("\n[5b] 改设置不能打乱播放进度");
const midNow = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body;
// 挑一个"曲目中间"的位置：短测试曲也能用，别越过结尾（越过结尾会被正确判为播完）
const midPos = Math.max(0.3, Number(midNow.track.duration || 2) * 0.4);
await cmd({ type: "seek", position: midPos });
await sleep(300);
const beforeSettings = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.position;
await cmd({ type: "settings", volume: 0.5 });
const afterSettings = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.position;
check("调音量后播放位置不跳（不回到 0）", () => {
  assert.ok(afterSettings >= beforeSettings - 0.5, `改前 ${beforeSettings.toFixed(1)}s → 改后 ${afterSettings.toFixed(1)}s`);
  assert.ok(afterSettings > midPos * 0.5, `改后应仍在 ${midPos.toFixed(1)}s 附近，实际 ${afterSettings.toFixed(1)}s`);
});

await cmd({ type: "playlist", op: "move", from: 0, to: 0 });
const afterMove = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.position;
check("调整歌单顺序后位置也不跳", () => assert.ok(afterMove > midPos * 0.5, `实际 ${afterMove.toFixed(1)}s`));

const volNow = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.volume;
check("音量真的写进去了", () => assert.equal(volNow, 0.5));
console.log("\n[5c] 分类目录");
const folders0 = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body.folders;
check("新房间自带「探索/战斗」两个分类", () => assert.deepEqual(folders0, ["探索", "战斗"]), JSON.stringify(folders0));

await cmd({ type: "folder", op: "create", name: "城镇" });
const f1 = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body.folders;
check("可以自建分类", () => assert.ok(f1.includes("城镇")), JSON.stringify(f1));

const someTrack = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body.playlist[0];
await cmd({ type: "track.folder", trackId: someTrack.id, folder: "战斗" });
const moved = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body.playlist.find((t) => t.id === someTrack.id);
check("曲目可以归类", () => assert.equal(moved.folder, "战斗"));

const posBefore = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.position;
await cmd({ type: "folder", op: "rename", name: "战斗", newName: "Boss战" });
const afterRename = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body;
const posAfter = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.position;
check("分类改名会带着曲目一起走", () => {
  assert.ok(afterRename.folders.includes("Boss战"));
  assert.equal(afterRename.playlist.find((t) => t.id === someTrack.id).folder, "Boss战");
});
check("分类操作不会打乱播放进度", () => assert.ok(posAfter >= posBefore - 0.5, `${posBefore} → ${posAfter}`));

await cmd({ type: "folder", op: "remove", name: "Boss战" });
const afterDel = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/state`, { headers: { Authorization: `Bearer ${gmToken}` } }))).body;
check("删分类后曲目回到未分类", () => {
  assert.ok(!afterDel.folders.includes("Boss战"));
  assert.equal(afterDel.playlist.find((t) => t.id === someTrack.id).folder, "");
});
console.log("\n[5d] 循环模式");
const loopOf = async () => (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.loop;
await cmd({ type: "settings", loop: "track" });
const l1 = await loopOf();
check("能切到单曲循环", () => assert.equal(l1, "track"));
await cmd({ type: "settings", loop: "off" });
const l2 = await loopOf();
check("能切到不循环", () => assert.equal(l2, "off"));
await cmd({ type: "settings", loop: "list" });
const l3 = await loopOf();
check("能切回列表循环", () => assert.equal(l3, "list"));

console.log("\n[5e] 拖到结尾也不能让循环失效");
const beforeTail = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body;
const tailId = beforeTail.track.id;
const tailDur = beforeTail.track.duration;
await cmd({ type: "settings", loop: "track" });
await cmd({ type: "seek", position: tailDur - 0.05 });
await sleep(1500);
const afterTail = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body;
check("拖到结尾后单曲循环会重新开始", () => {
  assert.equal(afterTail.playback.trackId, tailId, "曲目应该不变");
  assert.ok(afterTail.playback.position < 2, `应该回到开头，实际 ${afterTail.playback.position}`);
  assert.equal(afterTail.playback.playing, true);
});
await cmd({ type: "settings", loop: "list" });
await cmd({ type: "settings", loop: "list" });
console.log("\n[5f] 停止：进度归零、保持暂停、曲目不变");
const stopTrackBefore = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.trackId;
await cmd({ type: "play" });
await cmd({ type: "seek", position: 0.6 });
const seqBeforeStop = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback.seq;
await cmd({ type: "stop" });
const afterStop = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback;
check("停止后暂停", () => assert.equal(afterStop.playing, false));
check("停止后进度回到 0", () => assert.ok(afterStop.position < 0.2, `实际 ${afterStop.position}`));
check("停止不换曲目", () => assert.equal(afterStop.trackId, stopTrackBefore));
check("停止会推进 seq（客户端才知道要重置）", () => assert.ok(afterStop.seq > seqBeforeStop, `${seqBeforeStop} → ${afterStop.seq}`));
await sleep(400);
const stillStopped = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback;
check("停止后不会自己走时间轴", () => assert.ok(stillStopped.position < 0.2, `实际 ${stillStopped.position}`));
await cmd({ type: "play" });
await sleep(300);
const afterStopPlay = (await json(await fetch(`${BASE}/api/rooms/${ROOM}/now`))).body.playback;
check("停止后再播放从开头开始", () => {
  assert.equal(afterStopPlay.playing, true);
  assert.ok(afterStopPlay.position < 1.5, `应该从头开始，实际 ${afterStopPlay.position}`);
});
console.log("\n[6] SSE 分流");
const gmFrames = [];
const ac = new AbortController();
const sse = await fetch(`${BASE}/api/rooms/${ROOM}/events?token=${gmToken}`, { signal: ac.signal });
const pump = (async () => {
  const reader = sse.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      gmFrames.push(dec.decode(value, { stream: true }));
    }
  } catch {}
})();
await sleep(300);
await cmd({ type: "pause" });
await sleep(400);
ac.abort();
await pump;
check("GM 收到 state + now", () => {
  const all = gmFrames.join("");
  assert.match(all, /event: state/);
  assert.match(all, /event: now/);
});

const playerFrames = [];
const ac2 = new AbortController();
const sse2 = await fetch(`${BASE}/api/rooms/${ROOM}/events`, { signal: ac2.signal });
const pump2 = (async () => {
  const reader = sse2.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      playerFrames.push(dec.decode(value, { stream: true }));
    }
  } catch {}
})();
await sleep(300);
ac2.abort();
await pump2;
check("玩家 SSE 没有 state / 歌单", () => {
  const all = playerFrames.join("");
  assert.doesNotMatch(all, /event: state/);
  assert.doesNotMatch(all, /playlist/);
});

console.log("\n[7] B 站");
const bili = await json(
  await fetch(`${BASE}/api/rooms/${ROOM}/tracks/bilibili`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${gmToken}` },
    body: JSON.stringify({ url: "https://www.bilibili.com/video/BV1k7xy6fEtL" }),
  })
);
check("B 站链接解析成功", () => {
  assert.equal(bili.status, 200, JSON.stringify(bili.body));
  assert.ok(bili.body.track.duration > 0);
  assert.ok(bili.body.track.title.length > 0);
});

const biliAudio = await fetch(`${BASE}/audio/${ROOM}/${bili.body.track.id}`, { headers: { Range: "bytes=0-2047" } });
const biliBuf = Buffer.from(await biliAudio.arrayBuffer());
check("B 站音轨代理可取到字节", () => {
  assert.ok([200, 206].includes(biliAudio.status));
  assert.ok(biliBuf.length > 1000);
});

console.log("\n[8] 自动切歌");
const R2 = "autoadv";
const gm2 = await json(
  await fetch(`${BASE}/api/rooms/${R2}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: "gm-3", name: "GM3" }),
  })
);
const upload = async (name) =>
  (
    await json(
      await fetch(`${BASE}/api/rooms/${R2}/tracks?name=${encodeURIComponent(name)}&duration=2`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gm2.body.token}` },
        body: wav(2),
      })
    )
  ).body.track;

const t1 = await upload("一.wav");
const t2 = await upload("二.wav");
await fetch(`${BASE}/api/rooms/${R2}/command`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${gm2.body.token}` },
  body: JSON.stringify({ type: "select", trackId: t1.id }),
});
await sleep(3000);
const advanced = await json(await fetch(`${BASE}/api/rooms/${R2}/now`));
check("2 秒曲目播完自动切下一首", () => assert.equal(advanced.body.playback.trackId, t2.id));

// ---------- 启动脚本的故障路径（曾把真错误盖成 ReferenceError） ----------
{
  const { spawnSync } = await import("node:child_process");
  const root = path.resolve(import.meta.dirname, "..");
  // 用一个必然被占用的端口：先自己监听，再跑启动脚本
  const net = await import("node:net");
  const blocker = net.createServer(() => {});
  await new Promise((r) => blocker.listen(0, "0.0.0.0", r));
  const busy = blocker.address().port;
  const r = spawnSync(process.execPath, [path.join(root, "scripts/setup.mjs"), "--port", String(busy), "--no-tunnel"], {
    cwd: root,
    encoding: "utf8",
    timeout: 40000,
    env: { ...process.env, NO_COLOR: "1", DATA_DIR: DATA },
  });
  const out = (r.stdout || "") + (r.stderr || "");
  check("端口被占用时给出可读提示，而不是抛 ReferenceError", () => {
    assert.ok(/已被占用/.test(out), `输出应包含“已被占用”，实际：${out.slice(0, 300)}`);
    assert.ok(!/ReferenceError/.test(out), "不应出现 ReferenceError");
  });
  check("端口被占用时不显示安装地址（不会把旧实例当成自己）", () => {
    assert.ok(!/扩展安装地址/.test(out), "不应显示安装地址");
  });
  check("端口被占用时以非零码退出", () => assert.notEqual(r.status, 0));
  await new Promise((r2) => blocker.close(r2));
}

console.log("\n[9] 错误日志.md 与长轮询 seq");
{
  const seqRoom = "seqtest1";
  const claimRes = await json(
    await fetch(`${BASE}/api/rooms/${seqRoom}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "gm-seq", name: "GMSEQ" }),
    })
  );
  const sTok = claimRes.body.token;
  const s0 = (await json(await fetch(`${BASE}/api/rooms/${seqRoom}/now`))).body.playback.seq;
  const addRes = await json(
    await fetch(`${BASE}/api/rooms/${seqRoom}/tracks?name=${encodeURIComponent("seq测试.wav")}&duration=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sTok}` },
      body: wav(1),
    })
  );
  const s1 = (await json(await fetch(`${BASE}/api/rooms/${seqRoom}/now`))).body.playback.seq;
  check("添加曲目会递增 playback.seq（长轮询即时刷新）", () => assert.ok(s1 > s0, `${s0} -> ${s1}`));
  await fetch(`${BASE}/api/rooms/${seqRoom}/tracks/${addRes.body.track.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${sTok}` },
  });
  const s2 = (await json(await fetch(`${BASE}/api/rooms/${seqRoom}/now`))).body.playback.seq;
  check("删除非当前播放曲目也会递增 playback.seq", () => assert.ok(s2 > s1, `${s1} -> ${s2}`));

  const fakeWinPath = ["C:", "Users", "TestUser", "test.js"].join("\\");
  await fetch(`${BASE}/api/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "js-error",
      client: "testcli",
      href: `http://127.0.0.1:${PORT}/?token=secret1234567890abcdef`,
      detail: { message: `Bearer supersecrettoken123456 ${fakeWinPath} 出错`, stack: "Error: boom\n    at test.js:1:1" },
      at: Date.now(),
    }),
  });
  const errMdPath = path.join(DATA, "错误日志.md");
  check("出现错误时自动生成 错误日志.md 且已完成脱敏", () => {
    assert.ok(fs.existsSync(errMdPath), "缺少 错误日志.md");
    const md = fs.readFileSync(errMdPath, "utf8");
    assert.ok(md.includes("给豆包 / AI 的排查说明"), "缺少给豆包的说明段");
    assert.ok(md.includes("Error: boom"), "缺少堆栈");
    assert.ok(!md.includes("secret1234567890abcdef"), "URL token 未脱敏");
    assert.ok(!md.includes("supersecrettoken123456"), "Bearer token 未脱敏");
    assert.ok(!md.includes("TestUser"), "Windows 用户名未脱敏");
    assert.ok(md.includes("<REDACTED>") && md.includes("<USER>"), "缺少脱敏占位符");
  });
}

console.log("\n[10] 隧道 429 自动降级、脱敏与边界修复");
{
  const http = (await import("node:http")).default;
  const {
    classifyTunnelError,
    detectProxyEnv,
    detectTunAdapters,
    envWithoutProxy,
    probePublic,
    probeBrowserInterstitial,
    establishTunnel,
    buildTunnelFailureAdvice,
  } = await import("../scripts/tunnel.mjs");
  const {
    isManagedTunnelName,
    isManagedDnsName,
    signReleaseKey,
    verifyReleaseKey,
  } = await import("../worker/tunnel-broker.js");
  const { sanitizeText } = await import("../server/log.js");

  check("429 限流文案能被准确分类", () => {
    const c1 = classifyTunnelError("failed to request quick Tunnel: quick tunnel provisioning failed with status 429");
    const c2 = classifyTunnelError("TUN-11063 Too Many Requests");
    assert.equal(c1, "rate_limited");
    assert.equal(c2, "rate_limited");
  });

  check("代理环境变量检测与剥离生效", () => {
    const fakeEnv = {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      PATH: "C:\\Windows",
    };
    const info = detectProxyEnv(fakeEnv, "linux");
    assert.equal(info.hasAnyProxy, true);
    assert.ok(info.envVars.includes("HTTP_PROXY") && info.envVars.includes("HTTPS_PROXY"));
    const stripped = envWithoutProxy(fakeEnv);
    assert.equal(stripped.HTTP_PROXY, undefined);
    assert.equal(stripped.HTTPS_PROXY, undefined);
    assert.equal(stripped.NO_PROXY, "*");
    assert.equal(stripped.PATH, "C:\\Windows");
  });

  const calls1 = [];
  const res1 = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "none",
    cfPath: "cloudflared",
    env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    runners: {
      cloudflare: async ({ env: e }) => {
        calls1.push(`cloudflare:${e.HTTPS_PROXY ? "proxy" : "direct"}`);
        return { url: "", err: "quick tunnel provisioning failed with status 429", child: null };
      },
      "localhost.run": async () => {
        calls1.push("localhost.run");
        return { url: "https://demo1234.lhr.life", err: "", child: { kill() {} } };
      },
      serveo: async () => {
        calls1.push("serveo");
        return { url: "", err: "unused", child: null };
      },
    },
    probe: async () => true,
  });
  check("Cloudflare 429 时先绕过代理再自动降级到备用通道", () => {
    assert.equal(res1.url, "https://demo1234.lhr.life");
    assert.equal(res1.provider, "localhost.run");
    assert.equal(res1.fallbackUsed, true);
    assert.deepEqual(calls1, ["cloudflare:proxy", "cloudflare:direct", "localhost.run"]);
  });

  const calls2 = [];
  const res2 = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "none",
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    runners: {
      cloudflare: async () => {
        calls2.push("cloudflare");
        return { url: "", err: "status 429", child: null };
      },
      "localhost.run": async () => {
        calls2.push("localhost.run");
        return { url: "", err: "ssh timeout", child: null };
      },
      serveo: async () => {
        calls2.push("serveo");
        return { url: "https://demo5678.serveo.net", err: "", child: { kill() {} } };
      },
    },
    probe: async () => true,
  });
  check("备用通道 localhost.run 失败时继续降级到 serveo", () => {
    assert.equal(res2.url, "https://demo5678.serveo.net");
    assert.equal(res2.provider, "serveo");
    assert.equal(res2.fallbackUsed, true);
    assert.deepEqual(calls2, ["cloudflare", "localhost.run", "serveo"]);
  });

  const fakeServer = http.createServer((req, res) => {
    if (req.url === "/html/api/health") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<html><body>Click to continue</body></html>");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fakeServer.listen(0, "127.0.0.1", r));
  const p = fakeServer.address().port;
  const htmlOk = await probePublic(`http://127.0.0.1:${p}/html`, { timeoutMs: 1200, intervalMs: 200 });
  const jsonOk = await probePublic(`http://127.0.0.1:${p}`, { timeoutMs: 1200, intervalMs: 200 });
  await new Promise((r) => fakeServer.close(r));
  check("probePublic 拒绝 200 HTML 拦截页、仅放行 {ok:true} JSON", () => {
    assert.equal(htmlOk, false);
    assert.equal(jsonOk, true);
  });

  const customRes = await establishTunnel({
    port: PORT,
    publicUrl: "https://music.example.com/",
    env: {},
    platform: "linux",
    onStatus: () => {},
    probe: async () => true,
  });
  check("自定义 --public-url 直接生效", () => {
    assert.equal(customRes.provider, "custom");
    assert.equal(customRes.url, "https://music.example.com");
    assert.equal(customRes.notReady, false);
  });

  const badUriRes = await fetch(`${BASE}/api/rooms/%E0%A4%A/now`);
  check("畸形编码路径返回 400 而非 500", () => {
    assert.equal(badUriRes.status, 400);
  });

  const clrRoom = "cleartest1";
  const c = await json(
    await fetch(`${BASE}/api/rooms/${clrRoom}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "gm-clr", name: "GMCLR" }),
    })
  );
  const tok = c.body.token;
  const up = await json(
    await fetch(`${BASE}/api/rooms/${clrRoom}/tracks?name=${encodeURIComponent("清理测试.wav")}&duration=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}` },
      body: wav(1),
    })
  );
  const trackDir = path.join(DATA, "tracks", clrRoom);
  const beforeClearCount = fs.existsSync(trackDir) ? fs.readdirSync(trackDir).length : 0;
  await fetch(`${BASE}/api/rooms/${clrRoom}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
    body: JSON.stringify({ type: "playlist", op: "clear" }),
  });
  const afterClearFiles = fs.existsSync(trackDir) ? fs.readdirSync(trackDir) : [];
  check("清空歌单会同步清理本地已上传音频文件", () => {
    assert.ok(beforeClearCount >= 1, "上传后应存在音频文件");
    assert.equal(afterClearFiles.length, 0, `清空后不应残留文件，实际：${afterClearFiles.join(",")}`);
    assert.ok(up.body.track?.id);
  });

  check("log.js 脱敏备用隧道域名与 tunnel-token", () => {
    const s = sanitizeText(
      "https://abc123.lhr.life https://xyz.serveo.net https://demo.a.free.pinggy.link --tunnel-token eyJhIjoiMSJ9.abc.def"
    );
    assert.ok(!s.includes("abc123.lhr.life"), "lhr.life 未脱敏");
    assert.ok(!s.includes("xyz.serveo.net"), "serveo.net 未脱敏");
    assert.ok(!s.includes("demo.a.free.pinggy.link"), "pinggy.link 未脱敏");
    assert.ok(!s.includes("eyJhIjoiMSJ9"), "tunnel-token 未脱敏");
  });

  check("TUN 虚拟网卡检测能点名代理网卡并忽略常规网卡", () => {
    const fakeIfaces = {
      WLAN: [{ family: "IPv4", address: "203.0.113.10", internal: false }],
      "以太网": [{ family: "IPv4", address: "203.0.113.11", internal: false }],
      "Loopback Pseudo-Interface 1": [{ family: "IPv4", address: "127.0.0.1", internal: true }],
      "vEthernet (WSL)": [{ family: "IPv4", address: "203.0.113.12", internal: false }],
      Meta: [{ family: "IPv4", address: "198.18.0.1", internal: false }],
      "Wintun Userspace Tunnel": [{ family: "IPv4", address: "198.51.100.2", internal: false }],
    };
    const found = detectTunAdapters(fakeIfaces, "win32");
    assert.deepEqual(found, ["Meta", "Wintun Userspace Tunnel"]);
    const info = detectProxyEnv({}, "linux", fakeIfaces);
    assert.equal(info.hasAnyProxy, true);
    assert.deepEqual(info.tunAdapters, ["Meta", "Wintun Userspace Tunnel"]);
    const advice = buildTunnelFailureAdvice({
      attempts: [{ provider: "cloudflare", mode: "default", ok: false, kind: "rate_limited" }],
      proxyInfo: info,
    });
    assert.ok(advice.why.includes("Meta"), "失败原因应点名 TUN 网卡");
    assert.ok(advice.steps[0].includes("Wintun Userspace Tunnel"), "排错第 1 步应点名 TUN 网卡");
  });

  const calls3 = [];
  const res3 = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "none",
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    detectProxy: () => ({ envVars: [], systemProxyEnabled: false, systemProxyServer: "", tunAdapters: [], hasAnyProxy: false }),
    runners: {
      cloudflare: async () => {
        calls3.push("cloudflare");
        return { url: "", err: "status 429", child: null };
      },
      "localhost.run": async () => {
        calls3.push("localhost.run");
        return { url: "", err: "connect timeout", child: null };
      },
      serveo: async ({ sshPort = 22 } = {}) => {
        calls3.push(`serveo:${sshPort}`);
        return { url: "", err: "connection refused", child: null };
      },
      pinggy: async () => {
        calls3.push("pinggy:443");
        return { url: "https://demo9999.a.free.pinggy.link", err: "", child: { kill() {} } };
      },
    },
    probe: async () => true,
  });
  check("22 端口被封时 serveo 自动切 443 重试并继续降级到 pinggy (443)", () => {
    assert.equal(res3.url, "https://demo9999.a.free.pinggy.link");
    assert.equal(res3.provider, "pinggy");
    assert.equal(res3.fallbackUsed, true);
    assert.deepEqual(calls3, ["cloudflare", "localhost.run", "serveo:22", "serveo:443", "pinggy:443"]);
  });

  const navServer = http.createServer((req, res) => {
    const mode = req.headers["sec-fetch-mode"];
    if (req.url === "/warn/manifest.json" && mode === "navigate") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<!doctype html><html><title>Serveo - Warning</title><body>Continue to Site</body></html>");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ manifest_version: 1, name: "咕咕点歌台" }));
  });
  await new Promise((r) => navServer.listen(0, "127.0.0.1", r));
  const navPort = navServer.address().port;
  const navWarn = await probeBrowserInterstitial(`http://127.0.0.1:${navPort}/warn`, { timeoutMs: 2000 });
  const navClean = await probeBrowserInterstitial(`http://127.0.0.1:${navPort}`, { timeoutMs: 2000 });
  await new Promise((r) => navServer.close(r));
  check("probeBrowserInterstitial 能检出浏览器导航拦截页并放行正常 JSON", () => {
    assert.equal(navWarn.interstitial, true);
    assert.equal(navClean.interstitial, false);
  });

  let killedSlow = false;
  const res4 = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "none",
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    detectProxy: () => ({ envVars: [], systemProxyEnabled: false, systemProxyServer: "", tunAdapters: [], hasAnyProxy: false }),
    runners: {
      cloudflare: async () => ({ url: "", err: "status 429", child: null }),
      "localhost.run": async () => ({ url: "https://slow123.lhr.life", err: "", child: { kill() { killedSlow = true; } } }),
      serveo: async () => ({ url: "https://warn123.serveousercontent.com", err: "", child: { kill() {} } }),
      pinggy: async () => ({ url: "", err: "permission denied", child: null }),
    },
    probe: async () => true,
    checkInterstitial: async (u) => ({ interstitial: u.includes("serveo"), reason: "Serveo 警告页" }),
    checkSpeed: async (u) => ({ ok: !u.includes("lhr.life"), kbps: u.includes("lhr.life") ? 2 : 500 }),
  });
  check("备用通道遇限速与拦截页时优先降级保留高速通道并标记 interstitial", () => {
    assert.equal(res4.provider, "serveo");
    assert.equal(res4.interstitial, true);
    assert.equal(killedSlow, true);
  });

  check("无代理环境 429 时不误导提示关代理", () => {
    const noProxyAdvice = buildTunnelFailureAdvice({
      attempts: [{ provider: "cloudflare", mode: "default", ok: false, kind: "rate_limited" }],
      proxyInfo: { envVars: [], systemProxyEnabled: false, systemProxyServer: "", tunAdapters: [], hasAnyProxy: false },
    });
    assert.ok(noProxyAdvice.why.includes("本机未检测到代理"), `实际：${noProxyAdvice.why}`);
    assert.ok(noProxyAdvice.steps[0].includes("运营商共享公网 IP"), `实际：${noProxyAdvice.steps[0]}`);
  });

  // [11] 专属隧道发号机（Worker 隔离守卫 + 客户端租约与自动回退）
  const sig = await signReleaseKey("test-secret", "11111111-2222-3333-4444-555555555555", "gugu-a1b2c3d4.253668345.xyz");
  const sigOk = await verifyReleaseKey("test-secret", "11111111-2222-3333-4444-555555555555", "gugu-a1b2c3d4.253668345.xyz", sig);
  const sigBad = await verifyReleaseKey("test-secret", "11111111-2222-3333-4444-555555555555", "bridge.253668345.xyz", sig);
  check("Worker 安全守卫：严格隔离 gemini-bridge 且 HMAC releaseKey 校验有效", () => {
    assert.equal(isManagedTunnelName("gugu-a1b2c3d4"), true);
    assert.equal(isManagedTunnelName("gemini-bridge"), false);
    assert.equal(isManagedDnsName("gugu-a1b2c3d4.253668345.xyz", "253668345.xyz"), true);
    assert.equal(isManagedDnsName("bridge.253668345.xyz", "253668345.xyz"), false);
    assert.equal(isManagedDnsName("sub.gugu-a1b2c3d4.253668345.xyz", "253668345.xyz"), false);
    assert.equal(sigOk, true);
    assert.equal(sigBad, false);
  });

  const brokerRes = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "https://tunnel-api.253668345.xyz",
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        ok: true,
        url: "https://gugu-deadbeef.253668345.xyz",
        hostname: "gugu-deadbeef.253668345.xyz",
        tunnelId: "11111111-2222-3333-4444-555555555555",
        token: "fake-token-123",
        releaseKey: "fake-release-456",
      }),
    }),
    spawnImpl: () => ({ exitCode: null, kill() {} }),
    probe: async () => true,
  });
  check("客户端优先通过专属发号机建连并返回 releaseKey 租约", () => {
    assert.equal(brokerRes.provider, "broker");
    assert.equal(brokerRes.url, "https://gugu-deadbeef.253668345.xyz");
    assert.equal(brokerRes.fallbackUsed, false);
    assert.equal(brokerRes.lease?.releaseKey, "fake-release-456");
  });

  const brokerCalls = [];
  let deletedOnFail = false;
  const brokerFailFallback = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: "https://tunnel-api.253668345.xyz",
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      if (init?.method === "DELETE") {
        deletedOnFail = true;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return {
        ok: true,
        status: 201,
        json: async () => ({
          ok: true,
          url: "https://gugu-cafebabe.253668345.xyz",
          hostname: "gugu-cafebabe.253668345.xyz",
          tunnelId: "11111111-2222-3333-4444-555555555555",
          token: "fake-token-789",
          releaseKey: "fake-release-999",
        }),
      };
    },
    spawnImpl: () => ({ exitCode: null, kill() {} }),
    probe: async (u) => !u.includes("253668345.xyz"),
    runners: {
      cloudflare: async () => {
        brokerCalls.push("cloudflare");
        return { url: "https://fallback-ok." + "trycloudflare.com", err: "", child: { kill() {} } };
      },
      "localhost.run": async () => ({ url: "", err: "unused", child: null }),
      serveo: async () => ({ url: "", err: "unused", child: null }),
      pinggy: async () => ({ url: "", err: "unused", child: null }),
    },
  });
  check("专属通道探活失败时立即释放租约并无缝回退到 TryCloudflare", () => {
    assert.equal(deletedOnFail, true);
    assert.equal(brokerFailFallback.provider, "cloudflare");
    assert.equal(brokerFailFallback.url, "https://fallback-ok." + "trycloudflare.com");
    assert.deepEqual(brokerCalls, ["cloudflare"]);
  });

  // v1.2.6：复用固定地址租约 + Worker 移除 CORS *
  const saved = {
    brokerUrl: "https://tunnel-api.253668345.xyz",
    tunnelId: "11111111-2222-3333-4444-555555555555",
    hostname: "gugu-deadbeef.253668345.xyz",
    releaseKey: "fake-release-456",
  };
  let sentBody = null;
  const reusedRes = await establishTunnel({
    port: PORT,
    provider: "auto",
    brokerUrl: saved.brokerUrl,
    savedLease: saved,
    cfPath: "cloudflared",
    env: {},
    platform: "linux",
    onStatus: () => {},
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          reused: true,
          url: `https://${saved.hostname}`,
          hostname: saved.hostname,
          tunnelId: saved.tunnelId,
          token: "reused-token",
          releaseKey: saved.releaseKey,
        }),
      };
    },
    spawnImpl: () => ({ exitCode: null, kill() {} }),
    probe: async () => true,
  });
  check("客户端携带 savedLease 可复用同一固定地址（reused: true）", () => {
    assert.equal(sentBody?.tunnelId, saved.tunnelId);
    assert.equal(sentBody?.releaseKey, saved.releaseKey);
    assert.equal(reusedRes.provider, "broker");
    assert.equal(reusedRes.reused, true);
    assert.equal(reusedRes.url, `https://${saved.hostname}`);
  });

  const workerMod = await import("../worker/tunnel-broker.js");
  const optRes = await workerMod.default.fetch(new Request("https://tunnel-api.253668345.xyz/v1/lease", { method: "OPTIONS" }), {});
  const healthRes = await workerMod.default.fetch(new Request("https://tunnel-api.253668345.xyz/health", { method: "GET" }), {});
  check("Worker 已移除 CORS * 并拒绝跨站 OPTIONS 预检", () => {
    assert.equal(optRes.status, 405);
    assert.equal(healthRes.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(healthRes.headers.get("X-Content-Type-Options"), "nosniff");
  });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
fs.rmSync(DATA, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
