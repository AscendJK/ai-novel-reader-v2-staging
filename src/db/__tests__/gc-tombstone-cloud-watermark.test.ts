/**
 * 二期那一格安全：**没上云的墓碑不许被 GC 物理抹掉**（口径 ㉝③，文档 §43.5 制作人在拍二期形状时点名要防的那条）。
 *
 * 现场是这一串：云开关默认关着（⑩）→ 用户在这台删了一条笔记（软删＝留一枚墓碑）→ 三十天以上没开过云
 * → GC 按后端的同步水位看"这条早就推过了"，把墓碑物理抹掉 → 之后开了云、第一次取回，
 * 云上那一叠里那条笔记还活着 ⇒ **删掉的笔记在这台机器上复活**。
 *
 * 所以 GC 要认**两个副本**的水位：后端那一份（原有的 `lastPushTime`）与云端那一份（`cloud/marks.ts`）。
 * 三格最容易写错的都在这里各有一支臂：
 * - 云端水位**更新**时必须删得掉（对照臂：只留不删＝这条判据没牙，而且从没开过云的人盘上永远堆着墓碑）；
 * - 没有云端水位（这本这一类从没成功上过云）＝**保守保留**（2026-10-18 GC 复活窗修复：
 *   旧口径"undefined 按老规矩照删"正是诈尸的成因——水位 undefined 只说明"这台不知道"，
 *   不说明"云端没有"；真云验收后的口径＝五类一律两副本判，undefined 留墓碑）；
 * - 这一道挂**四枚类**：notes／summaries 是二期，maps／graphs 是三期（2026-10-10 深夜接上云端，
 *   `cloud/marks.ts` 那四枚 kind 与 GC 那两行跟着换锚——**旧口径"只挂两枚、地图的墓碑按年龄抹"已经作废**，
 *   它的理由是"还没接云端"，那半句话今天不成立了）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { cleanupDeletedRecords, saveNote } from "../repositories";
import { getUserDB, setCurrentUser } from "../database";
import { cloudCellMarkOf, markCellSynced } from "@/cloud/marks";
import { userKey } from "@/lib/user-utils";

const USER = "gc-cloud-user";
const NOVEL = "book-1";
const DAY = 24 * 60 * 60 * 1000;
/** 比 GC 的三十天年龄更老：进到"该被物理清掉"那一档 */
const OLD = Date.now() - 40 * DAY;

function tombstone(id: string, updatedAt: number) {
  return {
    id, novelId: NOVEL, chapterId: `${NOVEL}-ch1`, chapterTitle: "第一章",
    content: "被删掉的一条笔记", source: "user", sourceLabel: "读者",
    createdAt: updatedAt - DAY, updatedAt, deleted: updatedAt,
  } as never;
}

/** 后端那一份的水位：推成功了才允许物理删（这里一律摆成"早就推过"，让云端那一份单独决定） */
function setBackendWatermark(ms: number) {
  localStorage.setItem(userKey("novel-reader-last-push-time"), String(ms));
}

const row = (id: string) => getUserDB().notes.get(id);
const graphRow = (id: string) => getUserDB().graphs.get(id);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await db.notes.clear();
  await db.summaries.clear();
  await db.graphs.clear();
  await db.maps.clear();
  // ㊀ 换锚（2026-10-12 深夜）：这一档判的是**条目级墓碑**（书还在书架上，只删了那一条），
  // 所以必须把书名行摆上——书名行一旦没了，那些作废章就变成"已退仓那本书压箱底的收据"，
  // 由 GC 那支新的对等分支当场物理抹（见 `shelf-retreat-local.test.ts` 判据 R3），两条腿别混在一只文件里判。
  await db.novels.clear();
  // 指纹必填：这一档判的全是"这本书有云副本"的现场（有指纹才有云水位可言）；
    // 没指纹的书走的是"确认无云副本"的赦免分支（repositories.ts 的 hashByNovel），另一档。
    await db.novels.put({ id: NOVEL, title: "还在书架上的那本", fileName: "b.txt", fileFormat: "txt", totalChars: 100, createdAt: Date.now() - 10 * DAY, updatedAt: Date.now() - 10 * DAY, contentHash: "f".repeat(64) } as never);
});

describe("判据 T1｜云端那份副本没见过这条删除 ⇒ 墓碑留着（删掉的笔记不许复活）", () => {
  it("云端水位比这条墓碑**更旧**＝那一叠里还没带上这次删除 → 一个字都不许抹", async () => {
    await saveNote(tombstone("t-old", OLD));
    setBackendWatermark(OLD + 1000);
    markCellSynced("notes", NOVEL, OLD - 1000);
    await cleanupDeletedRecords();
    expect(await row("t-old")).toBeTruthy();
    expect(cloudCellMarkOf("notes", NOVEL)).toBe(OLD - 1000);
  });

  it("云端水位比这条墓碑**更新**＝云上那一格已经带着这次删除 → 抹得掉（对照臂，这条不绿＝只留不删，判据没牙）", async () => {
    await saveNote(tombstone("t-new", OLD));
    setBackendWatermark(OLD + 1000);
    markCellSynced("notes", NOVEL, OLD + DAY);
    await cleanupDeletedRecords();
    expect(await row("t-new")).toBeUndefined();
  });

  it("这台**从没成功上过云**这一叠＝没有云端水位 ⇒ 墓碑**留着**（GC 复活窗修复，2026-10-18）：水位 undefined＝这台不知道云端有没有副本，云关 30 天后开云取回时云上那格还活着 ⇒ 墓碑先被抹＝删掉的笔记复活。代价＝没上过云的书墓碑常驻本机（一条几十字节）。", async () => {
    await saveNote(tombstone("t-never", OLD));
    setBackendWatermark(OLD + 1000);
    expect(cloudCellMarkOf("notes", NOVEL)).toBeUndefined();
    await cleanupDeletedRecords();
    expect(await row("t-never")).toBeTruthy();
  });

  it("后端那一份还没推过（老规矩那一半不许被我这一道换掉）→ 一样留着", async () => {
    await saveNote(tombstone("t-back", OLD));
    setBackendWatermark(OLD - 1000);
    markCellSynced("notes", NOVEL, OLD + DAY);
    await cleanupDeletedRecords();
    expect(await row("t-back")).toBeTruthy();
  });
});

describe("判据 T2｜地图／图谱接上云端之后，这一道也挂在它们上（三期，2026-10-10 深夜换锚）", () => {
  /** 那一叠一行：`data` 是整叠，`deleted` 是墓碑，`updatedAt` 是它自己的那把设备戳 */
  async function putStack(table: "maps" | "graphs", id: string, updatedAt: number, deleted?: number) {
    await getUserDB()[table].put({
      id, novelId: NOVEL, data: { places: [] }, createdAt: updatedAt - DAY, updatedAt, ...(deleted ? { deleted } : {}),
    } as never);
  }
  const mapRow = (id: string) => getUserDB().maps.get(id);

  it("图谱：云端水位比这枚墓碑**更旧**＝这次删除还没上云 → 留着（抹掉它就等于让删掉的图从云上复活）", async () => {
    await putStack("graphs", "g-old", OLD, OLD);
    setBackendWatermark(OLD + 1000);
    localStorage.setItem(userKey("novel-reader-cloud-cell-v1"), JSON.stringify({ graphs: { [NOVEL]: OLD - 1000 } }));
    await cleanupDeletedRecords();
    expect(await graphRow("g-old")).toBeTruthy();
  });

  it("地图：同一道闸**各挂各的**（GC 那两行是同一段的两支，少一支只有另一支会红，所以两类都得单独摆一次）", async () => {
    await putStack("maps", "m-old", OLD, OLD);
    setBackendWatermark(OLD + 1000);
    markCellSynced("maps", NOVEL, OLD - 1000);
    await cleanupDeletedRecords();
    expect(await mapRow("m-old")).toBeTruthy();
  });

  it("地图：云端水位比这枚墓碑**更新**＝云上那一格已经带着这次删除 → 抹得掉（对照臂，不绿＝只留不删，判据没牙）", async () => {
    await putStack("maps", "m-seen", OLD, OLD);
    setBackendWatermark(OLD + 1000);
    markCellSynced("maps", NOVEL, OLD + DAY);
    await cleanupDeletedRecords();
    expect(await mapRow("m-seen")).toBeUndefined();
  });

  it("地图：这台**从没成功上过云**那一叠＝没有云端水位 ⇒ 墓碑留着（与笔记/摘要同判，五类一道闸）", async () => {
    await putStack("maps", "m-never", OLD, OLD);
    setBackendWatermark(OLD + 1000);
    expect(cloudCellMarkOf("maps", NOVEL)).toBeUndefined();
    await cleanupDeletedRecords();
    expect(await mapRow("m-never")).toBeTruthy();
  });

  it("地图：后端那一份还没推过 ⇒ 一样留着（云端这一道是**多**一道闸，不是把原来那道换掉）", async () => {
    await putStack("maps", "m-back", OLD, OLD);
    setBackendWatermark(OLD - 1000);
    markCellSynced("maps", NOVEL, OLD + DAY);
    await cleanupDeletedRecords();
    expect(await mapRow("m-back")).toBeTruthy();
  });

  // GC 复活窗修复的**赦免分支**（对抗复审第四轮实锤的全局退化）：没有指纹的书结构上
  // 不可能上过云 ⇒ 云端不可能有副本 ⇒ 墓碑照老规矩清——这条不绿＝纯后端用户的 GC 被废掉。
  it("赦免臂：这本**没有指纹** ⇒ 没有云水位也照样清（纯后端用户的 GC 不许被新判据废掉）", async () => {
    // 先把书名行的指纹摘掉（模拟"补指纹之前的旧书"）
    await getUserDB().novels.update(NOVEL, { contentHash: undefined });
    await saveNote(tombstone("t-nohash", OLD));
    setBackendWatermark(OLD + 1000);
    expect(cloudCellMarkOf("notes", NOVEL)).toBeUndefined();
    await cleanupDeletedRecords();
    expect(await row("t-nohash")).toBeUndefined();
    // 恢复指纹（别的用例还依赖它）
    await getUserDB().novels.update(NOVEL, { contentHash: "f".repeat(64) });
  });
});
