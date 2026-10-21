/**
 * A5：目录与正文不许住在同一行里——这一档钉的是**拆表这件事本身**，不是某一处调用。
 *
 * 立项实测（2026-10-21，`docs/A5-正文拆表方案.md` §2）：3000 章那一本 `loadNovel` 白读
 * 11.7MB、只输出 82KB。根因不是代码写错，是形状写错：IndexedDB **读一行＝整行字节，没有投影查询**，
 * 所以正文只要住在 `chapters` 那一行里，任何"只看目录"的读法都必然把全文搬进内存。
 * 修法是把正文挪进 `chapterBodies`，代价是**每一处写都要两表同事务**——少一边不会报错，
 * 只会让用户看到"书在、章在、点开是空的"。这一档就是盯着这个形状：
 *  ① 读法只按窗口取正文（量级复量，永久版）；
 *  ② 每一处**写** `chapters` 的事务都必须同时带 `chapterBodies`（静态横扫整仓；只数章节数那种
 *     只读趟不算——它一格正文都不碰，那正是 A5 换来的东西）；
 *  ③ 删书／整本重写之后，`chapterBodies` 里不许留下孤儿；
 *  ④ v6→v7 搬家搬到一半炸 ⇒ 整趟回滚，旧库一个字都不许动（原子性，不是"尽力而为"）。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import { getUserDB, setCurrentUser } from "../database";
import { deleteNovel, loadNovel, saveNovel, cleanupDeletedRecords } from "../repositories";
import type { Novel } from "@/parsers/types";

const SRC = resolve(__dirname, "../..");
const USER = "a5-split-user";
const NOVEL = "a5-n1";

function makeNovel(chapterCount: number, bodyChars: number): Novel {
  const body = "甲".repeat(bodyChars);
  return {
    id: NOVEL,
    title: "拆表那本",
    author: "",
    fileName: "a5.txt",
    fileFormat: "txt",
    totalChars: chapterCount * bodyChars,
    chapterCount,
    createdAt: 1_000,
    updatedAt: 2_000,
    chapters: Array.from({ length: chapterCount }, (_, i) => ({
      id: `${NOVEL}-ch${i}`, novelId: NOVEL, index: i, title: `第${i + 1}章`,
      content: body, startOffset: 0, endOffset: bodyChars,
    })),
  } as Novel;
}

/** 窥探 `chapterBodies` 被读了哪几把 id：打在 Dexie 派生原型上，产品代码一行不动。 */
function spyBodyReads() {
  const db = getUserDB();
  const readIds: string[] = [];
  const proto = Object.getPrototypeOf(db.chapterBodies) as Record<string, unknown>;
  const orig = proto.bulkGet as (...a: unknown[]) => Promise<unknown>;
  proto.bulkGet = function (this: unknown, ...args: unknown[]) {
    const keys = args[0] as readonly unknown[];
    if (Array.isArray(keys)) for (const k of keys) readIds.push(String(k));
    return orig.apply(this, args);
  };
  return {
    readIds,
    restore: () => { proto.bulkGet = orig; },
  };
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.chapterBodies, db.summaries, db.notes, db.maps, db.graphs]
    .map((t) => t.clear()));
});

describe("A5①　读法只按窗口取正文（量级复量）", () => {
  it("300 章只读窗口那 21 章的正文，一次都不许把整本搬进内存", async () => {
    await saveNovel(makeNovel(300, 400));
    const spy = spyBodyReads();
    try {
      const novel = await loadNovel(NOVEL, 150);
      expect(novel, "书读不出来").toBeTruthy();
      expect(novel!.chapters.length, "目录要全给（300 章都要有标题）").toBe(300);
      // 窗口＝该章 ±10 章 ⇒ 21 把。这一发数字就是这一条的全部意思：它不许涨。
      expect(spy.readIds.length, `只该按窗口取正文，却取了 ${spy.readIds.length} 把`).toBe(21);
      const windowIds = new Set(
        Array.from({ length: 21 }, (_, k) => `${NOVEL}-ch${140 + k}`),
      );
      for (const id of spy.readIds) expect(windowIds.has(id), `${id} 不在窗口里`).toBe(true);
      // 窗口之外的那 279 章：标题在、正文空——这是懒加载原有口径，拆表不许把它改成"整本都有"
      expect(novel!.chapters[0].content).toBe("");
      expect(novel!.chapters[150].content).toBe("甲".repeat(400));
    } finally {
      spy.restore();
    }
  });

  it("显式不要正文（loadAllContent=false）⇒ 一次正文都不读", async () => {
    await saveNovel(makeNovel(40, 200));
    const spy = spyBodyReads();
    try {
      const novel = await loadNovel(NOVEL, 0, false);
      expect(novel!.chapters.length).toBe(40);
      expect(spy.readIds.length, "说了不要正文还去读，白读就从这条路回来了").toBe(0);
    } finally {
      spy.restore();
    }
  });
});

describe("A5②　两表同事务（静态横扫整仓）", () => {
  function listSources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === "__tests__" || name === "node_modules") continue;
      const st = statSync(p);
      if (st.isDirectory()) out.push(...listSources(p));
      else if (/\.(ts|tsx)$/.test(name)) out.push(p);
    }
    return out;
  }

  it("每一处**写** chapters 的 transaction 都必须同时带 chapterBodies", () => {
    const offenders: string[] = [];
    let writeSites = 0;
    for (const file of listSources(SRC)) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("transaction")) continue;
      const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
      let at = -1;
      while ((at = text.indexOf("transaction", at + 1)) !== -1) {
        // 参数段：从 `transaction` 往后到回调那一记 `async (` 之前。表清单全在这段里，
        // 段里没有 `chapters` 就跟这条判据无关（摘要、笔记那些趟不碰章）。
        const tail = text.slice(at, at + 900);
        const end = tail.indexOf("async (");
        const args = end === -1 ? tail : tail.slice(0, end);
        if (!/(^|[^a-zA-Z])chapters\b/.test(args)) continue;
        // 只读那一趟不算：`loadAllNovelMeta` 数章节数走 `transaction("r", db.chapters)`，
        // 它一格正文都不碰——这正是 A5 要的形状。写模式（Dexie 的 mode 里带 `w`）才要两表配对。
        if (!/"r[3d]?w/.test(args)) continue;
        writeSites += 1;
        if (!/chapterBodies\b/.test(args)) {
          const line = text.slice(0, at).split("\n").length;
          offenders.push(`${rel}:${line}`);
        }
      }
    }
    expect(offenders, `这些事务写了目录行却没带正文表：${offenders.join(", ")}`).toEqual([]);
    // 对照臂：这把尺子今天到底量到几处（2026-10-22 枚举：BookSelect 加入书架、repositories 的
    // saveNovel 与 deleteNovel、useSyncOrchestration 的下行合并／改名重键／整库搬迁、export 导入）。
    // 数字掉下来＝扫法自己坏了，不能悄悄换成"没匹配上"的绿。
    expect(writeSites, `写目录行的事务应当有 7 处，现在只扫到 ${writeSites} 处`).toBe(7);
  });

  it("目录行的类型里不许再有 content（形状上的单一真源）", () => {
    const text = readFileSync(resolve(SRC, "db/database.ts"), "utf8");
    const start = text.indexOf("export interface ChapterRecord");
    expect(start, "找不到 ChapterRecord").toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("}", start));
    expect(body, "目录行又长出正文了").not.toMatch(/^\s*content\??/m);
    expect(body).toMatch(/endOffset/);
  });
});

describe("A5③　删书与整本重写不许留下正文孤儿", () => {
  it("删一本书 ⇒ 目录与正文两张表一起清空", async () => {
    await saveNovel(makeNovel(12, 100));
    const db = getUserDB();
    expect(await db.chapterBodies.where("novelId").equals(NOVEL).count()).toBe(12);
    await deleteNovel(NOVEL);
    expect(await db.chapters.where("novelId").equals(NOVEL).count()).toBe(0);
    expect(await db.chapterBodies.where("novelId").equals(NOVEL).count(), "正文留了孤儿").toBe(0);
  });

  it("整本重写少了几章 ⇒ 被去掉的那几章正文不许留在库里", async () => {
    await saveNovel(makeNovel(10, 100));
    const db = getUserDB();
    const shrunk = makeNovel(4, 100);
    await saveNovel(shrunk);
    expect(await db.chapters.where("novelId").equals(NOVEL).count()).toBe(4);
    expect(await db.chapterBodies.where("novelId").equals(NOVEL).count(), "正文表按整本覆盖，旧尾巴要一起摘掉").toBe(4);
    expect((await db.chapterBodies.get(`${NOVEL}-ch9`)) ?? null, "第 10 章已经不在这本里了").toBeNull();
  });
});

describe("A5③-b　GC 那两条物理删除分支也不许留下正文", () => {
  const OLD = Date.now() - 60 * 24 * 60 * 60 * 1000;

  it("所属书行已不存在（孤儿墓碑）⇒ 目录行与正文一起物理抹掉", async () => {
    const db = getUserDB();
    await db.chapters.put({ id: "orphan-ch", novelId: "书已经不在这台上", index: 0, title: "孤儿章", startOffset: 0, endOffset: 2, deleted: 5 });
    await db.chapterBodies.put({ id: "orphan-ch", novelId: "书已经不在这台上", content: "孤儿正文" });
    await cleanupDeletedRecords();
    expect(await db.chapters.get("orphan-ch"), "对照臂：目录行那条本来就该被清").toBeFalsy();
    expect(await db.chapterBodies.get("orphan-ch"), "正文留下来了＝每删一本书永久漏一份全文，还被 storage-stats 算成本机占用").toBeFalsy();
  });

  it("书还在架上、章的墓碑过了 30 天 ⇒ 两条一起清", async () => {
    const db = getUserDB();
    await db.novels.put({ id: NOVEL, title: "还在架上", fileName: "g.txt", fileFormat: "txt", totalChars: 2, createdAt: 1, updatedAt: 2 } as never);
    await db.chapters.put({ id: `${NOVEL}-ch-old`, novelId: NOVEL, index: 0, title: "早删掉的一章", startOffset: 0, endOffset: 2, deleted: OLD });
    await db.chapterBodies.put({ id: `${NOVEL}-ch-old`, novelId: NOVEL, content: "那一章的正文" });
    await cleanupDeletedRecords();
    expect(await db.chapters.get(`${NOVEL}-ch-old`), "对照臂：目录行按年龄该清").toBeFalsy();
    expect(await db.chapterBodies.get(`${NOVEL}-ch-old`), "正文没跟着清").toBeFalsy();
    expect(await db.novels.get(NOVEL), "书本身不许被 GC 碰").toBeTruthy();
  });
});

describe("A5④　搬家搬到一半炸 ⇒ 整趟回滚", () => {
  /**
   * 注入点打在 `IDBObjectStore.prototype.put` 上，挑的是"第二发正文落笔"那一刻：
   * 与产品内部的批量大小无关（不管它一批 500 还是 50，第二发一定落在迁移自己的事务里），
   * 也**没有**在测试文件里重写一份迁移逻辑（那等于自己给自己出卷）。
   */
  it("第一发正文写进去了、第二发炸了 ⇒ 库还停在 v6，正文还住在目录行里，一个字都没搬", async () => {
    const failUser = `a5-rollback-${Date.now()}`;
    const dbName = `ai-novel-reader-${failUser}`;
    // 从**旧那一侧**写下的字节起手：升级模拟的顺序反了就量不到东西（记忆里那条"台架要从旧那侧写下的字节起手"）。
    const legacy = new Dexie(dbName);
    legacy.version(6).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      graphs: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      cloudPendingBlobs: "hash, novelId, savedAt",
    });
    await legacy.open();
    await legacy.table("novels").put({ id: NOVEL, title: "要回滚那本", createdAt: 1, updatedAt: 2 } as never);
    for (let i = 0; i < 3; i++) {
      await legacy.table("chapters").put({
        id: `${NOVEL}-ch${i}`, novelId: NOVEL, index: i, title: `第${i + 1}章`,
        content: `正文${i}`, startOffset: 0, endOffset: 3,
      } as never);
    }
    legacy.close();

    const odsProto = (globalThis as unknown as { IDBObjectStore: { prototype: Record<string, unknown> } }).IDBObjectStore.prototype;
    const origPut = odsProto.put as (...a: unknown[]) => unknown;
    let bodyPuts = 0;
    odsProto.put = function (this: { name: string }, ...args: unknown[]) {
      if (this.name === "chapterBodies") {
        bodyPuts += 1;
        if (bodyPuts === 2) throw new Error("注入：搬家搬到第二发正文就炸");
      }
      return origPut.apply(this, args);
    };

    setCurrentUser(failUser);
    const db = getUserDB();
    let opened = false;
    try {
      await db.open();
      opened = true;
    } catch {
      /* 期望就是这里拒绝 */
    } finally {
      odsProto.put = origPut;
    }
    expect(opened, "迁移中途抛错却把库开成功了＝半搬状态进了生产").toBe(false);
    expect(bodyPuts, "注入压根没命中迁移那一趟：这把尺子是瞎的").toBeGreaterThanOrEqual(2);

    // 独立复列：换一个 Dexie 句柄按**旧 schema**重读同一枚库——不是问那个失败的实例"你觉得怎么样"。
    const recheck = new Dexie(dbName);
    recheck.version(6).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      graphs: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      cloudPendingBlobs: "hash, novelId, savedAt",
    });
    await recheck.open();
    expect(recheck.verno, "失败的迁移不许把版本号推上去").toBe(6);
    const rows = await recheck.table("chapters").toArray();
    expect(rows.length).toBe(3);
    for (const r of rows as { id: string; content?: string }[]) {
      expect(r.content, `${r.id} 的正文被第一发写走了一半＝没回滚`).toBe(`正文${r.id.slice(-1)}`);
    }
    expect((recheck.tables ?? []).some((t: { name: string }) => t.name === "chapterBodies"),
      "回滚之后不该还留着 chapterBodies 这张表").toBe(false);
    recheck.close();
    await Dexie.delete(dbName);
  });

  it("搬家那一趟的读写必须全在 versionchange 事务里（`tx.table`，不许摸实例）", () => {
    // 上一那条量到的是"抛错之后旧库完好"；它区分不了"写发生在事务外、因表被锁而整体失败"。
    // 这一条把那一格补上：升级回调里只许用 `tx.table(...)`，一旦写成 `this.chapterBodies`
    // 就等于把搬家挪到事务外——中途炸时那一半会留在库里，用户看到的正是"半本书"。
    const text = readFileSync(resolve(SRC, "db/database.ts"), "utf8");
    const start = text.indexOf("this.version(7)");
    expect(start, "找不到 v7 那一版").toBeGreaterThan(-1);
    const block = text.slice(start, start + 3_000);
    expect(block).toMatch(/tx\.table<LegacyChapterRow>\("chapters"\)/);
    expect(block).toMatch(/tx\.table<ChapterBodyRecord>\("chapterBodies"\)/);
    expect(block, "升级里出现了 `this.<表>`＝写到了 versionchange 事务外面").not.toMatch(/this\.(chapters|chapterBodies)\b/);
    // 每一发写都得 await：不 await 的 bulkPut 会在事务收尾时才落地，失败时机不再受我们控制
    expect(block).toMatch(/await bodies\.bulkPut/);
    expect(block).toMatch(/await chapters\.bulkPut/);
  });
});
