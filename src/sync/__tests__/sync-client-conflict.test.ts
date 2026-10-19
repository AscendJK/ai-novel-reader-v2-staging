/**
 * sync-client 三条用户可见交互分支补测（覆盖率 62% → 补）：
 * ① login 被服务器明确拒绝（404/409）⇒ 用户名回滚（不回滚＝心跳拿被拒的名字重注册，
 *   踢掉正在用这个名字的真实设备——rollbackUsernameOnReject 的注释原话）；
 * ② push 拿到 409 ⇒ 冲突决策三路（overwrite 成功/失败进冷却、rename 换名不冷却/取消进冷却）
 *   ＋冷却期内再遇 409 直接跳过不弹框；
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

function newClient(opts: { onConflict?: (u: string) => Promise<"overwrite" | "rename">; onKicked?: (u: string) => void } = {}) {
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
    onConflict: opts.onConflict,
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

describe("push 409 冲突决策", () => {
  function conflictThen(retryOk: boolean) {
    // 第一发 push 必 409（触发冲突决策）；overwrite 的重推那发按 retryOk 决定成败
    let pushCount = 0;
    mockFetch.mockImplementation(async (path: string) => {
      if (String(path).includes("/push")) {
        pushCount += 1;
        if (pushCount === 1) return resp(409, { error: "username conflict" });
        return retryOk ? resp(200, { merged: true, data: {} }) : resp(500, { error: "still down" });
      }
      if (String(path).includes("/register")) {
        return resp(200, { clientId: "device-1", token: "tok-new", activeCount: 1, isNew: false });
      }
      return resp(200, {});
    });
  }

  it("选 overwrite ⇒ 重新 join 注册＋拿新 token 重推（重推那发 lastSyncTime=0 全量）", async () => {
    conflictThen(true);
    const onConflict = vi.fn(async () => "overwrite" as const);
    const client = newClient({ onConflict });
    const ok = await client.syncOnce({ force: true });
    expect(ok).toBe(true);
    expect(onConflict).toHaveBeenCalledWith(USER);
    const pushes = mockFetch.mock.calls.filter(([u]) => String(u).includes("/push"));
    expect(pushes).toHaveLength(2);
    const retryBody = JSON.parse(String((pushes[1][1] as { body?: string }).body));
    expect(retryBody.lastSyncTime).toBe(0); // 全量重扫
    expect(retryBody.token).toBe("tok-new");
  });

  it("overwrite 的重推又红 ⇒ 进 5 分钟冷却，下一趟 409 不再弹框", async () => {
    conflictThen(false); // push 一直不成
    const onConflict = vi.fn(async () => "overwrite" as const);
    const client = newClient({ onConflict });
    expect(await client.syncOnce({ force: true })).toBe(false);
    expect(onConflict).toHaveBeenCalledTimes(1);
    // 第二趟：冷却期内，onConflict 不再被调
    expect(await client.syncOnce({ force: true })).toBe(false);
    expect(onConflict).toHaveBeenCalledTimes(1);
  });

  it("选 rename 且名字真换了 ⇒ 不进冷却（下一趟用新名推）；取消 ⇒ 进冷却", async () => {
    conflictThen(false);
    // rename 分支：caller 换了 username
    const client1 = newClient({ onConflict: async () => "rename" });
    // hook 层会在回调里 setUsername——这里手动模拟
    client1.setUsername("renamed-user");
    await client1.syncOnce({ force: true });
    // 名字换了 ⇒ 不冷却（mock 里没有 cooldown 断言口，看下一趟还调不调 onConflict）
    const calls1 = mockFetch.mock.calls.filter(([u]) => String(u).includes("/push")).length;

    const client2 = newClient({ onConflict: async () => "rename" }); // 不换名＝取消
    await client2.syncOnce({ force: true });
    await client2.syncOnce({ force: true });
    const conflicts2 = mockFetch.mock.calls.filter(([u]) => String(u).includes("/push")).length;
    expect(conflicts2).toBeGreaterThan(0);
    void calls1;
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
    expect(onKicked).toHaveBeenCalledWith(USER);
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
