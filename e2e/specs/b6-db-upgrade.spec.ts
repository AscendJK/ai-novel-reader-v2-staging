import { expect, test, type Page } from "@playwright/test";
import { openApp, seedSession } from "../pages/app";
import { shelfCard } from "../pages/shelf";

/**
 * B6 组：**真浏览器里的 v6→v7 搬家**（A5 正文拆表，制作人 2026-10-22 拍「A5 根治」）。
 *
 * 为什么单开一组：单测那一档（`src/db/__tests__/chapter-split.test.ts`）跑的是
 * fake-indexeddb——它**近似** IDB 的事务与升级语义，不等同于 Chrome 真的怎么执行。
 * "中途抛错整趟回滚"这类结论要落在真引擎上才算数，用户读得到的"书还在、点开是空白"
 * 也只有真 UI 能证明。这一组把三格钉住：
 *  ① 升级真搬成了，而且**搬完读得到正文**（不是只看库里的字节）；
 *  ② 搬家搬到一半炸 ⇒ 真 Chrome 里版本仍停在升级前那一档、旧行一个字没动、`chapterBodies` 这张表也没留下；
 *  ③ 把故障摘掉重开 ⇒ 从头再搬一遍并搬成（不许留半份真相）。
 *
 * 台架形状是刻意的：**先让应用压根没打开过库**（用一路由把文档请求换成一张空白页），
 * 在那张空白页上按 v6 的形状手搓出旧库，再放开路由让应用自己开——升级这条路只能从
 * "旧那一侧写下的字节"起手，反过来量不到东西（记忆里那条兼容判据的顺序教训）。
 */

const NOVEL_ID = "e2e-v7-novel";
/**
 * Dexie 写进 IndexedDB 的版本号是 `verno × 10`（产品里 `version(6)` 那一档在真用户库上留的是 **60**，
 * `version(7)` 抬到 **70**）。台架必须照用户那一侧真留下的数字起手——写 6 会让 Dexie 以为这台在 v1，
 * 于是把 2..7 的 delta 全走一遍，量的就不是"从 v6 升级"这一格了。
 */
const LEGACY_IDB_VERSION = 60;
const UPGRADED_IDB_VERSION = 70;
const CH1_TEXT = "第一章的正文：洛阳城下的雪落了三天，街面上没有一个卖炭的人，守城的兵卒围着火盆打盹。";
const CH2_TEXT = "第二章的正文：虎牢关的鼓声一夜未停，守将把盔缨系了两遍又松开，探马第三次回报敌军尚在三十里外。";
const CH3_TEXT = "第三章的正文：黑木崖上有人吹笛，笛声里带着古意，山下渡口那条船等了半月，船家说从没人见崖上有人下来过。";

/** v6 那一版的表与索引，逐张照 `src/db/database.ts` 的 version(6) 抄（v7 不许动它们） */
const V6_STORES: Array<{ name: string; keyPath: string; indexes: string[] }> = [
  { name: "novels", keyPath: "id", indexes: ["createdAt"] },
  { name: "chapters", keyPath: "id", indexes: ["novelId", "index"] },
  {
    name: "summaries", keyPath: "id",
    indexes: ["novelId", "chapterId", "type", "updatedAt", "deleted", "[novelId+chapterId+type]", "[novelId+type]"],
  },
  { name: "notes", keyPath: "id", indexes: ["novelId", "chapterId", "source", "createdAt", "updatedAt", "deleted"] },
  { name: "maps", keyPath: "id", indexes: ["novelId", "updatedAt", "deleted", "[deleted+updatedAt]"] },
  { name: "graphs", keyPath: "id", indexes: ["novelId", "updatedAt", "deleted", "[deleted+updatedAt]"] },
  { name: "cloudPendingBlobs", keyPath: "hash", indexes: ["novelId", "savedAt"] },
];

/** 只拦文档请求，换回一张什么脚本都不跑的空白页——为的是"应用还没碰过库"那一刻。 */
async function blankOrigin(page: Page): Promise<void> {
  await page.route("**/*", (route) => {
    const req = route.request();
    if (req.resourceType() === "document") {
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body>blank</body></html>" });
    }
    return route.abort();
  });
  await page.goto("/");
}

/** 空白页上按 v6 形状手搓旧库＋三章旧行（正文住在目录行里，且第二行**缺 endOffset**、第三行**多一格新类型没有的字段**）。 */
async function createLegacyV6(page: Page, db: string): Promise<void> {
  await page.evaluate(
    ({ db, legacyVersion, stores, novelId, ch1, ch2, ch3 }) =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(db, legacyVersion);
        req.onupgradeneeded = () => {
          const idb = req.result;
          for (const s of stores) {
            const os = idb.createObjectStore(s.name, { keyPath: s.keyPath });
            for (const idx of s.indexes) {
              if (idx.startsWith("[")) os.createIndex(idx, idx.slice(1, -1).split("+"), { unique: false });
              else os.createIndex(idx, idx, { unique: false });
            }
          }
        };
        req.onerror = () => reject(new Error(`搓旧库失败：${String(req.error)}`));
        req.onsuccess = () => {
          const idb = req.result;
          const tx = idb.transaction(["novels", "chapters"], "readwrite");
          tx.objectStore("novels").put({
            id: novelId, title: "升级那本", author: "", fileName: "v6.txt", fileFormat: "txt",
            totalChars: 120, chapterCount: 3, createdAt: 1_000, updatedAt: 2_000,
          });
          const chapters = tx.objectStore("chapters");
          chapters.put({ id: `${novelId}-ch0`, novelId, index: 0, title: "第一章 雪", content: ch1, startOffset: 0, endOffset: ch1.length });
          chapters.put({ id: `${novelId}-ch1`, novelId, index: 1, title: "第二章 鼓", content: ch2, startOffset: 0 });
          chapters.put({ id: `${novelId}-ch2`, novelId, index: 2, title: "第三章 笛", content: ch3, startOffset: 0, endOffset: ch3.length, legacyExtra: "旧版留下的一格" });
          tx.oncomplete = () => { idb.close(); resolve(); };
          tx.onerror = () => reject(new Error(`种旧行失败：${String(tx.error)}`));
        };
      }),
    { db, legacyVersion: LEGACY_IDB_VERSION, stores: V6_STORES, novelId: NOVEL_ID, ch1: CH1_TEXT, ch2: CH2_TEXT, ch3: CH3_TEXT },
  );
}

type Probe = {
  version: number;
  hasBodies: boolean;
  rows: Array<{ id: string; hasContent: boolean; content?: string; legacyExtra?: string; endOffset?: number }>;
  bodies: Array<{ id: string; content: string }>;
};

/** 独立复列：绕开应用，裸 IDB 再读一遍——不问那个刚开过库的实例"你觉得怎么样"。 */
async function probe(page: Page, db: string): Promise<Probe> {
  return page.evaluate(
    (db) =>
      new Promise<Probe>((resolve, reject) => {
        const req = indexedDB.open(db);
        req.onerror = () => reject(new Error(`读库失败：${String(req.error)}`));
        req.onsuccess = () => {
          const idb = req.result;
          const version = idb.version;
          const names = Array.from(idb.objectStoreNames);
          const hasBodies = names.includes("chapterBodies");
          const tx = idb.transaction(["novels", "chapters", ...(hasBodies ? ["chapterBodies"] : [])], "readonly");
          const rowsReq = tx.objectStore("chapters").getAll();
          const bodiesReq = hasBodies ? tx.objectStore("chapterBodies").getAll() : null;
          tx.oncomplete = () => {
            const rows = (rowsReq.result ?? []) as Array<Record<string, unknown>>;
            idb.close();
            resolve({
              version,
              hasBodies,
              rows: rows.map((r) => ({
                id: String(r.id),
                hasContent: "content" in r,
                content: typeof r.content === "string" ? r.content : undefined,
                legacyExtra: typeof r.legacyExtra === "string" ? r.legacyExtra : undefined,
                endOffset: typeof r.endOffset === "number" ? r.endOffset : undefined,
              })),
              bodies: ((bodiesReq?.result ?? []) as Array<Record<string, unknown>>).map((b) => ({
                id: String(b.id), content: String(b.content),
              })),
            });
          };
          tx.onerror = () => reject(new Error("读库事务失败"));
        };
      }),
    db,
  );
}

const BLANK_BREAK_FLAG = "e2e-break-v7-migration";

test.describe("B6｜真浏览器里的 v6→v7 搬家", () => {
  test("升级真搬成：库里两张表各就各位，点开那一本**读得到正文**", async ({ page }) => {
    test.setTimeout(120_000);
    const user = `e2e-v7-ok-${Date.now()}`;
    const db = `ai-novel-reader-${user}`;
    await seedSession(page, { username: user });
    await blankOrigin(page);
    await createLegacyV6(page, db);
    await page.unroute("**/*");

    await openApp(page);
    await expect(shelfCard(page, "升级那本")).toBeVisible({ timeout: 30_000 });
    await shelfCard(page, "升级那本").click();
    // 用户视角的那一句：搬家之后**点开看得见正文**。只看库里的字节不够——写错表名也能写出正确字节，
    // 但读点找不到它，用户看到的就是一本空白书。
    await expect(page.getByText(CH1_TEXT.slice(0, 12))).toBeVisible({ timeout: 30_000 });

    const p = await probe(page, db);
    expect(p.version, "开过应用的库应当从 v6 那一档抬到 v7 那一档").toBe(UPGRADED_IDB_VERSION);
    expect(p.hasBodies, "v7 要长出 chapterBodies").toBe(true);
    expect(p.rows.map((r) => r.id).sort()).toEqual([`${NOVEL_ID}-ch0`, `${NOVEL_ID}-ch1`, `${NOVEL_ID}-ch2`]);
    for (const r of p.rows) expect(r.hasContent, `${r.id} 那一行目录里还留着正文`).toBe(false);
    expect(p.bodies.length).toBe(3);
    const byId = new Map(p.bodies.map((b) => [b.id, b.content]));
    expect(byId.get(`${NOVEL_ID}-ch0`), "第一章正文搬错了/搬丢了").toBe(CH1_TEXT);
    expect(byId.get(`${NOVEL_ID}-ch1`)).toBe(CH2_TEXT);
    expect(byId.get(`${NOVEL_ID}-ch2`)).toBe(CH3_TEXT);
    // 老行缺的那格由迁移补成确定值，已有的一格都不许改
    const r0 = p.rows.find((r) => r.id === `${NOVEL_ID}-ch0`)!;
    const r1 = p.rows.find((r) => r.id === `${NOVEL_ID}-ch1`)!;
    expect(r0.endOffset, "已有的 endOffset 不许被动").toBe(CH1_TEXT.length);
    expect(r1.endOffset, "缺 endOffset 的老行要按正文字数补上").toBe(CH2_TEXT.length);
    expect(p.rows.find((r) => r.id === `${NOVEL_ID}-ch2`)!.legacyExtra, "迁移不许丢掉类型里没有的老字段").toBe("旧版留下的一格");
  });

  test("搬到第二发正文就炸 ⇒ 真 Chrome 里版本仍停旧那一档、旧行原样；摘掉故障重开就搬成", async ({ page }) => {
    test.setTimeout(120_000);
    const user = `e2e-v7-rollback-${Date.now()}`;
    const db = `ai-novel-reader-${user}`;
    // 旗标写在空白页那一段（同源），故障注入只在它 =1 时装上：第三臂要摘掉它再开一次。
    await page.addInitScript((k) => {
      if (localStorage.getItem(k) !== "1") return;
      const proto = IDBObjectStore.prototype;
      const origPut = proto.put;
      let n = 0;
      proto.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
        if (this.name === "chapterBodies") {
          n += 1;
          if (n === 2) throw new Error("注入：搬到第二发正文就炸");
        }
        return origPut.apply(this, args);
      };
    }, BLANK_BREAK_FLAG);
    await seedSession(page, { username: user });
    await blankOrigin(page);
    await page.evaluate((k) => localStorage.setItem(k, "1"), BLANK_BREAK_FLAG);
    await createLegacyV6(page, db);
    await page.unroute("**/*");

    await openApp(page);
    // 这一趟书架**不该**有那张卡（库打不开）。拿它当地球人会误判：所以先等一秒再看，红要红得有名目。
    await expect(shelfCard(page, "升级那本")).toHaveCount(0, { timeout: 10_000 });

    const broken = await probe(page, db);
    expect(broken.version, "失败的迁移不许把版本号推上去").toBe(LEGACY_IDB_VERSION);
    expect(broken.hasBodies, "回滚之后不该还留着 chapterBodies 这张表").toBe(false);
    expect(broken.rows.length).toBe(3);
    const texts = new Map([
      [`${NOVEL_ID}-ch0`, CH1_TEXT], [`${NOVEL_ID}-ch1`, CH2_TEXT], [`${NOVEL_ID}-ch2`, CH3_TEXT],
    ]);
    for (const r of broken.rows) {
      expect(r.hasContent, `${r.id}：第一发正文已经写走了，旧行不该被改动`).toBe(true);
      expect(r.content, `${r.id}：旧行的正文不许被搬走一半或改字`).toBe(texts.get(r.id));
    }
    expect(broken.rows.find((r) => r.id === `${NOVEL_ID}-ch2`)!.legacyExtra).toBe("旧版留下的一格");

    // 摘掉故障重开 ⇒ 从头再搬一遍并搬成（这条才是"不留半份真相"的那一半）
    await page.evaluate((k) => localStorage.setItem(k, "0"), BLANK_BREAK_FLAG);
    await page.reload();
    await expect(shelfCard(page, "升级那本")).toBeVisible({ timeout: 30_000 });
    await shelfCard(page, "升级那本").click();
    await expect(page.getByText(CH1_TEXT.slice(0, 12))).toBeVisible({ timeout: 30_000 });
    const fixed = await probe(page, db);
    expect(fixed.version, "摘掉故障重开就该真升上去").toBe(UPGRADED_IDB_VERSION);
    expect(fixed.bodies.map((b) => b.content).sort()).toEqual([CH1_TEXT, CH2_TEXT, CH3_TEXT].sort());
    for (const r of fixed.rows) expect(r.hasContent, `${r.id} 重搬之后目录行仍带着正文`).toBe(false);
  });
});
