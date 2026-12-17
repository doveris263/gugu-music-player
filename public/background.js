// 后台引擎入口（manifest 的 background_url）。负责真正发声，浮窗只做界面。
import { initOBR, panelOwnsAudio, installGlobalErrorHooks } from "./lib.js";
import { Engine } from "./engine.js";

installGlobalErrorHooks("background");

async function main() {
  // 苹果设备（iOS / iPadOS）上后台 iframe 永远拿不到用户手势，而有声媒体第一次
  // play() 必须由本文档内的手势同步触发 —— 这里一定抛 NotAllowedError。
  // 所以后台干脆不启动，把发声交给能收到点击的浮窗（自愈逻辑在 app.js 的 boot）。
  // 判据为 false 的平台（安卓 / 桌面）行为完全不变：仍是后台发声、关面板不断。
  if (panelOwnsAudio()) return console.info("[bard] 本设备由浮窗发声，后台引擎不启动");

  const { OBR, role, roomId, attempts } = await initOBR();
  if (!roomId) return console.warn("[bard] 没有房间号，后台引擎不启动");

  const engine = new Engine({ OBR, role, roomId, kind: "background", attempts });
  await engine.start();

  OBR.player.onChange?.((p) => {
    if (!p?.role || p.role === engine.role) return;
    if (p.role === "GM") {
      engine.role = "GM";
      engine.manualOwner = false;
      engine.startGmLoops();
      engine.ensureOwner();
      engine.emitStatus();
    } else if (!engine.manualOwner) {
      engine.role = p.role;
      engine.stopGmLoops();
      engine.emitStatus();
    }
  });
}

main().catch((err) => console.error("[bard] 后台引擎启动失败", err));
