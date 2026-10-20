/**
 * 旧存档 v1 → v6 的真升级（B5）。
 *
 * 现有 `old-archive-fields` 只在**当前 schema**里摆旧字段，Dexie 的 upgrade 路径
 * 一次都没跑过：v1 建库、写行、关库，再由产品自己的 UserDB 打开。要验的三件事：
 *  ① 老行一条不丢；
 *  ② 老行缺的新字段保持"不知道"（不许补成 false/0）；
 *  ③ v3/v4/v6 新加的表真的建出来了，能写能读。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { describe, it, expect, afterAll } from "vitest";

const USER = `legacy-v1-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
const DB_NAME = `ai-novel-reader-${USER}`;
const NOVEL = "legacy-novel";
const SUMMARY = "legacy-summary";
const NOTE = "legacy-note";

const legacy = new Dexie(DB_NAME);
legacy.version(1).stores({
  novels: "id, createdAt",
  chapters: "id, novelId, index",
  summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type]",
  notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
});
await legacy.open();
await legacy.table("novels").put({
  id: NOVEL, title: "旧存档那本", author: "旧作者", fileName: "old.txt", fileFormat: "txt",
  totalChars: 12, createdAt: 100, updatedAt: 200,
});
await legacy.table("chapters").put({
  id: "legacy-ch0", novelId: NOVEL, index: 0, title: "第一章", content: "旧正文",
  startOffset: 0, endOffset: 3,
});
await legacy.table("summaries").put({
  id: SUMMARY, novelId: NOVEL, chapterId: "legacy-ch0", chapterTitle: "第一章",
  content: "旧摘要", tokensUsed: 7, createdAt: 100, updatedAt: 150, type: "chapter",
});
await legacy.table("notes").put({
  id: NOTE, novelId: NOVEL, chapterId: "legacy-ch0", chapterTitle: "第一章",
  content: "旧笔记", source: "user", sourceLabel: "", createdAt: 100, updatedAt: 150,
});
legacy.close();

const { getUserDB, setCurrentUser } = await import("../database");
setCurrentUser(USER);
const db = getUserDB();
await db.open();

afterAll(async () => {
  db.close();
  await Dexie.delete(DB_NAME);
});

describe("B5｜v1 存档升级到 v6", () => {
  it("老行一条不丢，索引仍查得到", async () => {
    expect(db.verno).toBe(6);

    expect((await db.novels.get(NOVEL))?.title).toBe("旧存档那本");
    expect(await db.chapters.where("novelId").equals(NOVEL).count()).toBe(1);
    expect((await db.summaries.get(SUMMARY))?.content).toBe("旧摘要");
    expect((await db.notes.get(NOTE))?.content).toBe("旧笔记");
    // v2 加的复合索引必须真的可用（不是只有主键还能查）
    expect(await db.summaries.where("[novelId+type]").equals([NOVEL, "chapter"]).count()).toBe(1);
  });

  it("老行缺的新字段保持 undefined，不许补成 false/0/hash", async () => {
    const novel = await db.novels.get(NOVEL);
    expect(novel?.chapterCount).toBeUndefined();
    expect(novel?.contentHash).toBeUndefined();

    const summary = await db.summaries.get(SUMMARY);
    expect(summary?.truncated).toBeUndefined();
    expect(summary?.usedFallback).toBeUndefined();
    expect(summary?.deleted).toBeUndefined();
  });

  it("v3/v4/v6 新加的三张表建出来了，能写能读", async () => {
    await db.maps.put({ id: NOVEL, novelId: NOVEL, data: { v: 1 }, createdAt: 1, updatedAt: 2 });
    await db.graphs.put({ id: NOVEL, novelId: NOVEL, data: { nodes: [] }, createdAt: 1, updatedAt: 2 });
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    await db.cloudPendingBlobs.put({ hash: "legacy-hash", novelId: NOVEL, fileName: "old.txt", bytes, savedAt: 3 });

    expect(await db.maps.get(NOVEL)).toBeTruthy();
    expect(await db.graphs.get(NOVEL)).toBeTruthy();
    const pending = await db.cloudPendingBlobs.get("legacy-hash");
    expect(new Uint8Array(pending!.bytes)).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});
