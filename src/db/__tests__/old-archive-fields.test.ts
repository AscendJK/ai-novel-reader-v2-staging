/**
 * 旧存档字段哨兵（薄版）：旧版本写下的记录**只有当初那几个字段**，新版 loader 必须
 * 仍然读得出、不崩、不被误判成"删掉了"。这道哨兵是升级路径的永久守卫——
 * 10-15 那次 v2.6.1→新版 的升级模拟是一次性的，没留成判据。
 *
 * 覆盖五类：书（无指纹）／章（无 deleted）／笔记（无 updatedAt/deleted）／
 * 摘要（无 updatedAt/deleted/usedFallback/truncated）／地图与图谱（无 deleted）。
 * 直接往 Dexie 摆"旧形状"行（绕开 save*，因为新版 save* 会补字段）。
 *
 * 不做组合矩阵：字段缺失的组合穷举大多重复同一句结论；真正难的旧 Dexie 版本升级
 * 要在真浏览器里跑（构建档 e2e 已有基建），单测演不出来。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { getUserDB, setCurrentUser } from "../database";
import {
  loadAllNovelMeta, loadNovel, loadNotes, loadAllNotes, loadSummaries,
  loadMap, loadGraph, setNovelContentHash, findShelfNovelByHash,
} from "../repositories";

const USER = "old-archive-user";
const N1 = "old-n1";

/** 2.x 早期的形状：只有当初那几个字段（有意不写后加的 contentHash/deleted/updatedAt/usedFallback/truncated） */
const OLD_NOVEL = {
  id: N1,
  title: "旧档那本",
  author: "",
  fileName: "old.txt",
  fileFormat: "txt",
  totalChars: 100,
  chapterCount: 2,           // 旧值可能不准：loader 要按章表重数
  createdAt: 1_000,
  updatedAt: 2_000,
};
/**
 * 2.x 早期的章形状。**A5 之后**：目录行不带正文，正文在 `chapterBodies`——
 * 真实的老档是经过 v7 迁移的（迁移会填好 `endOffset`、把正文搬到那张表），
 * 所以这里照"迁移之后该长的样子"摆，而不是摆一份运行时再也读不到的半份状态。
 */
const OLD_CHAPTER = {
  id: `${N1}-ch0`, novelId: N1, index: 0, title: "第一章",
  startOffset: 0, endOffset: 4,
};
const OLD_CHAPTER_BODY = { id: `${N1}-ch0`, novelId: N1, content: "旧档正文" };
const OLD_NOTE = {
  id: "old-note-1", novelId: N1, chapterId: `${N1}-ch0`, chapterTitle: "第一章",
  content: "旧笔记", source: "user", sourceLabel: null, createdAt: 3_000,
};
const OLD_SUMMARY = {
  id: "old-sum-1", novelId: N1, chapterId: `${N1}-ch0`, chapterTitle: "第一章",
  content: "旧摘要", tokensUsed: 12, createdAt: 4_000, type: "chapter",
};
const EMPTY_MAP = { layers: [], places: [], regions: [], forces: [] };

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.chapterBodies, db.notes, db.summaries, db.maps, db.graphs].map((t) => t.clear()));
  // 直接摆旧形状（as never：这几行故意缺新版字段）
  await db.novels.put({ ...OLD_NOVEL } as never);
  await db.chapters.put({ ...OLD_CHAPTER } as never);
  await db.chapterBodies.put({ ...OLD_CHAPTER_BODY } as never);
  await db.notes.put({ ...OLD_NOTE } as never);
  await db.summaries.put({ ...OLD_SUM_1() } as never);
  await db.maps.put({ id: N1, novelId: N1, data: EMPTY_MAP, createdAt: 5_000, updatedAt: 6_000 } as never);
  // 图谱：空 nodes 会被 sanitizeGraphData 当“没有图谱”（返回 null）——老档要真有节点
  await db.graphs.put({ id: N1, novelId: N1, data: { nodes: [{ id: "a", name: "甲" }], edges: [] }, createdAt: 5_000, updatedAt: 6_000 } as never);
});

function OLD_SUM_1() {
  return { ...OLD_SUMMARY };
}

describe("旧存档字段哨兵", () => {
  it("书：没有 contentHash 也能读；书架元数据回 contentHash=undefined（进补指纹名单），章数按章表重数", async () => {
    const metas = await loadAllNovelMeta();
    expect(metas).toHaveLength(1);
    const meta = metas[0];
    expect(meta.title).toBe("旧档那本");
    expect(meta.contentHash, "没有指纹＝undefined，不是空串也不是假值").toBeUndefined();
    expect(meta.chapterCount, "旧行的 chapterCount 写的是 2，实际只有 1 章：按章表重数").toBe(1);
  });

  it("书正文：loadNovel 读得出标题与章节内容（没有 deleted 字段不被当成删掉）", async () => {
    const novel = await loadNovel(N1);
    expect(novel).not.toBeNull();
    expect(novel?.title).toBe("旧档那本");
    expect(novel?.chapters).toHaveLength(1);
    expect(novel?.chapters[0].content).toBe("旧档正文");
  });

  it("笔记：没有 updatedAt/deleted 也读得出（deleted=undefined 不许被当墓碑）", async () => {
    const notes = await loadNotes(N1);
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toBe("旧笔记");
    expect(notes[0].deleted).toBeUndefined();
    expect(await loadAllNotes()).toHaveLength(1);
  });

  it("摘要：读得出；usedFallback/truncated 缺失时是 undefined，不许冒充 false", async () => {
    const sums = await loadSummaries(N1);
    expect(sums).toHaveLength(1);
    expect(sums[0].content).toBe("旧摘要");
    expect(sums[0].usedFallback).toBeUndefined();
    expect(sums[0].truncated).toBeUndefined();
  });

  it("地图/图谱：没有 deleted 也读得出", async () => {
    const map = await loadMap(N1);
    expect(map.data).not.toBeNull();
    const graph = await loadGraph(N1);
    expect(graph.data).not.toBeNull();
  });

  it("出口：补上指纹后离开补指纹名单、按指纹找得到这本（旧档升级的完整闭环）", async () => {
    expect((await loadAllNovelMeta())[0].contentHash).toBeUndefined();
    const HASH = "a".repeat(64);
    expect(await setNovelContentHash(N1, HASH)).toBe(true);
    expect((await loadAllNovelMeta())[0].contentHash).toBe(HASH);
    const hit = await findShelfNovelByHash(HASH);
    expect(hit?.id).toBe(N1);
  });
});
