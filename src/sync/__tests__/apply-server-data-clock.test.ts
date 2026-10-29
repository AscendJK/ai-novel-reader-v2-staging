// @vitest-environment jsdom
/**
 * 后端那条腿的**钟离谱兜底**（F7②／H10，2026-10-15 夜量到的那一格）。
 *
 * 病灶（实测四臂里的第④臂）：后端腿收包只比设备的 `updatedAt`、没有任何"那把钟坏了"的判断
 * ⇒ **一台钟快一天的设备永远赢**：它每次推上去的行都比对面新，对面较新的编辑被反复盖回去
 * （`PROBE ④钟快` 那一臂：本机刚写的被"对面钟快两天那台写的"盖掉）。云端那条腿早有这条规矩
 * （`effectiveProgressTime`），后端这半边没有——这一档就是给它补上，且**两条边界各一臂**。
 *
 * 判据三条，缺一条这条兜底就有洞：
 *  ①对照臂：对面那把戳**正常**且更新 ⇒ 照旧盖掉本机（不然"加个判断"可能变成"什么都不采信"）；
 *  ②对面那把戳**跑到未来超过一天** ⇒ 本机较旧的那条**留着**；
 *  ③本机**没有**这一行 ⇒ 照收（宁可留一条戳怪的，也别丢数据——这是兜底不是丢弃）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { applyServerData } from "../sync-bridge";
import { getUserDB, setCurrentUser } from "@/db/database";
import { useNovelStore } from "@/stores/novel-store";

const USER = "clock-guard-user";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

const note = (id: string, content: string, updatedAt: number) => ({
  id, novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
  content, source: "user" as const, sourceLabel: "", createdAt: 1, updatedAt,
});

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.notes, db.summaries, db.maps, db.graphs].map((t) => t.clear()));
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
});

describe("F7②｜后端腿的钟离谱兜底：对面那把戳跑到未来超过一天就不采信", () => {
  it("①对照臂：对面那把戳正常、且更新 ⇒ 照旧盖掉本机（兜底不许变成'什么都不采信'）", async () => {
    await getUserDB().notes.put(note("x", "本机旧的", NOW - 3 * DAY) as never);

    await applyServerData({ notes: [note("x", "对面较新", NOW - 1000)] } as never);

    const row = (await getUserDB().notes.get("x")) as { content?: string };
    expect(row?.content).toBe("对面较新");
  });

  it("②对面那把戳跑到未来两天 ⇒ 本机较旧的那条留着（不许'钟快的那台永远赢'）", async () => {
    await getUserDB().notes.put(note("y", "本机刚写的", NOW) as never);

    await applyServerData({ notes: [note("y", "对面钟快两天那台写的", NOW + 2 * DAY)] } as never);

    const row = (await getUserDB().notes.get("y")) as { content?: string };
    expect(row?.content, "钟快的设备把对面较新的编辑盖回去＝F7② 要修的那一格").toBe("本机刚写的");
  });

  it("②b 进度那一格同一把尺（它是另一张形状：localStorage 的 JSON，不是 Dexie 行）", async () => {
    // 现场要摆**两处**：`applyServerData` 里那份"本机那条"读的是 localStorage（store 只是它的镜子），
    // 只设 store 会走"本机没有这一条"那一支（我第一次就是那么摆的，读到的是对面那个值）。
    localStorage.setItem(`novel-reader-positions:${USER}`, JSON.stringify({
      n1: { chapterId: "n1-ch2", chapterIndex: 2, updatedAt: NOW },
    }));
    useNovelStore.setState({ readingPositions: { n1: { chapterId: "n1-ch2", chapterIndex: 2, updatedAt: NOW } } });

    await applyServerData({
      progress: {
        readingPositions: { n1: { chapterId: "n1-ch0", chapterIndex: 0, updatedAt: NOW + 2 * DAY } },
        lastOpened: {},
      },
    } as never);

    expect(useNovelStore.getState().readingPositions["n1"]?.chapterIndex, "本机在第 3 章，对面那把钟快两天说在第 1 章").toBe(2);
  });

  it("③本机压根没有这一行 ⇒ 照收（戳跑在未来也收：兜底不是丢弃）", async () => {
    await applyServerData({ notes: [note("z", "只有对面有的一条", NOW + 2 * DAY)] } as never);

    const row = (await getUserDB().notes.get("z")) as { content?: string };
    expect(row?.content, "宁可留一条戳怪的，也别把这条数据丢了").toBe("只有对面有的一条");
  });
});

/**
 * A1：登录会把水位清 0，全量下拉现在也带墓碑。墓碑落下来的唯一作用就是
 * 让这台机器把旧行标成已删——只 upsert 不改 deleted 的话，另一台删掉的东西
 * 会一直留在本机，编辑一次还会真的复活。
 */
describe("A1｜全量登录带下来的墓碑必须落成本机删除", () => {
  it("笔记墓碑：本机旧行被 deleted=1 覆盖", async () => {
    await getUserDB().notes.put({ ...note("tomb-note", "本机旧笔记", NOW - 1000), deleted: 0 } as never);

    await applyServerData({ notes: [{ ...note("tomb-note", "", NOW), deleted: 1 }] } as never);

    const row = (await getUserDB().notes.get("tomb-note")) as { deleted?: number; content?: string };
    expect(row?.deleted, "墓碑没落下来 ⇒ 另一台删掉的笔记在这台还活着").toBe(1);
    expect(row?.content).toBe("");
  });

  it("地图/图谱墓碑同理（五类共用同一条全量下拉）", async () => {
    await getUserDB().maps.put({ id: "tomb-map", novelId: "n1", data: "{\"v\":1}", createdAt: 1, updatedAt: NOW - 1000 } as never);
    await getUserDB().graphs.put({ id: "tomb-graph", novelId: "n1", data: "{\"v\":1}", createdAt: 1, updatedAt: NOW - 1000 } as never);

    await applyServerData({
      maps: [{ id: "tomb-map", novelId: "n1", data: "", createdAt: 1, updatedAt: NOW, deleted: 1 }],
      graphs: [{ id: "tomb-graph", novelId: "n1", data: "", createdAt: 1, updatedAt: NOW, deleted: 1 }],
    } as never);

    expect((await getUserDB().maps.get("tomb-map"))?.deleted).toBe(1);
    expect((await getUserDB().graphs.get("tomb-graph"))?.deleted).toBe(1);
  });
});

// 第八轮 P2：lastOpened 合并取 max——旧设备的下发不许把本机较新的「最近打开」拉回去
//（另一条腿在服务端 upsert 的 MAX，这一条是收包侧的同一口径）。
describe("第八轮 P2：lastOpened 合并取 max", () => {
  const KEY = `novel-reader-last-opened:${USER}`;

  it("下发比本机旧 ⇒ 本机保持较新值", async () => {
    localStorage.setItem(KEY, JSON.stringify({ "lo-1": NOW - 1000 }));
    await applyServerData({ progress: { lastOpened: { "lo-1": NOW - 3 * DAY } } } as never);
    expect(JSON.parse(localStorage.getItem(KEY) || "{}")).toMatchObject({ "lo-1": NOW - 1000 });
  });

  it("对照臂：下发更新 ⇒ 照收", async () => {
    localStorage.setItem(KEY, JSON.stringify({ "lo-2": NOW - 3 * DAY }));
    await applyServerData({ progress: { lastOpened: { "lo-2": NOW - 1000 } } } as never);
    expect(JSON.parse(localStorage.getItem(KEY) || "{}")).toMatchObject({ "lo-2": NOW - 1000 });
  });
});
