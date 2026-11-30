/**
 * sync-client 三条用户可见交互分支补测（覆盖率 62% → 补）：
 * ① login 被服务器明确拒绝（404/409）⇒ 用户名回滚（不回滚＝心跳拿被拒的名字重注册，
 *   踢掉正在用这个名字的真实设备——rollbackUsernameOnReject 的注释原话）；
 * ② push 409 冲突决策已随死支删除（第七轮 P3：服务端 push 不回 409，只在 register）；
 * ③ push/心跳被顶（kicked:true）⇒ handleKicked 清账：会话键摘、水位摘、clientId 留（已知设备）、
 *   onKicked 回调带着被踢的名字响。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import "fake-indexeddb/auto";
import { useUIStore } from "@/stores/ui-store";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";

const mockFetch = vi.mocked(apiFetch);
const USER = "conflict-user";
const SYNC_TIME_KEY = `novel-reader-last-sync-time:${USER}`;

function makeGather(): GatherResult {
  return {
    data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<import("../types").SyncData>,
    hasMore: false,
    maxUpdatedAt: 5_000,
  };
}

function newClient(opts: { onKicked?: (u: string) => void } = {}) {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem("sync-token", "tok-1");
  localStorage.setItem(SYNC_TIME_KEY, "1000");
  const client = new SyncClient();
  client.start({
    gatherChanges: async () => makeGather(),
    applyData: async () => {},
    isAiRunning: () => false,
    onKicked: opts.onKicked ?? (() => {}),
  });
  return client;
}

function resp(status: number, body: unknown) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockReset();
  useUIStore.setState({ offlineMode: false });
});

describe("login 被明确拒绝 ⇒ 用户名回滚", () => {
  it("旧用户在、登录新名字 404 ⇒ 回滚到旧名（localStorage 也回去）", async () => {
    const client = new SyncClient();
    // 先以旧名"登录"过（模拟换名登录前的状态）
    client.setUsername("old-name");
    mockFetch.mockImplementation(async () => resp(404, { error: "用户名不存在" }));
    const r = await client.login("new-name");
    expect(r.success).toBe(false);
    expect(r.error).toBe("用户名不存在");
    expect(client.user).toBe("old-name"); // 回滚
    expect(localStorage.getItem("sync-username")).toBe("old-name");
  });

  it("首次登录（之前没有名字）被 409 ⇒ 名字清空（不残留被拒的名字给心跳用）", async () => {
    const client = new SyncClient();
    mockFetch.mockImplementation(async () => resp(409, { error: "用户名已存在" }));
    const r = await client.login("taken-name");
    expect(r.success).toBe(false);
    expect(r.error).toBe("用户名已存在");
    expect(client.user).toBeNull();
    expect(localStorage.getItem("sync-username")).toBeNull();
  });

  it("重登自己的名字失败 ⇒ 保留（那是本地数据的身份，不能清）", async () => {
    const client = new SyncClient();
    client.setUsername("mine");
    mockFetch.mockImplementation(async () => resp(404, {}));
    const r = await client.login("mine");
    expect(r.success).toBe(false);
    expect(client.user).toBe("mine"); // prev === attempted：不回滚不清
  });

  it("网络错误不回滚（保留名字是离线登录的既定设计）——login 会把网络错抛给调用方", async () => {
    const client = new SyncClient();
    client.setUsername("offline-name");
    mockFetch.mockRejectedValue(new Error("down"));
    await expect(client.login("another")).rejects.toThrow("down");
    expect(client.user).toBe("another"); // 不回滚：心跳要用它重试
    expect(localStorage.getItem("sync-username")).toBe("another");
  });
});

describe("被顶下线（kicked:true）⇒ handleKicked 清账", () => {
  it("push 被踢：会话键摘、水位摘、clientId 留、onKicked 带名响", async () => {
    mockFetch.mockImplementation(async (path: string) => {
      if (String(path).includes("/push")) return resp(403, { kicked: true });
      return resp(200, {});
    });
    const onKicked = vi.fn();
    const client = newClient({ onKicked });
    await client.syncOnce({ force: true });
    expect(onKicked, "push 被踢要带上原因=kicked").toHaveBeenCalledWith(USER, "kicked");
    expect(localStorage.getItem("sync-username")).toBeNull();
    expect(localStorage.getItem("sync-token")).toBeNull();
    expect(localStorage.getItem(SYNC_TIME_KEY)).toBeNull();
    expect(localStorage.getItem("sync-clientId")).toBe("device-1"); // 已知设备保留
    expect(client.user).toBeNull();
    expect(client.isLoggedIn).toBe(false);
  });

  it("被踢后 offlineMode 复位（不带离线态进下一个账号）", async () => {
    useUIStore.getState().setOfflineMode(true);
    mockFetch.mockImplementation(async (path: string) => {
      if (String(path).includes("/push")) return resp(403, { kicked: true });
      return resp(200, {});
    });
    const client = newClient({ onKicked: () => {} });
    await client.syncOnce({ force: true });
    expect(useUIStore.getState().offlineMode).toBe(false);
  });
});

/**
 * 第八轮 P2（制作人拍板）：登录冲突「先落地后决策」——login 立即 applyData，弹
 * 合并/覆盖/改名框之前服务器数据已写进本机，选「改名」的新账号继承原账号数据。
 * 修法：login 增 deferApply 选项；决策后的落地由 orchestration 各分支的 syncOnce
 * 自带（推送+回包数据应用），普通登录不带 deferApply 的行为不许回退（首屏空白教训）。
 */
describe("第八轮 P2：login(deferApply) 决策前不落地", () => {
  function loginHarness() {
    const applied: unknown[] = [];
    localStorage.setItem("sync-username", "login-user");
    localStorage.setItem("sync-clientId", "device-1");
    const client = new SyncClient();
    client.start({
      gatherChanges: async () => makeGather(),
      applyData: async (d) => { applied.push(d); },
      isAiRunning: () => false,
      onKicked: () => {},
    });
    mockFetch.mockImplementation(async () => resp(200, {
      clientId: "device-2", token: "tok-2", activeCount: 1, isNew: false,
      data: { summaries: [{ id: "srv-s1", novelId: "n1", updatedAt: 9_000 }] },
    }));
    return { client, applied };
  }

  it("对照臂：不带 deferApply ⇒ 照旧立即落地（首屏空白教训不许回退）", async () => {
    const { client, applied } = loginHarness();
    const r = await client.login("login-user", "join");
    expect(r.success).toBe(true);
    expect(applied.length, "普通登录的服务器数据必须落地").toBe(1);
    client.stop();
  });

  it("带 deferApply ⇒ 登录时不落地（决策之前本机一个字都不动）", async () => {
    const { client, applied } = loginHarness();
    const r = await client.login("login-user", "join", { deferApply: true });
    expect(r.success).toBe(true);
    expect(applied, "合并/覆盖/改名决策之前不许把服务器数据写进本机").toHaveLength(0);
    client.stop();
  });
});

/**
 * 第八轮 P2（制作人拍板②）：两标签同时 401 ⇒ 各自 register 会互相顶号
 * （服务端 register 删同用户其他会话）→ 15s 一轮注册风暴。修法：reRegister 串行化
 * （navigator.locks），锁内先看 localStorage 里有没有别的标签页刚写入的新 token——
 * 有就采用、不注册；没有才注册。锁不可用的旧 WebView 退化（拍板接受）。
 */
describe("第八轮 P2：两标签同时 401 ⇒ 只注册一次", () => {
  it("锁串行下第二标签采用别页刚写入的新 token，不重复注册", async () => {
    // 串行化的锁桩：并发 request 排队执行
    let tail: Promise<unknown> = Promise.resolve();
    const anyNav = navigator as unknown as { locks?: unknown };
    const hadLocks = "locks" in anyNav;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, cb: () => Promise<boolean>) => {
          const p = tail.then(() => cb());
          tail = p.catch(() => undefined);
          return p;
        },
      },
    });
    try {
      let registers = 0;
      mockFetch.mockImplementation(async (path: string) => {
        if (String(path).includes("/api/sync/register")) {
          registers += 1;
          return resp(200, { clientId: "device-x", token: `fresh-${registers}`, activeCount: 1 });
        }
        return resp(401, {});
      });
      localStorage.setItem("sync-username", USER);
      localStorage.setItem("sync-clientId", "device-1");
      localStorage.setItem("sync-token", "tok-1");
      localStorage.setItem(SYNC_TIME_KEY, "1000");
      const start = { gatherChanges: async () => makeGather(), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} };
      const a = new SyncClient();
      a.start(start);
      const b = new SyncClient();
      b.start(start);

      const [ra, rb] = await Promise.all([a.refreshSession(), b.refreshSession()]);

      expect(ra).toBe(true);
      expect(rb).toBe(true);
      expect(registers, "各自 register＝互相顶号（服务端 register 删同用户其他会话）").toBe(1);
      expect(localStorage.getItem("sync-token")).toBe("fresh-1");
      a.stop();
      b.stop();
    } finally {
      if (!hadLocks) delete (anyNav as { locks?: unknown }).locks;
    }
  });
});
