/**
 * 对抗复审 A4/C15/B9 的修复判据（2026-10-17 第二轮）：
 * ① progressSentSig 公式两处一致（progress.ts 的 sentSig 与独立模块同源——后端腿记账不许各改一半）；
 * ② 后端进度落地 → noteProgressSyncedFromServer 记账 → pushNovelProgress 判 unchanged 销账
 *    （同书同戳不再白推一发上云）；
 * ③ listCloudData/dropCloudCells 的查询串带 `owner_id=eq.<会话 sub>`（admin 也不例外）——
 *    admin pull 不再回全量、retreat 删书不把别人的格带走；
 * ④ 管理块盘点（fetchAdminInventory）**不受** owner 过滤影响（它就是要看全量）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { sharedDB, setCurrentUser, getUserDB } from "@/db/database";
import { createFakeCloud, FAKE_ACCOUNT, FAKE_ADMIN, fakeBook } from "../fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import { listCloudData, dropCloudCells, fetchAdminInventory, type CloudConfig } from "../client";
import { pullCloudProgress } from "../progress";
import { useNovelStore } from "@/stores/novel-store";
import { saveNovel, setNovelContentHash } from "@/db/repositories";

const USER = "reader";
const BOOK = fakeBook({ content_hash: "e".repeat(64), title: "过滤那本", body: "第1章 开。\n第2章 中。" });
const NOW = Date.now();

async function signInAs(account: { email: string; password: string }) {
  const fake = createFakeCloud({ accounts: [FAKE_ACCOUNT, FAKE_ADMIN], books: [BOOK] });
  const cfg: CloudConfig = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
  await saveCloudConfig(cfg);
  const signed = await signInCloud(cfg, account.email, account.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error("登录失败");
  await saveCloudSession(signed.session);
  return { fake, cfg, session: signed.session };
}

describe("owner 过滤（C15/B9 修复）", () => {
  beforeEach(async () => {
    localStorage.setItem("sync-username", USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
    await getUserDB().novels.clear();
    await getUserDB().chapters.clear();
    await useNovelStore.setState({ readingPositions: {} });
  });

  it("admin 会话 listCloudData 只回自己的行（RLS 全放行也不漏）", async () => {
    const { fake, cfg, session } = await signInAs(FAKE_ADMIN);
    // 别人的行（读者账号的）摆上云
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 0 }, owner_id: FAKE_ACCOUNT.sub });
    // 自己（admin）也有一格
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 1 }, owner_id: FAKE_ADMIN.sub });
    const rows = await listCloudData(cfg, session, "progress", { cloudFetch: fake.fetchImpl, includeDeleted: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].owner_id).toBe(FAKE_ADMIN.sub);
    expect((rows[0].json as { chapterIndex: number }).chapterIndex).toBe(1);
  });

  it("admin 退仓 dropCloudCells 不把别人的格带走", async () => {
    const { fake, cfg, session } = await signInAs(FAKE_ADMIN);
    fake.putData({ kind: "notes", key: BOOK.content_hash, json: { v: 1, items: [{ id: "a", content: "读者的笔记", updatedAt: NOW }] }, owner_id: FAKE_ACCOUNT.sub });
    fake.putData({ kind: "notes", key: BOOK.content_hash, json: { v: 1, items: [{ id: "b", content: "管理员的笔记", updatedAt: NOW }] }, owner_id: FAKE_ADMIN.sub });
    const gone = await dropCloudCells(cfg, session, "notes", [BOOK.content_hash], { cloudFetch: fake.fetchImpl });
    expect(gone).toHaveLength(1);
    expect(gone[0].owner_id).toBe(FAKE_ADMIN.sub);
    // 读者的格还在（用读者自己的会话列）
    const readerSigned = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (!readerSigned.ok) throw new Error("读者登录失败");
    const remaining = await listCloudData(cfg, readerSigned.session, "notes", { cloudFetch: fake.fetchImpl, includeDeleted: true });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].owner_id).toBe(FAKE_ACCOUNT.sub);
  });

  it("mergeAll 经 pull 的行只可能是自己的（同书不同 owner 的云行不进本机）", async () => {
    const { fake, cfg, session } = await signInAs(FAKE_ADMIN);
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 2, createdAt: NOW, updatedAt: NOW, chapters: [1, 2].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    // 读者的进度在第 1 章（戳新）
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 0, scrollTop: 5, chapterOffset: 0 }, owner_id: FAKE_ACCOUNT.sub, updated_at: new Date(NOW).toISOString() });
    await pullCloudProgress({ cloudFetch: fake.fetchImpl }, { cfg, session });
    // admin 本机没有被读者的进度污染（applied=0）
    expect(useNovelStore.getState().readingPositions.N1).toBeUndefined();
  });
});

describe("后端进度回声账（A4 修复）", () => {
  beforeEach(async () => {
    localStorage.setItem("sync-username", USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
  });

  it("noteProgressSyncedFromServer 记账后，pushNovelProgress 判 unchanged 不发公网", async () => {
    const { fake } = await signInAs(FAKE_ACCOUNT);
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 2, createdAt: NOW, updatedAt: NOW, chapters: [1, 2].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    // 本机进度：第 1 章、戳 NOW
    await useNovelStore.setState({ readingPositions: { N1: { chapterId: "N1-ch0", chapterIndex: 0, scrollTop: 7, chapterOffset: 0, updatedAt: NOW } } });
    // 后端送来的就是同一条 → 记账
    const { noteProgressSyncedFromServer } = await import("../progress");
    noteProgressSyncedFromServer(BOOK.content_hash, 0, 7, 0, NOW);
    const callsBefore = fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data")).length;
    const out = await (await import("../progress")).pushNovelProgress("N1", { cloudFetch: fake.fetchImpl });
    expect(out.status).toBe("unchanged");
    const callsAfter = fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data")).length;
    expect(callsAfter).toBe(callsBefore); // 一发都没多
  });

  it("签名公式独立模块单源：progress.ts 的 sentSig 与 progress-sig 同值", async () => {
    const { progressSentSig } = await import("../progress-sig");
    const { sentSig } = await import("../progress");
    const a = progressSentSig("k", 2, 0.5, undefined, 1700000000000);
    const b = sentSig("k", { chapterIndex: 2, scrollTop: 0.5, chapterOffset: undefined }, 1700000000000);
    expect(a).toBe(b);
  });

  it("静态：sync-bridge 引的是记账手（不发公网），公式两处同源", () => {
    const bridge = readFileSync("src/sync/sync-bridge.ts", "utf8");
    expect(bridge).toContain("noteProgressSyncedFromServer");
    // 不许直接 import 推手（那会绕过 useCloudProgressSync 的门）
    expect(bridge).not.toMatch(/pushNovelProgress|scheduleProgressPush/);
  });
});

describe("管理块盘点不受 owner 过滤影响（对照臂）", () => {
  beforeEach(async () => {
    localStorage.setItem("sync-username", USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
  });

  it("fetchAdminInventory 仍回全量（两 owner 各一行）", async () => {
    const { fake, cfg, session } = await signInAs(FAKE_ADMIN);
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: {}, owner_id: FAKE_ACCOUNT.sub });
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: {}, owner_id: FAKE_ADMIN.sub });
    const inv = await fetchAdminInventory(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(inv.dataRowsTotal).toBe(2);
    expect(inv.dataByOwner).toHaveLength(2);
  });
});
