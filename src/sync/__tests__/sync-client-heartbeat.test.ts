/**
 * 心跳 → 自动离线 → 恢复 那条用户可见链路（覆盖率补测）：
 * ① 服务器不可达 3 发心跳 ⇒ 自动进离线模式（offlineMode=true、sync-offline 事件、isAutoOffline）；
 * ② 手动离线时心跳不发（heartbeatFailCount===0 且 offlineMode ⇒ 早退）；
 * ③ 自动离线后服务器回来 ⇒ 自动退出离线（sync-reconnected 事件）；
 * ④ 恢复刷新持久化：sync-auto-offline 记号写了又删。
 *
 * doHeartbeat 是私有的——从 start() 的 15s 定时器走太慢，这里用「无 clientId ⇒ 心跳里
 * tryReRegister」的口子？不行，那条路早退。真正可量的口子：login 成功后 clientId 有值，
 * 直接驱动定时器不现实 ⇒ 桩 setInterval 捕获回调，手动拨。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import { useUIStore } from "@/stores/ui-store";
import { SyncClient } from "../sync-client";

const mockFetch = vi.mocked(apiFetch);

const USER = "hb-user";

/** 捕获 setInterval 回调：start() 之后手动拨心跳 */
function captureTimers() {
  const intervals = new Map<ReturnType<typeof setInterval>, () => void>();
  vi.stubGlobal("setInterval", ((fn: () => void, _ms?: number) => {
    const h = Symbol() as unknown as ReturnType<typeof setInterval>;
    intervals.set(h, fn);
    return h;
  }) as typeof setInterval);
  vi.stubGlobal("clearInterval", ((h: ReturnType<typeof setInterval>) => { intervals.delete(h); }) as typeof clearInterval);
  return () => [...intervals.values()];
}

function registerOk() {
  mockFetch.mockImplementation(async (path: string) => {
    if (String(path).includes("/register")) {
      return {
        ok: true, status: 200,
        json: async () => ({ clientId: "device-1", token: "tok-1", activeCount: 1 }),
      } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  });
}
void registerOk;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem("sync-token", "tok-1");
  mockFetch.mockReset();
  useUIStore.setState({ offlineMode: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("心跳 → 自动离线 → 恢复", () => {
  it("3 发心跳都打不通 ⇒ 自动进离线：offlineMode=true、sync-offline 事件、isAutoOffline、记号落 localStorage", async () => {
    const timers = captureTimers();
    const offlineEvents: unknown[] = [];
    window.addEventListener("sync-offline", (e) => offlineEvents.push(e), { once: true });
    mockFetch.mockRejectedValue(new Error("server down"));

    const client = new SyncClient();
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    const beat = timers()[0];

    await beat(); await beat(); // 前两发只计数
    expect(client.isAutoOffline).toBe(false);
    expect(useUIStore.getState().offlineMode).toBe(false);
    await beat(); // 第三发触发
    expect(client.isAutoOffline).toBe(true);
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(offlineEvents.length).toBe(1);
    expect(localStorage.getItem("sync-auto-offline")).toBe("true");

    client.stop();
    window.removeEventListener("sync-offline", (e) => offlineEvents.push(e) as never);
  });

  it("两发不通不算（阈值是 3，不许第二发就跳进离线）", async () => {
    const timers = captureTimers();
    mockFetch.mockRejectedValue(new Error("down"));
    const client = new SyncClient();
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    const beat = timers()[0];
    await beat(); await beat();
    expect(client.isAutoOffline).toBe(false);
    client.stop();
  });

  it("手动离线（heartbeatFailCount===0）⇒ 心跳早退一发不发", async () => {
    const timers = captureTimers();
    useUIStore.setState({ offlineMode: true }); // 手动：失败计数为 0
    const client = new SyncClient();
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    const beat = timers()[0];
    await beat();
    expect(mockFetch).not.toHaveBeenCalled();
    client.stop();
  });

  it("自动离线后服务器回来 ⇒ 心跳成功一发即自动退出离线并响 sync-reconnected、删记号", async () => {
    const timers = captureTimers();
    localStorage.setItem("sync-auto-offline", "true"); // 刷新恢复形：failCount 预置 3
    const client = new SyncClient();
    // 构造器读 sync-auto-offline ⇒ isAutoOffline 已 true
    expect(client.isAutoOffline).toBe(true);
    let reachable = false;
    mockFetch.mockImplementation(async (path: string) => {
      if (!reachable) throw new Error("still down");
      if (String(path).includes("/heartbeat")) {
        return { ok: true, status: 200, json: async () => ({ activeCount: 1 }) } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    const reconnectedEvents: unknown[] = [];
    window.addEventListener("sync-reconnected", (e) => reconnectedEvents.push(e), { once: true });

    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    const beat = timers()[0];

    await beat(); // 仍不可达
    expect(client.isAutoOffline).toBe(true);
    reachable = true;
    await beat(); // 回来了：wasAutoOffline ⇒ 退离线
    expect(client.isAutoOffline).toBe(false);
    expect(useUIStore.getState().offlineMode).toBe(false);
    expect(reconnectedEvents.length).toBe(1);
    expect(localStorage.getItem("sync-auto-offline")).toBeNull();
    client.stop();
  });
});
