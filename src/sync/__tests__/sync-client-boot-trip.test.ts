/**
 * `syncOnce` 把「这一趟的来头」交给 apply 的契约（2026-12-01 H7 修）。
 *
 * 为什么单独立一条：真浏览器上"问"永远排在"推"后面（`POST@513ms → 问@515ms → join@520ms`），
 * 根因是**趟内 apply 那一发从来不带 `bootTrip`**，于是它不问、直接补传；问发生在整趟结束之后。
 * 修法就是把这个事实一路传下去：`startSync → syncOnce({bootTrip}) → applyData(data, meta)
 * → syncJoinedNovels({bootTrip})`。这一条钉住链子的第二环（第一环由 hook 侧 ⑥ 钉，
 * 第三环由 hook 侧 ⑦ 与 H7 ①②③ 那组钉）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ merged: true, data: {} }) })),
}));

import { apiFetch } from "@/lib/api-client";
import "fake-indexeddb/auto";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";

const mockFetch = vi.mocked(apiFetch);
const USER = "boot-trip-user";

function newClient(onApply: (data: unknown, meta?: { bootTrip?: boolean }) => Promise<void>) {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem(`novel-reader-last-sync-time:${USER}`, "0");
  localStorage.removeItem(`novel-reader-last-push-time:${USER}`);
  const client = new SyncClient();
  client.start({
    gatherChanges: async (): Promise<GatherResult> => ({ data: { summaries: [] }, hasMore: false, maxUpdatedAt: 0 } as unknown as GatherResult),
    applyData: onApply as never,
    isAiRunning: () => false,
    onKicked: () => {},
  });
  return client;
}

/** push 回一批带数据的载荷，逼 apply 真的被调到 */
function respondWithData() {
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ merged: true, data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5000 }] } }),
  } as unknown as Response));
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockClear();
  respondWithData();
});

describe("syncOnce 把 bootTrip 交给 apply", () => {
  it("开机趟（bootTrip:true）⇒ apply 收到的 meta 里就是 true", async () => {
    const seen: Array<{ bootTrip?: boolean } | undefined> = [];
    const client = newClient(async (_d, meta) => { seen.push(meta); });

    await client.syncOnce({ force: true, bootTrip: true });

    expect(seen.length, "这一趟必须真的跑过 apply（不然下面那条 0 发是恒真）").toBeGreaterThan(0);
    expect(seen[0], "开机趟的标志没传下去 ⇒ apply 里那一发又是不问的补传").toEqual({ bootTrip: true });
  });

  it("定时器／心跳那一趟（不传）⇒ meta 是 false，不是 undefined（口径显式）", async () => {
    const seen: Array<{ bootTrip?: boolean } | undefined> = [];
    const client = newClient(async (_d, meta) => { seen.push(meta); });

    await client.syncOnce();

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toEqual({ bootTrip: false });
  });
});
