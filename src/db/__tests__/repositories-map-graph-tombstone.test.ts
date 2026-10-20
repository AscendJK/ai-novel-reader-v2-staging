/**
 * 地图/图谱的本地落库与墓碑，以及按章清笔记。
 *
 * 这三只手一直在同步链里被调用，但单测里 `saveMap/saveGraph/deleteMap/deleteGraph/
 * deleteNotesByChapter` 的函数命中都是 0（云与摘要测试都把 repositories 桩掉了）。
 * 墓碑语义错了不是报错，是**删掉的地图/图谱下一趟同步又回来**，或者重新生成后
 * 云端那一格永远被 `deleted` 挡着。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import {
  saveMap, loadMap, deleteMap, saveGraph, loadGraph, deleteGraph,
  saveNote, deleteNotesByChapter,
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
