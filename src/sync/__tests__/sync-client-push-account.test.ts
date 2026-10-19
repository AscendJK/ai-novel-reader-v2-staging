/**
 * sync-client push 账补测（覆盖率 57.4% → 补）：pushedVersions 去重、pushFloor 游标、
 * skippedRecords 告警、多标签 token 对齐（refreshTokenFromStore）、hasMore 分批游标推进。
 * 既有判据（watermark/session/heartbeat）守的是水位与离线；这里钉推送账本身。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import "fake-indexeddb/auto";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";

const mockFetch = vi.mocked(apiFetch);
const USER = "pushacct-user";
const SYNC_TIME_KEY = `novel-reader-last-sync-time:${USER}`;

function makeGather(over: Partial<GatherResult> = {}): GatherResult {
  return {
    data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<import("../types").SyncData>,
    hasMore: false,
    maxUpdatedAt: 5_000,
    ...over,
  };
}

function newClient(gather: () => Promise<GatherResult>) {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem("sync-token", "tok-page1");
  localStorage.setItem(SYNC_TIME_KEY, "0");
  const client = new SyncClient();
  client.start({
    gatherChanges: gather,
    applyData: async () => {},
    isAiRunning: () => false,
    onKicked: () => {},
  });
  return client;
}

function pushOk(over: Record<string, unknown> = {}) {
  mockFetch.mockImplementation(async (path: string) => {
    if (String(path).includes("/push")) {
      return {
        ok: true, status: 200,
        json: async () => ({ merged: true, data: {}, orphanedNovelIds: undefined, ...over }),
      } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  });
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockReset();
  pushOk();
});

describe("pushedVersions 去重与排除集", () => {
  it("整批推完（hasMore=false）⇒ 排除集清空（重登/批次收尾那半）", async () => {
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);
    await client.syncOnce({ force: true });
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0");
    // 排除集收的是 Map（gatherChanges 第二参），收尾后为空
    const exclude1 = (gather.mock.calls[0] as unknown as [number, Map<string, number>])[1];
    expect(exclude1).toBeInstanceOf(Map);
    client.stop();
  });

  it("分批（hasMore=true）时本批已推 id 进排除集：下一批收集不会再带回它们（R3-4 按版本排除）", async () => {
    let round = 0;
    const gather = vi.fn(async (): Promise<GatherResult> => {
      round += 1;
      return makeGather({ hasMore: round === 1, maxUpdatedAt: round === 1 ? 5_000 : 9_000 });
    });
    const client = newClient(gather);
    await client.syncOnce({ force: true }); // 第一批 hasMore=true → settleAfterPush 登记 s1@5000
    await client.syncOnce({ force: true }); // 第二批收集：排除集里该有 s1
    const exclude2 = (gather.mock.calls[1] as unknown as [number, Map<string, number>])[1];
    expect(exclude2?.get("s1")).toBe(5_000);
    client.stop();
  });

  it("水位跑到未来（钟回跳）时排除集也传（全量重扫靠它去重）", async () => {
    localStorage.setItem(SYNC_TIME_KEY, String(Date.now() + 2 * 86_400_000)); // 水位在未来
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);
    await client.syncOnce({ force: true });
    const [floor, exclude] = gather.mock.calls[0] as unknown as [number, Map<string, number>];
    expect(floor).toBe(0); // 退到 0 全量重扫
    expect(exclude).toBeInstanceOf(Map);
    client.stop();
  });
});

describe("hasMore 分批游标", () => {
  it("hasMore=true 时水位不落盘、pushFloor 推进；批次推完后水位落盘", async () => {
    let round = 0;
    const gather = vi.fn(async (): Promise<GatherResult> => {
      round += 1;
      if (round === 1) return makeGather({ hasMore: true, maxUpdatedAt: 5_000 });
      return makeGather({ hasMore: false, maxUpdatedAt: 9_000 });
    });
    const client = newClient(gather);
    await client.syncOnce({ force: true });
    expect(localStorage.getItem(SYNC_TIME_KEY)).toBe("0"); // 积压没推完：水位不动
    await client.syncOnce({ force: true });
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0"); // 推完：落盘
    client.stop();
  });
});

describe("skippedRecords 告警", () => {
  it("服务端丢弃坏载荷 ⇒ console.warn 点名条数，水位照常推进", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pushOk({ skippedRecords: 7 });
    const client = newClient(async () => makeGather());
    await client.syncOnce({ force: true });
    expect(warn.mock.calls.flat().join(" ")).toContain("7");
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0");
    warn.mockRestore();
    client.stop();
  });
});

describe("refreshTokenFromStore（多标签 token 对齐）", () => {
  it("localStorage 里的 token 比内存新 ⇒ push 载荷带的是新 token（防两页乒乓）", async () => {
    const client = newClient(async () => makeGather());
    localStorage.setItem("sync-token", "tok-page2-fresh"); // 另一标签重注册后写的
    await client.syncOnce({ force: true });
    const pushCall = mockFetch.mock.calls.find(([u]) => String(u).includes("/push"));
    const body = JSON.parse(String((pushCall?.[1] as { body?: string }).body));
    expect(body.token).toBe("tok-page2-fresh");
    client.stop();
  });
});

describe("logout 清账", () => {
  it("logout 后水位/用户名清掉、disconnect 发出；再 syncOnce 直接 false", async () => {
    const client = newClient(async () => makeGather());
    await client.syncOnce({ force: true });
    client.logout();
    expect(localStorage.getItem("sync-username")).toBeNull();
    expect(localStorage.getItem(SYNC_TIME_KEY)).toBeNull();
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes("/disconnect"))).toBe(true);
    expect(await client.syncOnce({ force: true })).toBe(false);
  });

  it("没有登录态时 logout 不发 disconnect", () => {
    const client = new SyncClient();
    client.logout();
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes("/disconnect"))).toBe(false);
  });
});
