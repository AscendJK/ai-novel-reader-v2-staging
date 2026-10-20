/**
 * 并发竞态（点快一点 / 两页同时开就能撞到的形状）：
 * ① `syncOnce` 在飞时不并发跑第二趟（`syncing` 闸）——否则同一批变更会被推两遍、
 *    水位/游标被两趟交错改写。
 * ② `flushUnsent` 两趟并发：云端写是幂等 upsert，重复推不会打坏数据；**账本不许因此
 *    重复或丢失**（两趟都跑完 ⇒ 账清空、云上仍只有一行）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const gatherGate = vi.hoisted(() => ({ release: null as null | (() => void), entered: 0 }));

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import "fake-indexeddb/auto";
import { setCurrentUser, getUserDB } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
import { useNovelStore } from "@/stores/novel-store";
import { createFakeCloud, FAKE_ACCOUNT } from "@/cloud/fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "@/cloud/auth";
import { clearProgressSchedule } from "@/cloud/progress";
import { resetCloudSchedules } from "@/cloud/reset-schedules";
import { flushUnsent, loadUnsent, noteUnsent } from "@/cloud/unsent";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";

const mockFetch = vi.mocked(apiFetch);
const USER = "race-user";
const HASH = "9".repeat(64);

const makeGather = (): GatherResult => ({
  data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<import("../types").SyncData>,
  hasMore: false,
  maxUpdatedAt: 5_000,
});

beforeEach(() => {
  localStorage.clear();
  gatherGate.release = null;
  gatherGate.entered = 0;
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => ({
    ok: true, status: 200, json: async () => ({ merged: true, data: {} }),
  } as unknown as Response));
});

describe("syncOnce 在飞闸", () => {
  it("第一趟没跑完时第二趟直接 false（不发第二发 push、不并排改游标）", async () => {
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem("sync-token", "tok-1");
    localStorage.setItem(`novel-reader-last-sync-time:${USER}`, "0");

    let firstGatherEntered: () => void = () => {};
    const entered = new Promise<void>((r) => { firstGatherEntered = r; });
    const client = new SyncClient();
    client.start({
      gatherChanges: async () => {
        gatherGate.entered += 1;
        firstGatherEntered();
        await new Promise<void>((r) => { gatherGate.release = r; }); // 卡在第一趟里
        return makeGather();
      },
      applyData: async () => {},
      isAiRunning: () => false,
      onKicked: () => {},
    });

    const p1 = client.syncOnce({ force: true });
    await entered; // 确保第一趟已进入 syncing
    const second = await client.syncOnce({ force: true });
    expect(second, "在飞闸必须拦住第二趟").toBe(false);
    expect(gatherGate.entered, "第二趟连 gather 都不该跑").toBe(1);

    gatherGate.release?.();
    expect(await p1).toBe(true);
    const pushes = mockFetch.mock.calls.filter(([u]) => String(u).includes("/push"));
    expect(pushes, "全程只该有一发 push").toHaveLength(1);
    client.stop();
  });
});

describe("flushUnsent 并发两趟", () => {
  it("两趟同时补：账清空、云上仍只有一行（幂等写不被打坏）", async () => {
    setCurrentUser(USER);
    localStorage.setItem("sync-username", USER);
    const fake = createFakeCloud({ books: [] });
    const cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
    await saveCloudConfig(cfg);
    const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (signed.ok) await saveCloudSession(signed.session, USER);

    const db = getUserDB();
    await Promise.all([db.novels, db.chapters].map((t) => t.clear()));
    await saveNovel({
      id: "n1", title: "并发那本", fileName: "r.txt", fileFormat: "txt", totalChars: 10, createdAt: 1, updatedAt: 1,
      chapters: [{ id: "n1-ch0", novelId: "n1", index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
    } as never);
    await setNovelContentHash("n1", HASH);
    useNovelStore.setState({ readingPositions: { n1: { chapterId: "n1-ch0", chapterIndex: 1, updatedAt: 5 } } });
    clearProgressSchedule();
    resetCloudSchedules();
    noteUnsent("progress", HASH);

    const [a, b] = await Promise.all([flushUnsent({ cloudFetch: fake.fetchImpl }), flushUnsent({ cloudFetch: fake.fetchImpl })]);
    // 两趟都跑完了；账上不许残留、更不许凭空多出一条
    expect(loadUnsent()).toHaveLength(0);
    expect(a.pushed + b.pushed).toBeGreaterThanOrEqual(1);
    // 云上那一格仍然只有一行（同一 key upsert，不是插两行）
    const rows = fake.dataRows().filter((r) => r.kind === "progress" && r.key === HASH);
    expect(rows).toHaveLength(1);
  });
});
