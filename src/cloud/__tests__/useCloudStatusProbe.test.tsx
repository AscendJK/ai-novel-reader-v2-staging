// @vitest-environment jsdom
/**
 * 云那格探针的**时序与闸门**（制作人 2026-10-16 拍：3 分钟一发、只在页面可见时发、2 连败才翻）。
 *
 * 这一档为什么要 fake timers：三条判据全是"什么时候发、什么时候不发"——用真等就是 3 分钟一条，
 * 而拨表能把"恰好一发"与"差点多发"分开（这正是它要防的两件事：白打公网、以及漏发现掉线）。
 *
 * 桩只有三只（`auth` 的配置/会话、`client` 的 ping、`unsent` 的账）：探针自己不落库、不发别的请求。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";

const m = vi.hoisted(() => ({
  cfg: null as null | { baseUrl: string; publishableKey: string; enabled: boolean },
  session: null as null | { accessToken: string; refreshToken: string; expiresAt: number; userSub: string },
  unsent: [] as unknown[],
  ping: vi.fn(),
}));

vi.mock("@/cloud/auth", () => ({
  loadCloudConfig: vi.fn(async () => m.cfg),
  loadCloudSession: vi.fn(async () => m.session),
  // 探针要走会续期的这一只：过期会话不能拿旧 token 去 ping（续期本身在 auth 的判据里）
  getLiveSession: vi.fn(async () => (m.session ? { ok: true, session: m.session } : { ok: false, kind: "not_signed_in" })),
}));
vi.mock("@/cloud/client", () => ({ pingCloud: m.ping }));
vi.mock("@/cloud/unsent", () => ({ loadUnsent: () => m.unsent }));

import { CLOUD_PROBE_INTERVAL_MS, probeCloudOnce, useCloudStatusProbe } from "@/cloud/useCloudStatusProbe";
import { notifyCloudGateChanged, resetCloudStatus, useCloudStatusStore } from "@/cloud/status";

const CFG = { baseUrl: "https://probe.example.test", publishableKey: "pk_probe_only", enabled: true };
const SESSION = { accessToken: "ta", refreshToken: "ra", expiresAt: Date.now() + 3_600_000, userSub: "s1" };
const state = () => useCloudStatusStore.getState();

/** 拨表并把它那一轮的微任务放干净（探针是 async 的） */
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await Promise.resolve(); };

function hide() {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
}
function show() {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
}

beforeEach(() => {
  vi.useFakeTimers();
  show();
  resetCloudStatus();
  m.cfg = { ...CFG };
  m.session = { ...SESSION };
  m.unsent = [];
  m.ping.mockReset();
  m.ping.mockResolvedValue({ ok: true });
});
afterEach(() => { vi.useRealTimers(); });

describe("探针的时序（3 分钟一发、只在可见时）", () => {
  it("开着且登录着 ⇒ 启动 3 秒后第一发；再拨 3 分钟是**第二发**（不是 3 秒一发）", async () => {
    const { unmount } = renderHook(() => useCloudStatusProbe());
    await tick(2_900);
    expect(m.ping, "还没到 3 秒就发了：那一发在登录/首同步高峰里白打").not.toHaveBeenCalled();

    await tick(200);
    expect(m.ping, "启动后该有一发（顶栏那格不能一直空着）").toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ gate: "ready", leg: "online" });

    // 第二发按**挂载起算**的整 3 分（首发在 3 秒那条线上）——即两发之间隔着 ~3 分钟，不是 3 秒一发
    await tick(2 * 60_000);
    expect(m.ping, "不到间隔就发＝白打公网").toHaveBeenCalledTimes(1);
    await tick(60_500);
    expect(m.ping, "到点该再来一发").toHaveBeenCalledTimes(2);
    unmount();
  });

  it("页面不可见 ⇒ 到点也不发；切回前台**补一发**（补上后台那段时间的空档）", async () => {
    const { unmount } = renderHook(() => useCloudStatusProbe());
    await tick(3_100);
    expect(m.ping).toHaveBeenCalledTimes(1);
    m.ping.mockClear();

    hide();
    await tick(CLOUD_PROBE_INTERVAL_MS * 2);
    expect(m.ping, "页面在后台还每分钟打一发＝白烧流量").not.toHaveBeenCalled();

    show();
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(0);
    expect(m.ping, "切回前台该补一发（不然回来了还显示着后台那一刻的旧结论）").toHaveBeenCalledTimes(1);
    unmount();
  });

  it("前置一变就补一发（设置里存了地址／登录了／登出，都不用等下一个 3 分钟）", async () => {
    m.cfg = { ...CFG, enabled: false };
    const { unmount } = renderHook(() => useCloudStatusProbe());
    await tick(3_100);
    expect(m.ping, "关着云压根不该探").not.toHaveBeenCalled();
    expect(state()).toMatchObject({ gate: "off" });

    // 用户在设置里把云开了 ⇒ 通知一声
    m.cfg = { ...CFG };
    notifyCloudGateChanged();
    await tick(0);
    expect(m.ping, "开了云之后该立刻探一发").toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ gate: "ready", leg: "online" });
    unmount();
  });

  it("连着 2 次失败才翻牌（一发抖不翻）", async () => {
    m.ping.mockResolvedValue({ ok: false, kind: "offline" });
    const { unmount } = renderHook(() => useCloudStatusProbe());
    await tick(3_100);
    expect(state().leg, "第一发抖就翻牌＝探针抖一次全站闪红").toBe("unknown");
    await tick(CLOUD_PROBE_INTERVAL_MS);
    expect(state()).toMatchObject({ gate: "ready", leg: "degraded", reason: "offline" });
    unmount();
  });

  it("对照臂：一发失败之后成功 ⇒ 回绿（不许粘在「故障」上）", async () => {
    m.ping.mockResolvedValueOnce({ ok: false, kind: "offline" });
    const { unmount } = renderHook(() => useCloudStatusProbe());
    await tick(3_100);
    m.ping.mockResolvedValue({ ok: true });
    await tick(CLOUD_PROBE_INTERVAL_MS);
    expect(state()).toMatchObject({ gate: "ready", leg: "online", reason: null });
    unmount();
  });
});

describe("前置那两格（关着／没登录）根本不该探", () => {
  it("没会话 ⇒ 一发都不发，格子写「没登录」，并把本机那本待上云的账数带出来", async () => {
    m.session = null;
    m.unsent = [{ kind: "notes" }, { kind: "maps" }];
    await probeCloudOnce();
    expect(m.ping).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ gate: "signed_out", pending: 2, leg: "unknown" });
  });

  it("关着云 ⇒ 一发都不发，格子写「关着」，账也不数（那两格各是各的事实）", async () => {
    m.cfg = { ...CFG, enabled: false };
    m.unsent = [{ kind: "notes" }];
    await probeCloudOnce();
    expect(m.ping).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ gate: "off", pending: 0 });
  });
});
