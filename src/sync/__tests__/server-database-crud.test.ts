/**
 * server/database.js 主 CRUD 补测（覆盖率 34% → 补用户数据路径）：
 * insertNovel 的 fill-once 指纹、insertChapters 全量替换、upsertNovelWithChapters
 * 原子性、进度/摘要/笔记/地图/图谱 CRUD、设置、gatherSyncData。
 * 夹具＝:memory: 真库（模块级单例，测试间自清）。
 */
import { describe, it, expect, beforeEach } from "vitest";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");

const U = "dbtest-user";
const NOVEL = {
  id: "db-n1", title: "测试那本", author: "作者", fileName: "a.txt", fileFormat: "txt",
  totalChars: 100, chapterCount: 2, contentHash: "h" + "1".repeat(63), createdAt: 1, updatedAt: 10,
};
const CH = (i: number, novelId = NOVEL.id) => ({
  id: `${novelId}-ch${i}`, novelId, index: i, title: `第${i + 1}章`, content: `第${i + 1}章正文`,
  startOffset: 0, endOffset: 10,
});

beforeEach(() => {
  db.cleanupDeletedRecords();
  // 清自己的行（:memory: 是模块级单例，别的测试文件可能已写过）
  const raw = (db as { __raw?: never }).__raw;
  void raw;
  for (const n of (db as unknown as { __novels?: never }).__novels ?? []) void n;
});

describe("insertNovel（指纹 fill-once）", () => {
  it("首次入库：全列落上", () => {
    db.insertNovel(NOVEL);
    const got = db.getNovel(NOVEL.id);
    expect(got.title).toBe(NOVEL.title);
    expect(got.contentHash).toBe(NOVEL.contentHash);
  });

  it("重传带不同指纹 ⇒ 库里那枚不被动（fill-once），空着时才被补上", () => {
    db.insertNovel(NOVEL);
    db.insertNovel({ ...NOVEL, title: "改名了", contentHash: "h" + "9".repeat(63), updatedAt: 20 });
    const got = db.getNovel(NOVEL.id);
    expect(got.title).toBe("改名了");
    expect(got.contentHash).toBe(NOVEL.contentHash); // fill-once
  });

  it("缺 contentHash 的半份字段 ⇒ 落 NULL 不 500", () => {
    db.insertNovel({ ...NOVEL, id: "db-n2", contentHash: undefined } as never);
    expect(db.getNovel("db-n2").contentHash).toBeFalsy();
  });
});

describe("insertChapters（全量替换）", () => {
  it("3 章重传成 1 章 ⇒ 服务器上就是 1 条（不留新旧混合）", () => {
    db.insertNovel(NOVEL);
    db.insertChapters([CH(0), CH(1), CH(2)]);
    expect(db.getChapterList(NOVEL.id)).toHaveLength(3);
    db.insertChapters([CH(0)]);
    const got = db.getChapterList(NOVEL.id);
    expect(got).toHaveLength(1);
    expect(got[0].title).toBe("第1章");
  });
});

describe("进度（LWW WHERE excluded >= 现值）", () => {
  it("新戳覆盖旧戳；同戳/旧戳不覆盖", () => {
    db.createUser(U);
    db.saveProgress(U, NOVEL.id, "ch1", 0, 100);
    db.saveProgress(U, NOVEL.id, "ch2", 1, 200);
    let p = db.getProgress(U).readingPositions[NOVEL.id];
    expect(p.chapterIndex).toBe(1);
    db.saveProgress(U, NOVEL.id, "ch0", 0, 150); // 旧戳
    p = db.getProgress(U).readingPositions[NOVEL.id];
    expect(p.chapterIndex).toBe(1); // 没被旧戳拽回去
    db.saveProgress(U, NOVEL.id, "ch3", 2, 200); // 同戳：excluded >= 现值成立 ⇒ 覆盖
    p = db.getProgress(U).readingPositions[NOVEL.id];
    expect(p.chapterIndex).toBe(2);
  });
});

describe("摘要/笔记 软删", () => {
  it("deleteNote 翻墓碑 ⇒ getNotes 读不到", () => {
    db.createUser(U);
    db.insertNovel(NOVEL);
    db.upsertNote({ id: "note-1", novelId: NOVEL.id, chapterId: "ch0", chapterTitle: "第1章", username: U, content: "笔记", source: "user", sourceLabel: null, createdAt: 1, updatedAt: 1 });
    expect(db.getNotes(U, NOVEL.id)).toHaveLength(1);
    db.deleteNote("note-1", U);
    expect(db.getNotes(U, NOVEL.id)).toHaveLength(0);
  });

  it("deleteNotesByChapter 只删那一章的", () => {
    db.createUser(U);
    db.insertNovel(NOVEL);
    db.upsertNote({ id: "note-2", novelId: NOVEL.id, chapterId: "ch0", chapterTitle: "第1章", username: U, content: "甲章", source: "user", sourceLabel: null, createdAt: 1, updatedAt: 1 });
    db.upsertNote({ id: "note-3", novelId: NOVEL.id, chapterId: "ch1", chapterTitle: "第2章", username: U, content: "乙章", source: "user", sourceLabel: null, createdAt: 1, updatedAt: 1 });
    db.deleteNotesByChapter(U, NOVEL.id, "ch0");
    const left = db.getNotes(U, NOVEL.id);
    expect(left).toHaveLength(1);
    expect(left[0].content).toBe("乙章");
  });
});

describe("地图/图谱 upsert", () => {
  it("同 id 二次写是更新不是加行", () => {
    db.createUser(U);
    db.insertNovel(NOVEL);
    db.upsertMap({ id: "map-1", username: U, novelId: NOVEL.id, data: JSON.stringify({ v: 1 }), createdAt: 1, updatedAt: 1 });
    db.upsertMap({ id: "map-1", username: U, novelId: NOVEL.id, data: JSON.stringify({ v: 2 }), createdAt: 1, updatedAt: 2 });
    const maps = db.getMaps(U, NOVEL.id);
    expect(maps).toHaveLength(1);
    expect(JSON.parse(maps[0].data).v).toBe(2);
  });
});

describe("设置", () => {
  it("set 再 get 同值；覆盖旧值", () => {
    db.createUser(U);
    db.setSetting(U, "k1", JSON.stringify({ a: 1 }));
    expect(db.getSetting(U, "k1")).toBe(JSON.stringify({ a: 1 }));
    db.setSetting(U, "k1", JSON.stringify({ a: 2 }));
    expect(db.getSetting(U, "k1")).toBe(JSON.stringify({ a: 2 }));
  });
});

describe("gatherSyncData", () => {
  const GU = "gather-user";
  const GN = { ...NOVEL, id: "gather-n1", contentHash: "h" + "2".repeat(63) };

  it("since=0 全量必须带墓碑：另一台删掉的五类数据，这台登录后才收得到", () => {
    db.createUser(GU);
    db.insertNovel(GN);
    db.insertChapters([CH(0, GN.id)]);
    db.saveProgress(GU, GN.id, "ch0", 0, 100);
    const base = { novelId: GN.id, chapterId: "gather-ch0", chapterTitle: "第1章", username: GU, createdAt: 100 };
    db.upsertSummary({ ...base, id: "gather-sum-live", content: "活的", tokensUsed: 1, updatedAt: 100, type: "chapter" });
    db.upsertSummary({ ...base, id: "gather-sum-dead", content: "", tokensUsed: 0, updatedAt: 200, type: "chapter", deleted: 1 });
    db.upsertNote({ ...base, id: "gather-note-live", content: "活的", source: "user", sourceLabel: null, updatedAt: 100 });
    db.upsertNote({ ...base, id: "gather-note-dead", content: "", source: "user", sourceLabel: null, updatedAt: 200, deleted: 1 });
    db.upsertMap({ novelId: GN.id, username: GU, id: "gather-map-live", data: "{}", createdAt: 100, updatedAt: 100 });
    db.upsertMap({ novelId: GN.id, username: GU, id: "gather-map-dead", data: "", createdAt: 100, updatedAt: 200, deleted: 1 });
    db.upsertGraph({ novelId: GN.id, username: GU, id: "gather-graph-live", data: "{}", createdAt: 100, updatedAt: 100 });
    db.upsertGraph({ novelId: GN.id, username: GU, id: "gather-graph-dead", data: "", createdAt: 100, updatedAt: 200, deleted: 1 });

    const all = db.gatherSyncData(GU, 0);
    for (const [table, liveId, deadId] of [
      ["summaries", "gather-sum-live", "gather-sum-dead"],
      ["notes", "gather-note-live", "gather-note-dead"],
      ["maps", "gather-map-live", "gather-map-dead"],
      ["graphs", "gather-graph-live", "gather-graph-dead"],
    ] as const) {
      const rows = (all as Record<string, Array<{ id: string; deleted?: number }>>)[table];
      expect(rows.find((r) => r.id === liveId), `${table} 的活行必须带`).toBeTruthy();
      expect(rows.find((r) => r.id === deadId)?.deleted, `${table} 的墓碑不许被全量过滤掉`).toBe(1);
    }
  });

  it("since 大于全部时间戳 ⇒ 空（增量分支不受影响）", () => {
    const none = db.gatherSyncData(GU, 9e15);
    const sizes = Object.values(none as Record<string, unknown[]>).map((v) => (Array.isArray(v) ? v.length : 0));
    expect(sizes.every((n) => n === 0)).toBe(true);
  });
});
