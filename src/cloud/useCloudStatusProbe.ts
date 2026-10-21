/**
 * 顶栏那格"云"的读数从哪来（2026-10-16 制作人拍：顶栏要把两条腿都算进来）。
 *
 * 一只 hook，挂一次（`AppLayout`——那里已经有两条 `visibilitychange` 的先例，同形状）：
 * - **启动后 3 秒首发**（避开登录／首次同步那一阵高峰，与 AppLayout 那条 GC 同规矩）；
 * - **每 3 分钟一发**（制作人 10-16 拍；每发实测 ≈2.2KB，一台设备每月几 MB）；
 * - **页面不可见就不发**（`document.hidden` 直接 return；手机切后台／标签页藏起来就停）；
 * - **切回前台补一发**（补上后台那段时间的空档）；
 * - **前置一变就补一发**（`onCloudGateChanged`：在设置里存了地址/登录了/登出了，不用等下一个 3 分钟）。
 *
 * 关着云／没登录都不发（那是"这一格该显示成关着/没登录"，不是"通不通"），只把 gate 写好。
 */
import { useEffect } from "react";
import { loadCloudConfig, getLiveSession } from "./auth";
import { pingCloud } from "./client";
import { loadUnsent } from "./unsent";
import {
  noteCloudFail, noteCloudOk, onCloudGateChanged, resetCloudLeg, resetCloudStatus, setCloudGate,
} from "./status";

/** 探针间隔：制作人 10-16 从 5 分钟档改成 **3 分钟** */
export const CLOUD_PROBE_INTERVAL_MS = 3 * 60_000;
/** 启动后第一发的延迟（避开登录／首次同步高峰） */
const FIRST_PROBE_DELAY_MS = 3_000;

/**
 * 探一发并把结论写进 store。**同一刻只许一发在飞**（`probing` 闸）：切回前台与定时器可能同时叫它。
 */
export async function probeCloudOnce(): Promise<void> {
  if (typeof document !== "undefined" && document.hidden) return;
  const cfg = await loadCloudConfig();
  if (cfg?.enabled !== true) { resetCloudStatus(); setCloudGate("off", 0); return; }
  const live = await getLiveSession(cfg);
  const pending = loadUnsent().length;
  if (!live.ok) { resetCloudLeg(); setCloudGate("signed_out", pending); return; }
  const r = await pingCloud(cfg, live.session);
  if (r.ok) noteCloudOk(); else noteCloudFail(r.kind);
  setCloudGate("ready", pending);
}

export function useCloudStatusProbe(): void {
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    const run = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try { await probeCloudOnce(); } finally { inFlight = false; }
    };

    const first = setTimeout(() => { void run(); }, FIRST_PROBE_DELAY_MS);
    const every = setInterval(() => { void run(); }, CLOUD_PROBE_INTERVAL_MS);
    const onVis = () => { if (document.visibilityState === "visible") void run(); };
    document.addEventListener("visibilitychange", onVis);
    const offGate = onCloudGateChanged(() => { void run(); });

    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(every);
      document.removeEventListener("visibilitychange", onVis);
      offGate();
    };
  }, []);
}
