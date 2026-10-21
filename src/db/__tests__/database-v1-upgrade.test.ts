/**
 * 旧存档 v1 → v7 的真升级（B5 ＋ A5）。
 *
 * 现有 `old-archive-fields` 只在**当前 schema**里摆旧字段，Dexie 的 upgrade 路径
 * 一次都没跑过：v1 建库、写行、关库，再由产品自己的 UserDB 打开。要验的四件事：
 *  ① 老行一条不丢；
 *  ② 老行缺的新字段保持"不知道"（不许补成 false/0）；
 *  ③ v3/v4/v6 新加的表真的建出来了，能写能读；
 *  ④ **v7 那一趟正文搬家**（A5）：正文从目录行摘干、逐章落进 `chapterBodies`，
 *     缺 `endOffset` 的老行按正文字数补上——搬家只能按主键逐章比字节，"行数对得上"证明不了没搬错。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { createHash } from "node:crypto";
import { describe, it, expect, afterAll } from "vitest";

const USER = `legacy-v1-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
const DB_NAME = `ai-novel-reader-${USER}`;
const NOVEL = "legacy-novel";
const SUMMARY = "legacy-summary";
const NOTE = "legacy-note";

function sha(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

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
// 第二老行**故意缺 endOffset**：v7 那趟要按正文长度补它，这一格只有从旧那侧写下的字节才量得到。
// 同一行再带一格**新版类型里没有的字段**（`legacyExtra`）：迁移是"整行照抄再摘正文"，
// 逐字段重建会把这种格子静默抹掉——掉了不报错，症状是"升级之后某个界面少了一样东西"。
// 注：v1 那一版没有 `deleted` 字段——这一行同时钉住"老行缺的新字段保持 undefined"和"补齐 endOffset"。
await legacy.table("chapters").put({
  id: "legacy-ch1", novelId: NOVEL, index: 1, title: "第二章", content: "旧正文第二段很长",
  startOffset: 0, legacyExtra: "旧版留下的一格",
});
await legacy.table("summaries").put({
  id: SUMMARY, novelId: NOVEL, chapterId: "legacy-ch0", chapterTitle: "第一章",
  content: "旧摘要", tokensUsed: 7, createdAt: 100, updatedAt: 150, type: "chapter",
});
await legacy.table("notes").put({
  id: NOTE, novelId: NOVEL, chapterId: "legacy-ch0", chapterTitle: "第一章",
  content: "旧笔记", source: "user", sourceLabel: "", createdAt: 100, updatedAt: 150,
});
// 搬家之前的指纹，从这里取——升级之后再算就来不及了。
const legacyCh0Content = "旧正文";
const legacyCh1Content = "旧正文第二段很长";
legacy.close();

const { getUserDB, setCurrentUser } = await import("../database");
setCurrentUser(USER);
const db = getUserDB();
await db.open();

afterAll(async () => {
  db.close();
  await Dexie.delete(DB_NAME);
});

describe("B5｜v1 存档升级到 v7", () => {
  it("老行一条不丢，索引仍查得到", async () => {
    expect(db.verno).toBe(7);

    expect((await db.novels.get(NOVEL))?.title).toBe("旧存档那本");
    expect(await db.chapters.where("novelId").equals(NOVEL).count()).toBe(2);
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

    // v7 那趟重写目录行时**不许**把没有的 `deleted` 补成 false（改成 false＝这章从"不知道"变成"没删"）
    const ch = await db.chapters.get("legacy-ch0");
    expect(ch?.deleted).toBeUndefined();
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

describe("A5｜v7 把正文从目录行搬进 chapterBodies", () => {
  it("每一章的正文逐章按 sha 比上升级前那串字节，目录行不再带正文", async () => {
    const expected: Record<string, string> = {
      "legacy-ch0": legacyCh0Content,
      "legacy-ch1": legacyCh1Content,
    };
    const ids = await db.chapters.toCollection().primaryKeys();
    expect(ids.length, "目录一条都不许在搬家中丢掉").toBe(2);
    for (const id of ids) {
      const key = String(id);
      const body = await db.chapterBodies.get(key);
      expect(body, `${key} 的正文没搬过来`).toBeTruthy();
      // 逐章比指纹，不是比"行数相等"：把两章正文互换、或整本只搬第一章，行数判据都还绿。
      expect(sha(body!.content), `${key} 的正文内容与升级前不是同一串`).toBe(sha(expected[key]));
      expect(body!.novelId).toBe(NOVEL);
      const row = await db.chapters.get(key) as unknown as Record<string, unknown>;
      expect("content" in row, `${key} 那一行目录里还留着正文＝白拆一趟`).toBe(false);
    }
  });

  it("老行缺的 endOffset 按正文字数补齐，已有的一个都不许改", async () => {
    expect((await db.chapters.get("legacy-ch0"))?.endOffset).toBe(3);
    expect((await db.chapters.get("legacy-ch1"))?.endOffset).toBe(legacyCh1Content.length);
    expect((await db.chapters.get("legacy-ch0"))?.startOffset).toBe(0);
  });

  it("迁移不许顺手丢掉类型里没有的老字段", async () => {
    const row = await db.chapters.get("legacy-ch1") as unknown as Record<string, unknown>;
    expect(row.legacyExtra, "整行照抄再摘正文：逐字段重建会把这一格静默抹掉").toBe("旧版留下的一格");
    expect(row.id).toBe("legacy-ch1");
    expect(row.novelId).toBe(NOVEL);
    expect(row.title).toBe("第二章");
    expect(row.index).toBe(1);
  });

  it("摘掉正文那一格之后，旧版本那扇门不许再把正文写回目录行（静态判据）", async () => {
    // 迁移本体只有这一处入口：产品侧任何一处往 `chapters` 写 `content` 都会造出"两处正文、读的是空的那处"。
    // 这一条不靠运行期——运行期只有真跑过升级才有读数，而 TS 类型已经把 20 个写点扫过一遍了。
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "../database.ts"), "utf8");
    const v7 = src.slice(src.indexOf("this.version(7)"));
    expect(v7, "v7 那一版必须声明 chapterBodies 表").toContain("chapterBodies: \"id, novelId\"");
    // 升级里"覆盖回目录行"的那一批必须是摘掉正文的行：拿 `content` 原样 bulkPut 回去就是没拆
    expect(v7).toContain("const stripped");
    expect(v7).not.toMatch(/chapters\.bulkPut\(\[\s*\{[^}]*content:/);
  });
});
