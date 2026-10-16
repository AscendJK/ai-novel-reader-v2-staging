/**
 * gatherChanges 的分批契约测试（round 2 批次 1 / R-01）
 *
 * 这里守的是"增量收集游标绝不能越过还没推的记录"这条不变量。
 * round 1 修分页死循环时把游标改成了"本批四表 updatedAt 的最大值"，而每张表
 * 各自截断 50 条——只要有一张表的一条新记录时间戳更大，游标就会跳过其他表
 * 尚未推送的积压，且水位随后提交 → 那些记录永久不再上行（无任何报错）。
 */

import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { gatherChanges, type GatherResult } from "../sync-bridge";
import { setCurrentUser, deleteUserDB, getUserDB, sharedDB } from "@/db/database";
import { markRetired, pruneRetired } from "../retired-books";

const USER = "cursor-tester";
const BATCH = 50;

/** sync-client.ts 推进游标的方式：pushFloor = 上一批返回的保守游标，
 *  并把上一批推过的记录连同**当时那一版的时间戳**加入排除集（见 settleAfterPush）。
 *  带版本是必需的（R3-4）：只按 id 排除的话，批次间隙被编辑过的那条，新版本会被
 *  连同旧版本一起排除、随后水位一跃而过 ⇒ 永久推不上后端。 */
function pushedVersionsOf(gathered: GatherResult): Map<string, number> {
  const d = gathered.data;
  return new Map<string, number>(
    [...(d.summaries ?? []), ...(d.notes ?? []), ...(d.maps ?? []), ...(d.graphs ?? [])]
      .map((row) => [row.id, row.updatedAt] as [string, number]),
  );
}

async function seed(
  rows: { summaries?: number[]; notes?: number[]; maps?: number[]; graphs?: number[] }
) {
  const udb = getUserDB();
  let n = 0;
  const put = async (table: "summaries" | "notes" | "maps" | "graphs", timestamps: number[]) => {
    for (const updatedAt of timestamps) {
      const id = `${table}-${n++}`;
      const base = { id, novelId: "novel-1", updatedAt, createdAt: 1, content: "c", data: {} as unknown };
      if (table === "summaries") await udb.summaries.put({ ...base, type: "chapter", chapterId: "c1" } as never);
      else if (table === "notes") await udb.notes.put({ ...base, chapterId: "c1", source: "user" } as never);
      else if (table === "maps") await udb.maps.put({ ...base, novelId: id } as never);
      else await udb.graphs.put({ ...base, novelId: id } as never);
    }
  };
  for (const key of ["summaries", "notes", "maps", "graphs"] as const) {
    if (rows[key]) await put(key, rows[key]!);
  }
}

const seq = (count: number, start: number, step = 1) =>
  Array.from({ length: count }, (_, i) => start + i * step);

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
});

afterEach(async () => {
  await deleteUserDB(USER).catch(() => {});
  localStorage.removeItem("sync-username");
});

/**
 * R3-10（第三轮对抗式复审，P2）：推设置时遍历的是**整张 `sharedDB.settings`**（只滤敏感键与
 * character-graph），不按用户分。同一台浏览器住着两个本机用户时，A 的一推会把 B 的非敏感设置
 * 送到 A 的后端账号上，落库侧还会长成 `key:B:A` 这种没人读的键。
 */
describe("推设置只带自己那一份（R3-10）", () => {
  it("别人名下的设置不许跟着这一趟上到我的后端账号", async () => {
    try {
      localStorage.setItem("novel-reader-local-users", JSON.stringify([USER, "bystander"]));
      await sharedDB.settings.bulkPut([
        { key: "theme", value: "dark" },
        { key: `reading-theme:${USER}`, value: "sepia" },
        { key: "reading-theme:bystander", value: "别人的口味" },
        { key: `api-providers:${USER}`, value: [{ apiKey: "sk-绝不外流" }] },
      ]);

      const r = await gatherChanges(0);
      const s = r.data.settings ?? {};
      expect(s["theme"], "不带用户后缀的照旧要推").toBe("dark");
      expect(s[`reading-theme:${USER}`], "我自己那一份照旧要推").toBe("sepia");
      expect(s["reading-theme:bystander"], "别人的那一份不许上到我的账号").toBeUndefined();
      expect(s[`api-providers:${USER}`], "钥匙那条老规矩还在").toBeUndefined();
    } finally {
      await sharedDB.settings.clear();
      localStorage.removeItem("novel-reader-local-users");
    }
  });
});

describe("gatherChanges 分批游标不变量", () => {
  it("两张表都有积压时，游标不得越过未推送的记录", async () => {
    // 51 条旧摘要（100..150）+ 1 条很新的地图（10000）
    await seed({ summaries: seq(51, 100), maps: [10000] });

    const first = await gatherChanges(0);
    expect(first.data.summaries).toHaveLength(BATCH);
    expect(first.hasMore).toBe(true);

    const second = await gatherChanges(first.maxUpdatedAt, pushedVersionsOf(first));
    const ids = (second.data.summaries as { id: string }[]).map((s) => s.id);
    // 第 51 条摘要必须还能被收集到
    expect(ids).toContain("summaries-50");
  });

  it("游标推进后仍会重复取到未积压表的内容也不算错，但不得丢记录", async () => {
    // 摘要 120 条 + 笔记 3 条，笔记时间戳穿插在摘要之间
    await seed({ summaries: seq(120, 1000), notes: [1050, 1090, 5000] });

    const seen = new Set<string>();
    let floor = 0;
    let exclude: ReadonlyMap<string, number> | undefined;
    for (let round = 0; round < 12; round++) {
      const g = await gatherChanges(floor, exclude);
      for (const s of g.data.summaries as { id: string }[]) seen.add(s.id);
      for (const s of g.data.notes as { id: string }[]) seen.add(s.id);
      if (!g.hasMore) break;
      exclude = pushedVersionsOf(g);
      floor = g.maxUpdatedAt;
    }
    expect(seen.size).toBe(123); // 120 摘要 + 3 笔记，一条都不能少
  });

  it("同一毫秒超过一批时，靠边界排除集把剩余记录推完", async () => {
    await seed({ summaries: seq(BATCH + 10, 500, 0) }); // 全部 updatedAt=500

    const first = await gatherChanges(0);
    expect(first.data.summaries).toHaveLength(BATCH);
    const second = await gatherChanges(first.maxUpdatedAt, pushedVersionsOf(first));
    expect((second.data.summaries as unknown[]).length).toBe(10);
    expect(second.hasMore).toBe(false);
  });

  it("恰好一批不算 hasMore，且此时游标就是本批真实最大值", async () => {
    await seed({ summaries: seq(BATCH, 200) });
    const exact = await gatherChanges(0);
    expect(exact.hasMore).toBe(false);
    expect(exact.maxUpdatedAt).toBe(200 + BATCH - 1);
  });

  it("软删记录仍要被收集（删除必须跨设备传播）", async () => {
    const udb = getUserDB();
    await udb.notes.put({
      id: "note-deleted", novelId: "novel-1", content: "c", source: "user",
      createdAt: 1, updatedAt: 700, deleted: 700,
    } as never);
    const g = await gatherChanges(0);
    const ids = (g.data.notes as { id: string }[]).map((n) => n.id);
    expect(ids).toContain("note-deleted");
  });

  /**
   * R3-4（第三轮对抗式复审，P1）：排除集原先只按 **id**，于是"批次间隙被编辑过的那条"
   * 会连同它的新版本一起被排除；随后积压清空、水位一跃而过（`settleAfterPush` 用
   * `gatherStartedAt` 当水位），那一版**永久推不上后端**，两侧都只看到成功。
   */
  it("批次间隙被编辑过的那条，下一批必须仍然收到（排除要按版本，不许只按 id）", async () => {
    await seed({ summaries: seq(3, 1000) });
    const first = await gatherChanges(0);
    const edited = (first.data.summaries ?? [])[0] as { id: string; updatedAt: number };
    const exclude = pushedVersionsOf(first);

    // 推完之后（批与批之间）用户改了其中一条：时间戳变大，内容也变了
    const newer = first.maxUpdatedAt + 500;
    await getUserDB().summaries.put({ ...edited, content: "改过的正文", updatedAt: newer } as never);

    const second = await gatherChanges(first.maxUpdatedAt, exclude);
    const hit = (second.data.summaries ?? []).find((r) => r.id === edited.id) as
      | { content: string; updatedAt: number }
      | undefined;
    expect(hit, "编辑过的那条被按 id 排除了：它的新版本永久推不上后端").toBeTruthy();
    expect(hit!.content).toBe("改过的正文");
  });

  it("对照臂：没被改过的那条，下一批不许被重复推上去", async () => {
    await seed({ summaries: seq(3, 1000) });
    const first = await gatherChanges(0);
    const untouched = (first.data.summaries ?? [])[1] as { id: string };

    const second = await gatherChanges(first.maxUpdatedAt, pushedVersionsOf(first));
    const ids = (second.data.summaries ?? []).map((r) => r.id);
    expect(ids, "没改过的那条被重复收集了（排除集没生效）").not.toContain(untouched.id);
  });
});

/**
 * H7（2026-10-15 夜制作人拍「可以扩」）：**这台说不要的那几本，它们名下的行不许再往服务器推**。
 *
 * 为什么要有这一刀：管理页把一本书从服务器删掉之后，还留着它的设备下一次有新改动就会把这些行推上去，
 * 后端判成孤儿（`server/sync-handler.js:250`）⇒ `handleOrphaned` 把整本书+章节补传回去 ⇒ **那次删除白删**。
 * 记号的两个来源都是"这台说过不要它了"：书架删除那一刻（R4-5）与 H7 确认框里用户点了【取消】。
 *
 * 两臂：①退役那本的行不在 payload 里 ②**对照臂**——没退役那一本的行照旧在（不然这一条可能是"什么都没收集"的恒真）。
 */
describe("H7｜退役那几本的行不进 payload（对照臂：没退役的照进）", () => {
  it("退役 novel-1 ⇒ 它那几行一条都不在；novel-2 的那几行照旧在", async () => {
    const udb = getUserDB();
    const note = (id: string, novelId: string, updatedAt: number) =>
      udb.notes.put({ id, novelId, updatedAt, createdAt: 1, content: "c", chapterId: "c1", source: "user" } as never);
    await note("n-1", "novel-1", 1000);
    await note("n-2", "novel-2", 2000);
    // 进度那一份是 JSON（键＝本机 novelId），也得按同一枚记号过滤
    localStorage.setItem(`novel-reader-positions:${USER}`, JSON.stringify({
      "novel-1": { chapterId: "c1", chapterIndex: 1, updatedAt: 1000 },
      "novel-2": { chapterId: "c1", chapterIndex: 2, updatedAt: 2000 },
    }));
    markRetired("novel-1");

    const g = await gatherChanges(0);

    expect((g.data.notes ?? []).map((r) => r.id), "退役那本的行被推上去 ⇒ 后端当孤儿 ⇒ 整本复活").toEqual(["n-2"]);
    expect(Object.keys((g.data.progress?.readingPositions ?? {}) as Record<string, unknown>)).toEqual(["novel-2"]);

    pruneRetired(new Set());   // 收尾：这一档的 beforeEach 不清 localStorage，别把记号漏给下一条
  });
});
