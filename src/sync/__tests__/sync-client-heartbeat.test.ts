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
  vi.stubGlobal("setInterval", ((fn: () => void, ms?: number) => {
    void ms;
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

/**
 * 心跳的三条恢复路（此前只测了自动离线/恢复）：
 *  - 离线登录时压根没 clientId ⇒ 心跳负责注册并恢复；
 *  - 401/403 要分「被另一台顶掉」和「会话过期」：前者登出，后者重注册、不踢人；
 *  - 心跳回 activeCount=0（服务器重启丢了会话）⇒ 重注册。
 * 这三格坏了都不报错，只是人一直挂着 401 或被莫名登出。
 */
describe("心跳的三条恢复路", () => {
  type Wire = {
    heartbeat?: () => Response | Promise<Response>;
    register?: () => Response | Promise<Response>;
  };
  function wire(opts: Wire) {
    mockFetch.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes("/register")) {
        return opts.register
          ? await opts.register()
          : ({ ok: true, status: 200, json: async () => ({ clientId: "device-2", token: "tok-2", activeCount: 1 }) } as unknown as Response);
      }
      if (p.includes("/heartbeat")) {
        return opts.heartbeat
          ? await opts.heartbeat()
          : ({ ok: true, status: 200, json: async () => ({ activeCount: 1 }) } as unknown as Response);
      }
      return { ok: true, status: 200, json: async () => ({ data: {} }) } as unknown as Response;
    });
  }
  const okJson = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body } as unknown as Response);
  const startClient = (client: SyncClient, onKicked = () => {}) =>
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked });

  it("离线登录（没有 clientId）⇒ 心跳自己注册、清离线并立刻同步", async () => {
    localStorage.removeItem("sync-clientId");
    localStorage.setItem("sync-auto-offline", "true");
    useUIStore.setState({ offlineMode: true });
    wire({});
    const events: unknown[] = [];
    window.addEventListener("sync-reconnected", (e) => events.push(e), { once: true });

    const timers = captureTimers();
    const client = new SyncClient();
    startClient(client);
    expect(client.cid).toBeNull();
    await timers()[0]();

    expect(client.cid).toBe("device-2");
    expect(client.isLoggedIn).toBe(true);
    expect(useUIStore.getState().offlineMode).toBe(false);
    expect(localStorage.getItem("sync-auto-offline")).toBeNull();
    expect(events.length, "服务器回来这一下要通知界面").toBe(1);
    expect(mockFetch.mock.calls.some(([p]) => String(p).includes("/push")), "注册完要立刻补一趟同步").toBe(true);
    client.stop();
  });

  it("心跳被另一台顶掉（kicked:true）⇒ 走被踢清账，一发重注册都不打", async () => {
    wire({ heartbeat: () => ({ ok: false, status: 403, json: async () => ({ kicked: true }) } as unknown as Response) });
    const onKicked = vi.fn();

    const timers = captureTimers();
    const client = new SyncClient();
    startClient(client, onKicked);
    await timers()[0]();

    expect(onKicked, "心跳被踢要带上原因=kicked").toHaveBeenCalledWith(USER, "kicked");
    expect(localStorage.getItem("sync-username")).toBeNull();
    expect(localStorage.getItem("sync-clientId"), "已知设备标识要留着，重登别变成新设备").toBe("device-1");
    expect(mockFetch.mock.calls.some(([p]) => String(p).includes("/register")), "被踢不是过期，不许自动重注册").toBe(false);
    client.stop();
  });

  it("心跳 401（会话过期、不是被踢）⇒ 自动重注册并立刻同步，不登出", async () => {
    wire({ heartbeat: () => ({ ok: false, status: 401, json: async () => ({}) } as unknown as Response) });
    const onKicked = vi.fn();

    const timers = captureTimers();
    const client = new SyncClient();
    startClient(client, onKicked);
    await timers()[0]();

    expect(onKicked, "过期不是被踢，不许把用户登出").not.toHaveBeenCalled();
    expect(localStorage.getItem("sync-username")).toBe(USER);
    expect(client.cid).toBe("device-2");
    expect(mockFetch.mock.calls.filter(([p]) => String(p).includes("/register"))).toHaveLength(1);
    expect(mockFetch.mock.calls.some(([p]) => String(p).includes("/push")), "重注册后要补同步").toBe(true);
    client.stop();
  });

  it("心跳 401 但重注册失败 ⇒ 保留本地会话，不登出、不踢人", async () => {
    wire({
      heartbeat: () => ({ ok: false, status: 401, json: async () => ({}) } as unknown as Response),
      register: () => ({ ok: false, status: 503, json: async () => ({}) } as unknown as Response),
    });
    const onKicked = vi.fn();

    const timers = captureTimers();
    const client = new SyncClient();
    startClient(client, onKicked);
    await timers()[0]();

    expect(onKicked).not.toHaveBeenCalled();
    expect(localStorage.getItem("sync-username"), "服务器只是抖了一下，不许把人登出").toBe(USER);
    expect(localStorage.getItem("sync-token")).toBe("tok-1");
    client.stop();
  });

  it("心跳成功但 activeCount=0（服务器重启丢了会话）⇒ 重注册并补同步", async () => {
    wire({ heartbeat: () => okJson({ activeCount: 0 }) });

    const timers = captureTimers();
    const client = new SyncClient();
    startClient(client);
    await timers()[0]();

    expect(mockFetch.mock.calls.filter(([p]) => String(p).includes("/register"))).toHaveLength(1);
    expect(client.connectionCount, "重注册成功后的在线设备数要收下").toBe(1);
    expect(mockFetch.mock.calls.some(([p]) => String(p).includes("/push"))).toBe(true);
    client.stop();
  });
});

/**
 * R6A-4（第六轮复审）：心跳不受登录门控。register 挂 >15s 时心跳拿"新用户名＋旧 token"
 * 打出 401 → tryReRegister 用**未确认**的用户名抢先注册（顶掉真设备／留下混合身份）。
 * 登录冲突决策窗口期（timerSyncGated）内心跳必须整趟静默——登录那一发自己会收尾。
 */
describe("R6A-4：登录门控期内的心跳必须静默", () => {
  function wire() {
    mockFetch.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes("/register")) {
        return { ok: true, status: 200, json: async () => ({ clientId: "device-2", token: "tok-2", activeCount: 1 }) } as unknown as Response;
      }
      if (p.includes("/heartbeat")) {
        return { ok: true, status: 200, json: async () => ({ activeCount: 1 }) } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ data: {} }) } as unknown as Response;
    });
  }

  it("门控开着（登录冲突决策窗）⇒ 心跳一发不发（不许拿未确认身份去碰服务器）", async () => {
    wire();
    const timers = captureTimers();
    const client = new SyncClient();
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    client.setTimerSyncGate(true);

    await timers()[0]();
    expect(mockFetch, "门控期内心跳/注册/同步都不许出门").not.toHaveBeenCalled();
    client.stop();
  });

  it("门控解除后同一只心跳照常工作（对照臂：闸只挡登录窗口，不伤平时心跳）", async () => {
    wire();
    const timers = captureTimers();
    const client = new SyncClient();
    client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    client.setTimerSyncGate(true);
    await timers()[0]();
    expect(mockFetch).not.toHaveBeenCalled();

    client.setTimerSyncGate(false);
    await timers()[0]();
    expect(mockFetch.mock.calls.some(([p]) => String(p).includes("/heartbeat")), "闸开了心跳要照常出门").toBe(true);
    client.stop();
  });

  /**
   * 离线登录后"永远哑"那一格（2026-11-30 staging 真浏览器复现）：
   * 登录这一趟网络失败时 login() 不会把身份落到实例上，doHeartbeat 第一行 `!this.username`
   * 就早退 ⇒ 后端恢复后既不重注册、也不补同步，只能刷新页面。adoptIdentity 让心跳跑起来。
   */
  describe("离线登录：采用本机身份后心跳必须能自愈", () => {
    it("对照臂（旧病）：登录只写 localStorage、实例没身份 ⇒ 心跳整趟早退，一发请求都不打", async () => {
      // 真实时序：单例在应用启动（未登录）时创建 ⇒ 构造时 username=null；
      // 离线登录只把 sync-username 写进 localStorage，实例没跟着采用。
      localStorage.removeItem("sync-username");
      localStorage.removeItem("sync-clientId");
      mockFetch.mockRejectedValue(new Error("server down"));
      const timers = captureTimers();
      const client = new SyncClient();
      localStorage.setItem("sync-username", USER);

      client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
      await timers()[0]();
      expect(mockFetch, "没有身份时心跳既不发心跳也不去 join——这就是旧病").not.toHaveBeenCalled();
      client.stop();
    });

    it("采用身份后：心跳去 join；账号在服务器上（200）⇒ 恢复并清离线", async () => {
      // 真实时序：实例先创建（此时未登录，username=null），之后 handleLogin 才写 localStorage
      localStorage.removeItem("sync-username");
      localStorage.removeItem("sync-clientId");
      localStorage.setItem("sync-auto-offline", "true");
      useUIStore.setState({ offlineMode: true });
      const timers = captureTimers();
      const client = new SyncClient();
      localStorage.setItem("sync-username", USER);
      mockFetch.mockImplementation(async (path: string) => {
        if (String(path).includes("/register")) {
          return { ok: true, status: 200, json: async () => ({ clientId: "device-new", token: "tok-new", activeCount: 1 }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      });
      const onKicked = vi.fn();
      client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked });
      client.adoptIdentity(USER);

      await timers()[0]();
      expect(onKicked, "join 成功不该下线").not.toHaveBeenCalled();
      expect(useUIStore.getState().offlineMode, "join 成功＝自愈，离线要退出").toBe(false);
      expect(localStorage.getItem("sync-auto-offline"), "记号也要摘").toBeNull();
      client.stop();
    });

    it("采用身份后：join 404（离线建号/被删号）⇒ 按 join_404 下线，不再是静默哑着", async () => {
      localStorage.removeItem("sync-username");
      localStorage.removeItem("sync-clientId");
      const timers = captureTimers();
      const client = new SyncClient();
      localStorage.setItem("sync-username", USER);
      mockFetch.mockImplementation(async (path: string) => {
        if (String(path).includes("/register")) {
          return { ok: false, status: 404, json: async () => ({}), text: async () => "" } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      });
      const onKicked = vi.fn();
      client.start({ gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }), applyData: async () => {}, isAiRunning: () => false, onKicked });
      client.adoptIdentity(USER);

      await timers()[0]();
      expect(onKicked, "服务器上没有这个账号 ⇒ 要下线并给 join_404 原因").toHaveBeenCalledWith(USER, "join_404");
      client.stop();
    });
  });
});
