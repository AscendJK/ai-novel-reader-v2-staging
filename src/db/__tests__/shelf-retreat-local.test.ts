/**
 * 口径 ㊀ 批次 1｜**书架退仓在本机这一层**的判据（制作人 2026-10-12 深夜：「除了删除小说正文，
 * 全部都是以前端为准的」＋「我不希望产生任何冗余的数据」）。设计全文在 `docs/书架退仓设计.md`。
 *
 * 这一只文件只**立判据**，产品代码一行没动 ⇒ 落下去就是红的，红在哪一条写在各条标题里：
 * - R1（今天红）：`deleteNovel` 只给五张表盖作废章、整本正文压箱底（`repositories.ts:311-335`），
 *   而"书名行没了就只清 `content`、那一行留着当证据"那一支（`:731-744`）把正文当收据存着；
 *   按书的四枚云端水位（`cloud/marks.ts`）今天压根没人清。
 * - R2（今天红）：`deleteNovel` **无条件**清设备级 `sharedDB.ragCache`（`:338-342`）＝
 *   同一台设备上另一个本机用户还在读同一本（`novelId`＝字节 sha256，两人算出同一枚），
 *   A 删书就把 B 的索引打掉。**严重度只到"下次问答／建库重算一遍嵌入＝花厂商额度＋慢"**，
 *   不是"书打不开"（B 的正文与笔记在 B 自己库里）——判据按这个写，不许写成看不了书。
 * - R3（今天红）：一次性清扫要把"书名行已不存在、却带着作废章"的老收据物理抹掉。
 *   **条目级墓碑（书还在书架上）一律不动**，那一侧有对照臂钉着，别把 ㉝③ 的删除语义一起扫走。
 *
 * IndexedDB 用真的（`fake-indexeddb`）：要判的就是"库里那几行还在不在"（坑 211——
 * 屏幕上没有不等于库里没有，这一层反过来也一样：只读库这一层就够，界面那半条腿在
 * `BookSelect-shelf` 与批次 4/5 的档里各判各的）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { cleanupDeletedRecords, deleteNovel } from "../repositories";
import { getUserDB, sharedDB, setCurrentUser } from "../database";
import { userKey } from "@/lib/user-utils";
import { CLOUD_CELL_MARK_KEY, cloudCellMarkOf, markCellSynced } from "@/cloud/marks";

const USER_A = "retreat-a";
const USER_B = "retreat-b";
const OTHER_USER = "retreat-bystander";
/** 这台另外一本书：所有"只许清这一本"的判据都拿它当对照臂（清多了＝红） */
const KEEP = "book-keep";

const HASH = "a".repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
/** 比 GC 那三十天更老：进到"该被物理清掉"那一档（坑 174：戳一律钉常数，不跟起跑时刻争） */
const OLD = NOW - 40 * DAY;

const novelRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `《${id}》`, fileName: `${id}.txt`, fileFormat: "txt", totalChars: 120,
  createdAt: NOW - 10 * DAY, updatedAt: NOW - 10 * DAY, contentHash: id === "book-x" ? HASH : undefined, ...over,
} as never);
const chapter = (id: string, index: number, over: Record<string, unknown> = {}) => ({
  id, novelId: over.novelId ?? "book-x", index, title: `第${index + 1}章`,
  content: "正文。".repeat(30), startOffset: 0, endOffset: 60, ...over,
} as never);
/** `summaries` 一张表装四类（章节总结／全书总览／人物关系分析／剧情时间线，`summary-store.ts:12`） */
const summary = (type: string, over: Record<string, unknown> = {}) => ({
  id: `sm-${type}`, novelId: over.novelId ?? "book-x", chapterId: "book-x-ch1", chapterTitle: "第二章",
  content: `${type}的内容`, tokensUsed: 10, createdAt: NOW - 9 * DAY, updatedAt: NOW - 9 * DAY, type, ...over,
} as never);

/** 给"这一本"在某个用户库里摆一整套：六张表都写脏 */
async function seedFullShelf(username: string, novelId = "book-x") {
  setCurrentUser(username);
  const db = getUserDB();
  await db.novels.put(novelRow(novelId));
  await db.chapters.bulkPut([chapter(`${novelId}-ch0`, 0, { novelId }), chapter(`${novelId}-ch1`, 1, { novelId })] as never);
  await db.summaries.bulkPut(["chapter", "global", "characters", "timeline"].map((t) => summary(t, { novelId })) as never);
  await db.notes.put({ id: `nt-${novelId}`, novelId, chapterId: `${novelId}-ch0`, chapterTitle: "第一章", content: "一条笔记", source: "user", createdAt: NOW, updatedAt: NOW } as never);
  await db.maps.put({ id: novelId, novelId, data: { nodes: [], edges: [] }, createdAt: NOW, updatedAt: NOW } as never);
  await db.graphs.put({ id: novelId, novelId, data: { nodes: [], edges: [] }, createdAt: NOW, updatedAt: NOW } as never);
  return db;
}

const counts = async (db: ReturnType<typeof getUserDB>, novelId: string) => ({
  novels: await db.novels.where("id").equals(novelId).count(),
  chapters: await db.chapters.where("novelId").equals(novelId).count(),
  summaries: await db.summaries.where("novelId").equals(novelId).count(),
  notes: await db.notes.where("novelId").equals(novelId).count(),
  maps: await db.maps.where("novelId").equals(novelId).count(),
  graphs: await db.graphs.where("novelId").equals(novelId).count(),
});

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER_A);
  localStorage.setItem("novel-reader-local-users", JSON.stringify([USER_A, USER_B]));
  // 三个人的库都过一遍：上一档留下的行不清干净，"这台还有谁留着这本"那道守卫就判不到真形状
  for (const u of [USER_A, USER_B, OTHER_USER]) {
    setCurrentUser(u);
    const db = getUserDB();
    await Promise.all([db.novels, db.chapters, db.summaries, db.notes, db.maps, db.graphs, db.cloudPendingBlobs].map((t) => t.clear()));
  }
  setCurrentUser(USER_A);
  await sharedDB.ragCache.clear();
  await sharedDB.settings.clear();
});

describe("判据 R1｜退仓那一刻，本机关于这本的一切当场物理消失（今天红：只盖作废章＋水位没人清）", () => {
  it("六张表里这本的**行数为 0**（不是「读不到」），`summaries` 那四类一起走", async () => {
    const db = await seedFullShelf(USER_A);
    expect(await db.chapters.where("novelId").equals("book-x").count(), "桩没种上").toBe(2);
    const seededTypes = (await db.summaries.where("novelId").equals("book-x").toArray()).map((s) => s.type).sort();
    expect(seededTypes, "四类摘要没全种上＝这条判据压根没碰到全书总览那一叠").toEqual(["chapter", "characters", "global", "timeline"]);

    await deleteNovel("book-x");

    const c = await counts(db, "book-x");
    expect(c, JSON.stringify(c)).toEqual({ novels: 0, chapters: 0, summaries: 0, notes: 0, maps: 0, graphs: 0 });
  });

  it("按书的四枚云端水位里这本的键被抹掉，另一本的留着（今天红：`marks.ts` 没人清）", async () => {
    const db = await seedFullShelf(USER_A);
    await db.novels.put(novelRow(KEEP));
    for (const kind of ["notes", "summaries", "maps", "graphs"] as const) {
      markCellSynced(kind, "book-x", NOW);
      markCellSynced(kind, KEEP, NOW);
    }
    expect(cloudCellMarkOf("notes", "book-x"), "桩没落住：水位压根没盖上").toBe(NOW);

    await deleteNovel("book-x");

    const raw = JSON.parse(localStorage.getItem(userKey(CLOUD_CELL_MARK_KEY)) || "{}") as
      Record<string, Record<string, number>>;
    for (const kind of ["notes", "summaries", "maps", "graphs"]) {
      expect(raw[kind]?.["book-x"], `${kind} 那一枚水位还按这本记着＝这台替已退仓的书存账`).toBeUndefined();
      expect(raw[kind]?.[KEEP], "另一本的水位不许被这次退仓带走").toBe(NOW);
    }
  });

  it("待传停放里这本的原文字节一起走（几十 MB 没人再读它）", async () => {
    const db = await seedFullShelf(USER_A);
    await db.cloudPendingBlobs.put({ hash: HASH, novelId: "book-x", fileName: "book-x.txt", bytes: new ArrayBuffer(8), savedAt: NOW } as never);

    await deleteNovel("book-x");

    expect(await db.cloudPendingBlobs.where("novelId").equals("book-x").count(),
      "书架上都没这本了，那几十 MB 的缓存还躺在盘上＝冗余").toBe(0);
  });

  it("进度／last-opened／TTS 断点里这本清掉，另一本的照旧（对照臂）", async () => {
    const db = await seedFullShelf(USER_A);
    await db.novels.put(novelRow(KEEP));
    localStorage.setItem(userKey("novel-reader-positions"), JSON.stringify({ "book-x": { chapterId: "book-x-ch1", chapterIndex: 1, scrollTop: 5, updatedAt: NOW }, [KEEP]: { chapterId: "k-ch0", chapterIndex: 0, scrollTop: 1, updatedAt: NOW } }));
    localStorage.setItem(userKey("novel-reader-last-opened"), JSON.stringify({ "book-x": NOW, [KEEP]: NOW - 1 }));
    localStorage.setItem(userKey("novel-reader-tts-position"), JSON.stringify({ novelId: "book-x", chapterId: "book-x-ch0", charIndex: 3 }));

    await deleteNovel("book-x");

    const pos = JSON.parse(localStorage.getItem(userKey("novel-reader-positions")) || "{}") as Record<string, unknown>;
    expect(pos["book-x"]).toBeUndefined();
    expect(pos[KEEP], "别人的进度不是这次退仓的账").toBeTruthy();
    const opened = JSON.parse(localStorage.getItem(userKey("novel-reader-last-opened")) || "{}") as Record<string, unknown>;
    expect(opened["book-x"]).toBeUndefined();
    expect(opened[KEEP]).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(userKey("novel-reader-tts-position")) || "null"), "朗读断点指着已退仓的书").toBeNull();
  });
});

describe("判据 R2｜设备共享那一格：这台还有别人的书架留着这本就不许清（今天红在无条件清）", () => {
  /** 两人在同一台各存同一本（同字节 ⇒ 同 `novelId`＝sha256），共享库里摆好那本的索引 */
  async function seedTwoUsersSameBook() {
    await seedFullShelf(USER_A);
    await seedFullShelf(USER_B);
    await sharedDB.ragCache.bulkPut([
      { id: `rc-${HASH}-0`, novelId: "book-x", engine: "bge", createdAt: NOW, lastAccessed: NOW, accessCount: 1 },
      { id: `rc-${HASH}-1`, novelId: "book-x", engine: "bge", createdAt: NOW, lastAccessed: NOW, accessCount: 2 },
    ] as never);
    setCurrentUser(USER_A);
    expect(await sharedDB.ragCache.where("novelId").equals("book-x").count(), "桩没种上").toBe(2);
  }

  it("A 退仓 ⇒ B 的正文与四样一个字没动，共享索引**留着**（B 不是读不到书，是不必重算嵌入）", async () => {
    await seedTwoUsersSameBook();

    await deleteNovel("book-x");

    const c = await counts(getUserDB(), "book-x");
    expect(c.novels, "A 自己的书名行该没").toBe(0);
    setCurrentUser(USER_B);
    const cb = await counts(getUserDB(), "book-x");
    expect(cb, JSON.stringify(cb)).toEqual({ novels: 1, chapters: 2, summaries: 4, notes: 1, maps: 1, graphs: 1 });
    expect(await sharedDB.ragCache.where("novelId").equals("book-x").count(),
      "A 删书把 B 的语义索引也清掉了＝制作人的那条红线").toBe(2);
  });

  it("B 也退仓 ⇒ 这时这台没人留这本，共享索引才被清（对照臂：只留不删＝判据没牙）", async () => {
    await seedTwoUsersSameBook();
    await deleteNovel("book-x");
    setCurrentUser(USER_B);
    await deleteNovel("book-x");

    expect(await sharedDB.ragCache.where("novelId").equals("book-x").count(),
      "这台没有任何一个本机用户还留着这本，那份索引就是纯冗余").toBe(0);
  });

  it("别人那一本不相干的索引不许被这次退仓顺手清掉（对照臂：扫多了也要红）", async () => {
    await seedTwoUsersSameBook();
    await sharedDB.ragCache.put({ id: "rc-other", novelId: KEEP, engine: "bge", createdAt: NOW, lastAccessed: NOW, accessCount: 1 } as never);

    setCurrentUser(USER_A);
    await deleteNovel("book-x");
    setCurrentUser(USER_B);
    await deleteNovel("book-x");

    expect(await sharedDB.ragCache.get("rc-other"), "另一本的索引被抹了＝白花厂商额度重算").toBeTruthy();
  });
});

describe("判据 R3｜一次性清扫老收据：书名行已没了却带作废章的那些要物理抹掉（今天红：只清 content、那一行永久留着）", () => {
  it("`novels` 行不在而章节墓碑在＝历代退仓压箱底的正文 ⇒ 清理班车这一次就把它抹了", async () => {
    const db = getUserDB();
    await db.chapters.bulkPut([
      chapter("gone-ch0", 0, { novelId: "gone", deleted: OLD, content: "整本正文还压在这儿" }),
      chapter("gone-ch1", 1, { novelId: "gone", deleted: OLD, content: "另一章正文" }),
    ] as never);
    localStorage.setItem(userKey("novel-reader-last-push-time"), String(OLD + 1000));

    await cleanupDeletedRecords();

    expect(await db.chapters.where("novelId").equals("gone").count(),
      "书名行早没了、这两行只是「我删过这本」的收据——㊀-B 不留这种东西").toBe(0);
  });

  it("条目级墓碑（书还在书架上）**一律不动**：那是 ㉝③ 的删除语义，不是收据", async () => {
    const db = getUserDB();
    await db.novels.put(novelRow("book-x"));
    await db.notes.put({ id: "nt-kept", novelId: "book-x", chapterId: "book-x-ch0", chapterTitle: "第一章", content: "删掉的一条笔记", source: "user", createdAt: OLD - DAY, updatedAt: OLD, deleted: OLD } as never);
    localStorage.setItem(userKey("novel-reader-last-push-time"), String(OLD - 1000));

    await cleanupDeletedRecords();

    expect(await db.notes.get("nt-kept"),
      "书还在架上，这条删除还没推给对面——抹掉就没了防线（坑 175 那一族）").toBeTruthy();
  });
});
