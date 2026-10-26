/**
 * 第七轮 P2：push 422 整趟拒绝必须让本批过去。
 *
 * 服务端在"坏载荷 ≥3 条且占半批"时整趟 422 且不带 data（`server/routes/sync.js`）。
 * 旧形状落进通用 else 只 error 一行：水位与积压游标都不动 ⇒ 同一批每 30 秒无限 422，
 * 且 applyData 永不执行——这台连服务端下行都收不到，同步静默停摆、唯一痕迹是
 * console.error。本批里的坏行（normalize 会抛的那几条）无论如何都同步不上去：
 * 提交水位把这一批让过去，新编辑照常上下行，坏行留在本机原样。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ ok: false, status: 422, text: async () => "服务端无法入库 3/6 条记录" })),
}));

import { apiFetch } from "@/lib/api-client";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";
import type { SyncData } from "../types";

const USER = "push-422-user";
const SYNC_TIME_KEY = `novel-reader-last-sync-time:${USER}`;
const LAST_PUSH_KEY = `novel-reader-last-push-time:${USER}`;

const mockFetch = vi.mocked(apiFetch);

function newClient() {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem(SYNC_TIME_KEY, "0");
  localStorage.removeItem(LAST_PUSH_KEY);
  const client = new SyncClient();
  client.start({
    gatherChanges: async (): Promise<GatherResult> => ({
      data: { summaries: [{ id: "bad-1", novelId: "n1", updatedAt: 5_000 }] } as Partial<SyncData>,
      hasMore: false,
      maxUpdatedAt: 5_000,
    }),
    applyData: async () => {},
    isAiRunning: () => false,
    onKicked: () => {},
  });
  return client;
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockClear();
});

describe("push 422 的收敛（P2）", () => {
  it("整趟被拒 ⇒ 本批让过：水位推进、last-push-time 落盘、这一趟算成功（不许无限 422 停摆）", async () => {
    const client = newClient();
    expect(await client.syncOnce({ force: true })).toBe(true);

    expect(localStorage.getItem(SYNC_TIME_KEY), "水位不推进＝同一批每 30s 无限 422").not.toBe("0");
    expect(localStorage.getItem(LAST_PUSH_KEY), "last-push-time 不落＝GC 水位也跟着冻住").not.toBeNull();
    client.stop();
  });
});
