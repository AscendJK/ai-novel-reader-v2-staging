/**
 * 地图/图谱的本地落库与墓碑，以及按章清笔记。
 *
 * 这三只手一直在同步链里被调用，但单测里 `saveMap/saveGraph/deleteMap/deleteGraph/
 * deleteNotesByChapter` 的函数命中都是 0（云与摘要测试都把 repositories 桩掉了）。
 * 墓碑语义错了不是报错，是**删掉的地图/图谱下一趟同步又回来**，或者重新生成后
 * 云端那一格永远被 `deleted` 挡着。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  saveMap, loadMap, deleteMap, saveGraph, loadGraph, deleteGraph,
  saveNote, saveSummary, saveSummaryDeduped, deleteNotesByChapter,
} from "@/db/repositories";
import { getUserDB, setCurrentUser } from "@/db/database";

const USER = "repo-maps-user";
const NOVEL = "repo-n1";

const MAP = { places: [{ id: "p1", name: "渡口" }] } as never;
const GRAPH = { nodes: [{ id: "a", group: "主角", description: "主角" }], edges: [] } as never;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.maps, db.graphs, db.notes].map((t) => t.clear()));
});

describe("saveMap / deleteMap", () => {
  it("保存保留 createdAt、只刷 updatedAt 与内容", async () => {
    await saveMap(NOVEL, MAP);
    const first = (await getUserDB().maps.get(NOVEL))!;
    await new Promise((r) => setTimeout(r, 2));
    await saveMap(NOVEL, { places: [{ id: "p2", name: "新城" }] } as never);
    const second = (await getUserDB().maps.get(NOVEL))!;

    expect(second.id).toBe(NOVEL);
    expect(second.createdAt, "重画地图不是新建一张，createdAt 不许跟着刷新").toBe(first.createdAt);
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
    expect((second.data as { places: { name: string }[] }).places[0].name).toBe("新城");
  });

  it("删除写墓碑：load 读不到、行还留着（同步要看见这次删除）", async () => {
    await saveMap(NOVEL, MAP);
    await deleteMap(NOVEL);

    expect((await loadMap(NOVEL)).data, "墓碑存在时界面必须当没有").toBeNull();
    const row = (await getUserDB().maps.get(NOVEL)) as { deleted?: number };
    expect(row, "物理删行＝删除语义永远同步不出去").toBeTruthy();
    expect(row.deleted).toBeGreaterThan(0);
  });

  it("重新保存能把墓碑翻回来（重新生成地图之后要读得到）", async () => {
    await saveMap(NOVEL, MAP);
    await deleteMap(NOVEL);
    await saveMap(NOVEL, MAP);

    const loaded = await loadMap(NOVEL);
    expect(loaded.data).toBeTruthy();
    const row = (await getUserDB().maps.get(NOVEL)) as { deleted?: number };
    expect(row.deleted).toBeUndefined();
  });

  it("从没保存过时 delete 是空操作，不造一行假墓碑", async () => {
    await deleteMap(NOVEL);
    expect(await getUserDB().maps.get(NOVEL)).toBeUndefined();
  });

  it('写不进去时返回 false，而且那行确实没被盖墓碑', async () => {
    // iOS 存储满／另一页把库关掉时 put 会 reject。以前这里只 console.error 回 void，
    // 数据管理那一屏于是把「没删掉」当「删掉了」收行并推云——刷新一次幽灵复活。
    await saveMap(NOVEL, MAP);
    const db = getUserDB();
    const real = db.maps.put.bind(db.maps);
    db.maps.put = (async () => {
      throw Object.assign(new Error("QuotaExceededError: 存储已满"), { name: "QuotaExceededError" });
    }) as unknown as typeof db.maps.put;

    expect(await deleteMap(NOVEL)).toBe(false);
    const row = (await db.maps.get(NOVEL)) as { deleted?: number };
    expect(row.deleted, '失败了却把墓碑写了一半').toBeUndefined();

    db.maps.put = real as typeof db.maps.put;
    expect(await deleteMap(NOVEL), '恢复以后应当删得动').toBe(true);
  });
});

describe("saveGraph / deleteGraph", () => {
  it("保存保留 createdAt；删除写墓碑；重新保存翻回", async () => {
    await saveGraph(NOVEL, GRAPH);
    const first = (await getUserDB().graphs.get(NOVEL))!;
    await new Promise((r) => setTimeout(r, 2));
    await saveGraph(NOVEL, { nodes: [{ id: "b", group: "配角", description: "配角" }], edges: [] } as never);
    const second = (await getUserDB().graphs.get(NOVEL))!;
    expect(second.createdAt).toBe(first.createdAt);
    expect((second.data as { nodes: { id: string }[] }).nodes[0].id).toBe("b");

    await deleteGraph(NOVEL);
    expect((await loadGraph(NOVEL)).data).toBeNull();
    expect(((await getUserDB().graphs.get(NOVEL)) as { deleted?: number }).deleted).toBeGreaterThan(0);

    await saveGraph(NOVEL, GRAPH);
    expect((await loadGraph(NOVEL)).data).toBeTruthy();
    expect(((await getUserDB().graphs.get(NOVEL)) as { deleted?: number }).deleted).toBeUndefined();
  });

  it('生成结果存不进去时 saveGraph/saveMap 返回 false（调用方得当场说一句）', async () => {
    // 生成的那一份只在内存里，落库失败又没人报 ⇒ 屏上有、刷新就没，用户以为存住了
    const db = getUserDB();
    const realGraph = db.graphs.put.bind(db.graphs);
    const realMap = db.maps.put.bind(db.maps);
    const boom = () => async () => { throw new Error("QuotaExceededError"); };
    db.graphs.put = boom() as unknown as typeof db.graphs.put;
    db.maps.put = boom() as unknown as typeof db.maps.put;
    expect(await saveGraph(NOVEL, GRAPH)).toBe(false);
    expect(await saveMap(NOVEL, MAP)).toBe(false);
    db.graphs.put = realGraph as typeof db.graphs.put;
    db.maps.put = realMap as typeof db.maps.put;
    expect(await saveGraph(NOVEL, GRAPH), '恢复以后应当存得进去').toBe(true);
  });
});

describe("deleteNotesByChapter", () => {
  it("只给这一章的笔记盖墓碑，别的章原样；已经删过的那条不重写时间", async () => {
    const base = {
      novelId: NOVEL, chapterTitle: "第1章", source: "user" as const, sourceLabel: null,
      content: "笔记", createdAt: 1, updatedAt: 1,
    };
    await saveNote({ ...base, id: "n-ch0-a", chapterId: "ch0" } as never);
    await saveNote({ ...base, id: "n-ch0-b", chapterId: "ch0" } as never);
    await saveNote({ ...base, id: "n-ch1", chapterId: "ch1" } as never);
    // 已经删过的一条：时间戳要冻在旧值
    await getUserDB().notes.put({
      ...base, id: "n-old", chapterId: "ch0", deleted: 123, updatedAt: 123,
    } as never);

    await deleteNotesByChapter(NOVEL, "ch0");

    const rows = await getUserDB().notes.toArray();
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("n-ch0-a")?.deleted).toBeGreaterThan(0);
    expect(byId.get("n-ch0-b")?.deleted).toBeGreaterThan(0);
    expect(byId.get("n-ch1")?.deleted, "别的章的笔记不许被顺手删").toBeUndefined();
    expect(byId.get("n-old")?.deleted, "已删过的不许重写墓碑时间（会让它永远等不到 GC）").toBe(123);
    expect(byId.get("n-old")?.updatedAt).toBe(123);
  });
});

// 第八轮 P2：saveSummary/saveNote 旧契约吞错——put 失败只 console.error，调用方当成功
// （savedCount 照加、界面报成功、刷新即丢）。改成与 saveMap/saveGraph 同一口径的 boolean。
describe("saveSummary/saveNote 的 boolean 契约", () => {
  it("put 失败 ⇒ 返回 false；成功 ⇒ true", async () => {
    const db = getUserDB();
    const sumSpy = vi.spyOn(db.summaries, "put").mockRejectedValueOnce(new Error("quota"));
    await expect(saveSummary({
      id: "s-x", novelId: NOVEL, chapterId: "c1", chapterTitle: "t", content: "b",
      tokensUsed: 0, createdAt: 1, updatedAt: 1, type: "chapter",
    } as never)).resolves.toBe(false);
    sumSpy.mockRestore();

    const noteSpy = vi.spyOn(db.notes, "put").mockRejectedValueOnce(new Error("quota"));
    await expect(saveNote({
      id: "n-x", novelId: NOVEL, chapterId: "c1", chapterTitle: "t", content: "b",
      source: "manual", sourceLabel: "手动", createdAt: 1, updatedAt: 1,
    } as never)).resolves.toBe(false);
    noteSpy.mockRestore();

    await expect(saveSummary({
      id: "s-ok", novelId: NOVEL, chapterId: "c1", chapterTitle: "t", content: "b",
      tokensUsed: 0, createdAt: 1, updatedAt: 1, type: "chapter",
    } as never)).resolves.toBe(true);
  });
});

// 第八轮 P2（制作人拍板④）：两标签并发总结同章——各自 uuid 落两条，云端各推一条、
// 界面只显示一条。saveSummaryDeduped 在 **IndexedDB 事务内**重查再写（同作用域事务
// 跨标签由浏览器串行）：后到者复用先到者的 id，内容 LWW 覆盖。不动 schema、不动 id 语义。
describe("saveSummaryDeduped 的事务内去重（第八轮 P2）", () => {
  it("并发双写同章 ⇒ 只落一行", async () => {
    const base = { novelId: NOVEL, chapterId: "c-race", type: "chapter" as const, chapterTitle: "t", tokensUsed: 0 };
    await Promise.all([
      saveSummaryDeduped({ ...base, content: "A" }),
      saveSummaryDeduped({ ...base, content: "B" }),
    ]);
    const rows = await getUserDB().summaries.where({ novelId: NOVEL, chapterId: "c-race", type: "chapter" }).toArray();
    expect(rows, "两条不同 uuid＝云端两份、界面一份").toHaveLength(1);
    expect(rows[0].content).toMatch(/^[AB]$/);
  });
});
