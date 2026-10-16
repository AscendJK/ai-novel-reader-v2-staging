import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { stubBackend, idleTtsStatus, type Backend, type StubTable } from "../fixtures/backend";
import { stubCloud, cloudBaseUrl, CLOUD_ACCOUNT, CLOUD_ACCOUNT_SUB, fakeBook, type CloudStub } from "../fixtures/cloud";
import { createFakeCloud, type FakeCloud } from "../../src/cloud/fake-cloud";
import { sel, openApp } from "../pages/app";
import { openSettings, leaveSettings } from "../pages/settings";

/**
 * F6（`docs/三端同步情形总表.md` §F 第 6 行）：**两台（同一个后端账号 ＋ 同一朵云）同时首次搬同一本**。
 *
 * §F 里其余几格各有一条判据，只有这一格要的是"两台**同时**动手"——它验的不是"再搬一次书"，
 * 而是**两台的搬书动作不会互相踩**：
 *  ① 每台各搬一次正文（`GET /api/novels/:id/chapters`）：谁也不替谁搬；生产产物上恰好 1 发，
 *    dev 台架因为 `StrictMode` 双挂载是 1～2 发（下面那一段注释说清了为什么不声称"恰好一次"）；
 *  ② 两台都**没有往回去推**（`POST /api/novels` 0 发）："搬下来"不是"改一遍再传上去"；
 *  ③ 共享的那一份**一个字没动**：云上目录／那五格／桶里那只对象，两台动手前后的读数逐一对得上。
 *
 * **这一档量的是哪一半**（说清）：量的是**客户端那一半**——它有没有做多余或踩人的写。
 * 服务端那一半（`joinNovel` 的 INSERT OR IGNORE、四条 upsert 的 `WHERE @updatedAt >= updated_at`）
 * 由 `src/sync/__tests__/sync-handler.test.ts` 与 `probe:novels-http` 真打 HTTP 钉着，不在这里重复。
 *
 * 两台＝两个 `browser.newContext()`（各自一份 IndexedDB、各自的 localStorage），
 * 共用**同一个后端桩**（同一份账号状态）与**同一朵**假云（`stubCloud` 的 `shared`）。
 */

const USER = "e2e-two-devices";
const TITLE = "两台同时搬的那本";
/** 书的身份＝那份字节的 sha256 那个形状（64 位十六进制）；这一档不导字节，所以自己给一枚同形的 */
const HASH = "f6".repeat(32);
const SRV_ID = "srv-two-devices";
const CH_PATH = `/api/novels/${SRV_ID}/chapters`;

/**
 * 正文从**后端**下来（这一档不解析文件，所以每章的正文用不上 50 字那道切割线），
 * 但三章首句互不相同：串号（第 1 章装第 2 章的正文）一眼看得出来。
 */
const CHAPTERS = [
  { id: `${SRV_ID}-ch0`, novelId: SRV_ID, index: 0, title: "第一章 起", content: "渡口那条船在天亮前解开缆，船家说这一班从不等人。", startOffset: 0, endOffset: 25 },
  { id: `${SRV_ID}-ch1`, novelId: SRV_ID, index: 1, title: "第二章 渡", content: "石阶上晒着别人家留下的蓑衣，守渡的人换了三届。", startOffset: 25, endOffset: 49 },
  { id: `${SRV_ID}-ch2`, novelId: SRV_ID, index: 2, title: "第三章 归", content: "对岸的灯灭了又点起来，撑船的人说那是等不到人才会做的事。", startOffset: 49, endOffset: 76 },
];
const BODY = CHAPTERS.map((c) => `${c.title}\n${c.content}`).join("\n\n");
const BOOK = fakeBook({ content_hash: HASH, title: TITLE, body: BODY });

/** 云上那五格各摆一行（`owner_id` 是登录者在真表里会被盖成的那个值） */
const CELL_SEED: Record<string, unknown> = {
  progress: { chapterIndex: 0, scrollTop: 0, chapterOffset: 0 },
  notes: { v: 1, items: [{ id: "note-f6", content: "另一台写的一条笔记", updatedAt: 1_700_000_000_100, chapterId: null }] },
  summaries: { v: 1, items: [{ id: "sum-f6", content: "另一台写的一份总览", updatedAt: 1_700_000_000_100, chapterId: null }] },
  maps: { v: 1, data: { nodes: [] }, updatedAt: 1_700_000_000_100 },
  graphs: { v: 1, data: { nodes: [] }, updatedAt: 1_700_000_000_100 },
};

interface Device {
  ctx: BrowserContext;
  page: Page;
  backend: Backend;
  cloud: CloudStub;
}

/**
 * 共享的"后端那一份"。`hasBook` 是这一档的**开关**：两台都要**先配好云**再让这本书出现，
 * 否则第一趟开机（云还没配）就把正文搬完了，"同时搬"这个前提当场不成立。
 */
function makeServer() {
  const state = { hasBook: false };
  const row = () => ({
    id: SRV_ID, title: TITLE, author: "", fileName: "两台同时.txt", fileFormat: "txt",
    totalChars: BODY.length, chapterCount: CHAPTERS.length,
    contentHash: HASH, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, joined: true,
  });
  const table: StubTable = {
    ...idleTtsStatus,
    "GET /api/rag/statuses/all": { body: {} },
    "GET /api/novels": () => ({ body: state.hasBook ? [row()] : [] }),
    [`GET ${CH_PATH}`]: { body: CHAPTERS },
    // 往上推一律 500：这一档的判据是"零写"，真写了就要在日志里炸出来，别静静记个 200
    "POST /api/novels": { status: 500, body: { error: "F6：这一档里两台都不该把书推上去" } },
    "POST /api/novels/**": { status: 500, body: { error: "F6：这一档里两台都不该往上推" } },
    "PATCH /api/novels/**": { status: 500, body: { error: "F6：这一档里两台都不该往上改" } },
    "POST /api/sync/**": { body: { ok: true, data: null } },
    "GET /api/sync/**": { body: { ok: true, data: null } },
  };
  return { state, table };
}

async function openDevice(browser: Browser, table: StubTable, shared: FakeCloud): Promise<Device> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript((u) => {
    localStorage.setItem("sync-username", u);
    localStorage.setItem("sync-token", "e2e-token");
  }, USER);
  const backend = await stubBackend(page, table);
  const cloud = await stubCloud(page, {}, shared);
  await openApp(page);
  await expect(sel.folderImportButton(page), "书架得先出来，不然下面全是空判").toBeVisible({ timeout: 20_000 });
  return { ctx, page, backend, cloud };
}

/** 走界面把云开起来并登录（不许绕过界面直接写库——那样量不到"配好了真能用"） */
async function connectCloud(d: Device): Promise<void> {
  await openSettings(d.page);
  await d.page.locator("#cloud-enabled").click();
  await expect(d.page.locator("#cloud-enabled")).toBeChecked();
  await d.page.locator("#cloud-baseurl").fill(cloudBaseUrl(d.page));
  await d.page.locator("#cloud-key").fill(d.cloud.cloud.key);
  await d.page.getByRole("button", { name: "保存地址与钥匙" }).click();
  await d.page.locator("#cloud-email").fill(CLOUD_ACCOUNT.email);
  await d.page.locator("#cloud-password").fill(CLOUD_ACCOUNT.password);
  await d.page.getByRole("button", { name: "登录云端" }).click();
  await expect(d.page.getByText("已登录这台浏览器的云端账号")).toBeVisible();
  await leaveSettings(d.page);
  await expect(d.page.locator("[data-cloud-state]")).toHaveAttribute("data-cloud-state", "on-signed-in");
}

/** 这一页对云端做过的**写**（表与桶；登录换 token 那一发不算——它是会话，不是数据） */
const cloudWrites = (c: CloudStub) =>
  [...c.restHits(), ...c.objectHits()].filter((h) => h.method !== "GET");

/** 云上共享那一份的指纹：五格那几行 + 桶里那只对象的字节 */
const cloudFingerprint = (c: FakeCloud) =>
  JSON.stringify({
    rows: c.dataRows().map((r) => [r.kind, r.key, r.owner_id, r.json, r.updated_at, r.deleted]),
    object: Array.from(c.storedObjectBytes(`novels/${HASH}.txt`) ?? []),
  });

/** 这一页拉过哪几类（读查询串里的 `kind`，不看路径——五发路径完全一样，坑 147 那一族）。
 *  值是 PostgREST 那套写法 `eq.<kind>`，剥掉前缀才是那一类的名字。 */
const pulledKinds = (c: CloudStub) =>
  [...new Set(
    c.restHits()
      .map((h) => new URL(h.url).searchParams.get("kind"))
      .filter((k): k is string => !!k)
      .map((k) => k.replace(/^eq\./, "")),
  )].sort();

/**
 * 直接读这一台的本机库。**为什么不看书架那张卡**：书架那一片是挂载时读的 IndexedDB 快照
 * （`BookSelect.tsx` 的 `savedNovels`），同步途中搬下来的那本要**下一次刷新**才上屏
 * ——拿卡片判会把"搬到了"误判成"没搬到"。读的是产品真写下的那一行，不是桩。
 */
async function localBook(page: Page, title: string): Promise<{ hash: string | null; chapters: number }> {
  return page.evaluate(
    ({ db, title }) =>
      new Promise<{ hash: string | null; chapters: number }>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction(["novels", "chapters"], "readonly");
          const novels = tx.objectStore("novels").getAll();
          const chapters = tx.objectStore("chapters").getAll();
          tx.onerror = () => reject(new Error("读库失败"));
          tx.oncomplete = () => {
            const rows = (novels.result ?? []) as Record<string, unknown>[];
            const hit = rows.find((n) => n.title === title);
            if (!hit) {
              idb.close();
              reject(new Error(`库里还没有《${title}》（现有：${rows.map((r) => String(r.title)).join("/") || "空"}）`));
              return;
            }
            const chs = (chapters.result ?? []) as Record<string, unknown>[];
            resolve({
              hash: typeof hit.contentHash === "string" ? hit.contentHash : null,
              chapters: chs.filter((c) => c.novelId === hit.id).length,
            });
            idb.close();
          };
        };
      }),
    { db: `ai-novel-reader-${USER}`, title },
  );
}

test("F6 两台同时首次搬同一本：各搬一次、两处零写、共享的那一份一个字没动", async ({ browser }) => {
  // 两台各自要跑"配云 + 两趟开机"，30 秒的全局预算不够（那不是判据该红的地方）
  test.setTimeout(120_000);

  const cloud = createFakeCloud({ books: [BOOK] });
  for (const [kind, json] of Object.entries(CELL_SEED)) {
    cloud.putData({ kind, key: HASH, json, owner_id: CLOUD_ACCOUNT_SUB, updated_at: "2026-10-16T00:00:00.000Z" });
  }
  const server = makeServer();
  const a = await openDevice(browser, server.table, cloud);
  const b = await openDevice(browser, server.table, cloud);

  try {
    await connectCloud(a);
    await connectCloud(b);

    const before = cloudFingerprint(cloud);
    // 这一刻，这个账号上多了一本（别的设备导的）：两台都已经配好云了，"同时首次搬"从这里起跑
    server.state.hasBook = true;

    await Promise.all([a.page.reload(), b.page.reload()]);

    // 搬迁真发生了：每台都下了正文。
    //
    // ⚠ **"各下一次"在这一档里是 1～2 次，不是恰好 1**：dev 台架跑的是带 `StrictMode` 的开发构建
    // （`src/main.tsx:60`），挂载副作用会被跑两遍，而 `startSync` 里那个 `setTimeout` 在
    // `prepareSync` 的幂等闸**外面**（`useSyncOrchestration.ts:643-650`）⇒ 两趟开机**并发**跑、
    // 各自都还没看到本机那一行 ⇒ 各下一发（同一枚字节、同一个 novelId，写的是同一行，幂等）。
    // 生产产物不带这道双挂载（`npm run build` 出来的那份只跑一遍）。所以这一档**不声称"恰好一次"**，
    // 它声称的是下面这两条可判、且与档无关的事：**有界**（不是打转）＋**两台都没有往回去写**。
    await expect
      .poll(() => a.backend.count("GET", CH_PATH), { message: "甲得真把正文搬下来" })
      .toBeGreaterThan(0);
    await expect
      .poll(() => b.backend.count("GET", CH_PATH), { message: "乙也得真搬一次" })
      .toBeGreaterThan(0);

    // 两台各自真把它落进了本机库（那五格排在这一圈之后，所以它落地＝这一趟走完了）
    await expect.poll(() => localBook(a.page, TITLE), { message: "甲的本机库要真有这本" })
      .toEqual({ hash: HASH, chapters: 3 });
    await expect.poll(() => localBook(b.page, TITLE), { message: "乙的本机库也要真有这本" })
      .toEqual({ hash: HASH, chapters: 3 });

    const 甲搬 = a.backend.count("GET", CH_PATH);
    const 乙搬 = b.backend.count("GET", CH_PATH);
    const 诊断 = () =>
      `甲：列表 ${a.backend.count("GET", "/api/novels")} 发／正文 ${甲搬} 发／云读 ${a.cloud.restHits().length} 发；` +
      `乙：列表 ${b.backend.count("GET", "/api/novels")} 发／正文 ${乙搬} 发／云读 ${b.cloud.restHits().length} 发`;
    await new Promise((r) => setTimeout(r, 2_500));
    expect(a.backend.count("GET", CH_PATH), `搬完还接着搬＝在打转（${诊断()}）`).toBe(甲搬);
    expect(b.backend.count("GET", CH_PATH), `搬完还接着搬＝在打转（${诊断()}）`).toBe(乙搬);
    expect(甲搬, `一台一顿猛下（${诊断()}）`).toBeLessThanOrEqual(2);
    expect(乙搬, `一台一顿猛下（${诊断()}）`).toBeLessThanOrEqual(2);

    // 五格：每台各拉一次（这是"开机那一趟"，与「读取云端书库」那颗按钮无关）
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      await expect
        .poll(() => pulledKinds(d.cloud), { message: `${名}开机那一趟要把云上五格各取一回` })
        .toEqual(["graphs", "maps", "notes", "progress", "summaries"]);
    }

    // ①②两台都零写：搬下来是一回事，往回去推是另一回事
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      expect(d.backend.count("POST", "/api/novels"), `${名}把刚搬下来的书又推回后端＝多此一举的写`).toBe(0);
      expect(d.backend.count("PATCH", "/api/novels/**"), `${名}不该改后端任何一行`).toBe(0);
      expect(cloudWrites(d.cloud).map((h) => `${h.method} ${h.path}`), `${名}对云端一个字节都不许写`).toEqual([]);
    }

    // ③共享的那一份：两台的动作合起来也没改动云上任何一格
    expect(cloudFingerprint(cloud), "两台搬同一本之后，云上那几行与桶里那只对象应当逐字对得上").toBe(before);
  } finally {
    await a.ctx.close();
    await b.ctx.close();
  }
});
