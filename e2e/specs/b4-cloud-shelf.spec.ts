import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { stubBackend, idleTtsStatus, type Backend } from "../fixtures/backend";
import { stubCloud, cloudBaseUrl, CLOUD_ACCOUNT, CLOUD_ACCOUNT_SUB, fakeBook, type CloudStub } from "../fixtures/cloud";
import { mapFixture, mapPlace } from "../fixtures/map";
import { openApp, sel } from "../pages/app";
import {
  enableCloudFromUi, gotoSettingsPage, leaveSettings, loginThroughUi, openSettings, openSummaryPanel, signIn, signOut,
} from "../pages/settings";
import { panel } from "../pages/panel";
import { chapterSection, miniNovel, importFiles, txtFile, openBook, backToShelf, navChapter, makeLegacyRow } from "../pages/shelf";

/**
 * B4 组：书架上「云端书库」那一段（方案 §19-D 的 2／3／5 条，真浏览器层）。
 *
 * 这一档比 jsdom 那一档（`src/components/layout/__tests__/BookSelect-cloud-shelf.test.tsx`）
 * 多判的只有一件事，而那件事天生只能在浏览器里判：**云字节 → `new File` → `parseFile`
 * 那座桥在真 fetch 下通不通**（jsdom 的 `File` 装不住 fetch 响应的 Blob，实测 `text()`
 * 回字面量 `[object Blob]`，所以逐字节那一格只能压在这里）。
 * 顺带在真页面上钉：默认关 ⇒ 一条 `/cloud` 都不许出去；开了没登录 ⇒ 按钮按住；
 * **按内容哈希**认出同一本 ⇒ 一个字节都不白下（格 3 之后同名不再当同一本，见 BC7）。
 *
 * **会话续期只在这一档量到形状**（§19-D-6 那句"真云会不会自动 refresh"仍未在真云上量过）：
 * 假云里 `expiresIn:1` 的会话一出门就落进"提前 60 秒该续"的窗口，点读取必须先补一发
 * refresh 才轮得到列目录。"续一次就存回来、不许每次点击都续"那一格由 `deps.now` 判，
 * 在 `cloud-client-auth.test.ts`，这里没有可控时钟。
 *
 * 假云挂在同源 `/cloud/**`，**不占 `/api`**（判据 §19-D-7：`vite.config.ts:125` 把 `/api`
 * 全打给真后端，`fixtures/backend.ts:78` 的桩也只认 `/api/`）。判定与单测共用
 * `src/cloud/fake-cloud.ts` 那一份，不在这里另写一遍错误形状。
 */

const USER = "e2e-cloud-user";
/** 章 3 里塞一枚 emoji（代理对）：字节级桥接最容易错的就是这一类字符（坑账 79 那一族） */
const CLOUD_BODY = miniNovel("CLOUD_BODY").replace(
  "船家说从没人见崖上有人下来过",
  "船家说从没人见崖上有人下来过，😀 这一句是码点测试，故意跨代理对。",
);
/**
 * 目录行的 `content_hash` 必须等于正文的真实 sha256：取回那一腿现在会在入库前核对
 * （`useFileParser.ts` 的 expectedHash 闸）。以前这里写短串 `cb1`，等于让假云发一本
 * “目录与正文对不上”的书，还把闸的正确拒绝当成失败。
 */
const CLOUD_HASH = createHash("sha256").update(Buffer.from(CLOUD_BODY, "utf8")).digest("hex");
const CLOUD_TITLE = "云端渡口的故事";
const CLOUD_BOOK = fakeBook({ content_hash: CLOUD_HASH, title: CLOUD_TITLE, body: CLOUD_BODY });

async function openOnline(page: Page): Promise<Backend> {
  const backend = await stubBackend(page, {
    ...idleTtsStatus,
    "GET /api/novels": { body: [] },
    "GET /api/rag/statuses/all": { body: {} },
    // 导入那一腿会往服务器推（`useFileParser.ts:106`），不给桩就是 500 + 一条 warn toast
    "POST /api/novels": { body: { novelId: "srv-cloud-1" } },
    "POST /api/novels/**": { body: { ok: true } },
    // 第七轮 P1#9：指认的后端补指纹腿（HashBackfill patchBackendHash）此前无桩恒吃 500，
    // 回执带着「没能更新」半句而断言全是子串匹配读不到 ⇒ 钉 BC21/BC22 的正反两臂
    "PATCH /api/novels/**": { body: { changed: true } },
    "POST /api/sync/**": { body: { ok: true } },
    "GET /api/sync/**": { body: { ok: true, data: null } },
  });
  await page.addInitScript((u) => {
    localStorage.setItem("sync-username", u);
    localStorage.setItem("sync-token", "e2e-token");
  }, USER);
  await openApp(page);
  await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 20_000 });
  return backend;
}

/**
 * 按分区锚定卡片（同 `b2-shelf.spec.ts:83` 的理由）：云端那张卡的标题也是 `《书名》` 的 h3，
 * 导入成功之后同一本书在「我的书架」与「云端书库」各挂一份，不锚定就是 strict violation。
 */
const inGrid = (page: Page, section: string, title: string) =>
  page
    .locator(`xpath=//h2[contains(., "${section}")]/following::div[contains(@class, "grid")][1]`)
    .getByText(`《${title}》`);
const shelfTitle = (page: Page, title: string) => inGrid(page, "我的书架", title);
const cloudTitle = (page: Page, title: string) => inGrid(page, "云端书库", title);

const cloudSection = (page: Page) => page.locator("[data-cloud-state]");
const scanBtn = (page: Page) => page.locator("#cloud-scan");
const pullBtn = (page: Page, hash = CLOUD_HASH) => page.locator(`[data-cloud-pull="${hash}"]`);

/**
 * 刷一次＝放一趟新的开机同步。**云端那一趟是异步的，落在界面渲染之后**，所以"等按钮出现就立刻查"
 * 会查早——而且下一趟 `reload` 会把还在飞的那一发掐掉，于是三趟一起白等。
 * 2026-10-14 在 Linux 上量到的就是这个形状：BC34／BC35 两条红，同一棵树在 Windows 上快得刚好落在
 * 那个窗里，所以只有 Linux 露出来。给它一个上限，落地了就不再刷（上限内没落地才继续下一趟）。
 */
async function 等到<T>(读: () => Promise<T>, 要: T, 上限毫秒 = 30_000): Promise<T> {
  const 起 = Date.now();
  let 值 = await 读();
  while (值 !== 要 && Date.now() - 起 < 上限毫秒) {
    await new Promise((r) => setTimeout(r, 500));
    值 = await 读();
  }
  return 值;
}

/**
 * 一期＝进度之后，一颗「读取云端书库」出去的是**两发** GET：列目录（`cloud_books`）＋进度那一格（`cloud_data`）。
 * 下面这几条判的是"列目录不许白打第二遍"，所以一律按表数——拿 `/rest/v1/` 总数判会把这一族
 * 悄悄退化成"两发都算目录"，第二遍白打的目录就再也抓不住了（改口径不许顺手把牙磨掉）。
 */
/**
 * **列目录**那一发（"点『读取云端书库』只发一发"那几条判的就是它）。
 * 只认它自己那条查询串：顶栏那格"云"的探针也在 `cloud_books` 上读一行
 * （`select=content_hash&limit=1`，2026-10-16 加的），按路径总数数会把它算进来——
 * 加探针那一批这三条判据当场假红过（判据形状跟着"那一发是谁的"走，不是放宽）。
 */
const booksHits = (cloud: CloudStub) => cloud.hits().filter((h) => h.url.includes("order=uploaded_at.desc"));

/** 走到「开了云端、填好地址与钥匙」这一步。全部通过界面点，不绕过界面直接写库。 */
async function signInCloudAndBack(page: Page, cloud: CloudStub): Promise<void> {
  await enableCloudFromUi(page, cloudBaseUrl(page), cloud.cloud.key);
  await loginThroughUi(page, CLOUD_ACCOUNT.email, CLOUD_ACCOUNT.password);
  await leaveSettings(page);
  await expect(cloudSection(page)).toHaveAttribute("data-cloud-state", "on-signed-in");
}

test.describe("云端那一档默认不出现，且一条请求都不往外走", () => {
  test("BC1：没配过云端 → 书架上没有这一段，`/cloud` 零命中", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);

    await expect(cloudSection(page)).toHaveCount(0);
    expect(cloud.hits(), "云端没开就不该有任何一出网的请求").toHaveLength(0);
  });

  test("BC2：开了但没登录 → 这一段有读数、按钮按住，列目录那一发不许发出", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await enableCloudFromUi(page, cloudBaseUrl(page), cloud.cloud.key);

    // 「检查」是用户按下去才打的那一发：它确实出网，但三条读数各说各的（不许合成"云端没有书"）
    await page.getByRole("button", { name: "检查" }).click();
    await expect(page.getByText("⚠ 还没登录云端账号（下面的列表会是空的）")).toBeVisible();
    await expect(page.getByText("❌ 云端还没登录，或登录已过期").first()).toBeVisible();
    expect(cloud.restHits()).toHaveLength(1);

    await leaveSettings(page);
    await expect(cloudSection(page)).toHaveAttribute("data-cloud-state", "on-signed-out");
    await expect(scanBtn(page)).toBeDisabled();
    await expect(scanBtn(page)).toContainText("请先登录云端");
    await expect(page.getByText(/云端是可选的/)).toBeVisible();
    // 回到书架之后不该多一发——这一条钉的是"未登录那段界面自己不会去探"
    expect(cloud.restHits()).toHaveLength(1);
    expect(cloud.objectHits()).toHaveLength(0);
  });

  test("BC5：钥匙填错 → 第一行说「有回话」、第三行说准那一格，两行不许打嘴", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await enableCloudFromUi(page, cloudBaseUrl(page), "another-ascii-key");

    await page.getByRole("button", { name: "检查" }).click();
    await expect(page.getByText(/Invalid API key/)).toBeVisible();
    // 钥匙不对时云端照样回话（401），所以第一行只能是"连接正常"，不许顺嘴说密钥能用
    await expect(page.getByText(/云端连接正常/)).toBeVisible();
    await expect(page.getByText(/地址与密钥能用/)).toHaveCount(0);
    await expect(page.getByText(/能读到云端书库/)).toHaveCount(0);
    expect(cloud.restHits()).toHaveLength(1);
    await leaveSettings(page);
    await expect(cloudSection(page)).toHaveAttribute("data-cloud-state", "on-signed-out");
  });

  /**
   * key 那格粘进中文或全角空格时，浏览器在 `fetch` 里当场抛（HTTP 头的值只许 ASCII），
   * **一发都没出去**。旧读数是「连不上云端（网络或地址不通）」——那是把用户支去查网络，
   * 而坏的是输入框。这一条是这一版第一次把该格撞出来（当时的红＝下面那句断言不过）。
   */
  test("BC5b：key 里有全角字符 → 说准是输入的问题，并且浏览器一条请求都没发出去", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await enableCloudFromUi(page, cloudBaseUrl(page), "钥匙里有中文");

    await page.getByRole("button", { name: "检查" }).click();
    await expect(page.getByText(/无法发送的字符/).first()).toBeVisible();
    await expect(page.getByText(/连不上云端/)).toHaveCount(0);
    expect(cloud.hits(), "这一格坏在输入框，请求根本不该出网").toHaveLength(0);
  });
});

test.describe("登录之后：看见列表、点一本进书架", () => {
  test("BC3：读腿逐字节落到现有导入链，正文在阅读器里读得回来", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(booksHits(cloud)).toHaveLength(1);
    expect(booksHits(cloud)[0].path).toBe("/cloud/rest/v1/cloud_books");
    expect(cloud.objectHits()).toHaveLength(0);

    await pullBtn(page).click();
    await expect(page.getByText(/已从云端导入《云端渡口的故事》：3 章/)).toBeVisible();
    expect(cloud.objectHits()).toHaveLength(1);
    expect(cloud.objectHits()[0].path).toBe(`/cloud/storage/v1/object/library/novels/${CLOUD_HASH}.txt`);

    // 卡片进了「我的书架」，章数 3 是解析出来的（假云那一列写的也是 3，但只有真解析得出得来）
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    // 真字节那一格：第二章的首句与第三章里那枚 emoji 都得原样读回来
    await shelfTitle(page, CLOUD_TITLE).click();
    await expect(page.locator(".chapter-section").first()).toBeVisible();
    await expect(chapterSection(page, 1)).toContainText("虎牢关的鼓声一夜未停");
    await expect(chapterSection(page, 2)).toContainText("😀 这一句是码点测试");
  });

  test("BC4：本机已有同一本（按内容哈希认出）→ 云端那张卡不再给出口，也不再下第二遍", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(page.getByText(/已从云端导入/)).toBeVisible();
    expect(cloud.objectHits()).toHaveLength(1);

    await scanBtn(page).click();
    await expect(pullBtn(page)).toHaveCount(0);
    await expect(inGrid(page, "云端书库", CLOUD_TITLE)).toBeVisible();
    await expect(page.getByText("已在书架")).toBeVisible();
    expect(cloud.objectHits(), "按内容（那一行的哈希）认出是同一本之后，一个字节都不许再下").toHaveLength(1);
    // 两趟「读取」＝两发列目录，一发都不多（进度那一格走的是另一张表，别把它算进来当"没白打"）
    expect(booksHits(cloud)).toHaveLength(2);
  });

  test("BC6：会话进了续期窗口 → 先补一发 refresh 才轮得到列目录，界面不报错", async ({ page }) => {
    // expiresIn=1 秒：登录拿到的会话一出门就落进"提前 60 秒该续"的窗口
    const cloud = await stubCloud(page, { expiresIn: 1, books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    // 1 发登录 + 至少 1 发 refresh_token，然后才轮到列目录那一发。
    // 后台探针/Realtime 也会走 getLiveSession：expiresIn=1 的假会话让它们各自也能触发续期，
    // 所以这里不钉总数，钉“登录发过、续期发过、列目录还是一发”。
    const authHits = cloud.authHits();
    expect(authHits.some((h) => h.url.includes("grant_type=password"))).toBe(true);
    expect(authHits.some((h) => h.url.includes("grant_type=refresh_token"))).toBe(true);
    expect(booksHits(cloud)).toHaveLength(1);
    await expect(page.locator("[data-cloud-error]")).toHaveCount(0);
  });

  /**
   * 格 3（制作人 2026-10-10「那就做云端那道按同名猜的闸，可以真下一次 21 MB」）把这一条**反着老判据**改判：
   * 老那条是"同名文件照样被去重 ⇒ 零下载"，而丁之后书的身份＝那份字节的 sha256，
   * 同名而字节不同就是**另一本**——那道闸拦掉的正是"云上那本改过内容，我这台永远取不回来"。
   * 两本都从**真入口**进来（本机那本走 `#novel-file-input`，云上那本走假云），所以这一条量的是
   * 卡片徽章＋运行时闸这一整条链，不是桩出来的返回值。
   *
   * 哈希用 node 的 crypto 独立算（BC11／BC15 同一口径）：拿产品自己那只手去预置假云，
   * 红了分不清是谁错。云上那枚刻意与本机那枚**不同**＝"同名而内容不同"那一形。
   */
  test("BC7：云端那本与本机那本同名而字节不同＝另一本：给出口、真下一发、两张同名卡各读各的正文（格 3）", async ({ page }) => {
    const cloudBody = miniNovel("云上那本改了内容");
    const cloudHash = createHash("sha256").update(Buffer.from(cloudBody, "utf8")).digest("hex");
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: cloudHash, title: CLOUD_TITLE, file_name: `${CLOUD_TITLE}.txt`, body: cloudBody })],
    });
    await openOnline(page);
    // 先把同名而内容不同的一本从真文件入口导进来（此时云端还没开，不会有额外一出网）
    await importFiles(page, [{ name: `${CLOUD_TITLE}.txt`, mimeType: "text/plain", buffer: Buffer.from(CLOUD_BODY, "utf8") }]);
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await expect(pullBtn(page, cloudHash), "同名不再等于同一本，那枚出口不许被徽章盖住").toBeVisible();
    await expect(page.getByText("已在书架")).toHaveCount(0);

    await pullBtn(page, cloudHash).click();
    await expect(page.getByText(/已从云端导入《云端渡口的故事》：3 章/)).toBeVisible();
    expect(cloud.objectHits(), "他拍的就是这一发：同名而内容不同要真下去").toHaveLength(1);
    await expect(page.getByText(/书架上已经有同名的一本，这次没再下载/)).toHaveCount(0);

    // 两张同名卡并存，各读各的正文（`miniNovel` 的第二章带着各自的 tag，认这一句就分得清是谁那本）
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(2);
    await shelfTitle(page, CLOUD_TITLE).nth(0).click();
    await expect(page.getByText(/（这一本：云上那本改了内容）/)).toBeVisible();
    await expect(page.getByText(/（这一本：CLOUD_BODY）/)).toHaveCount(0);
    await backToShelf(page);
    await shelfTitle(page, CLOUD_TITLE).nth(1).click();
    await expect(page.getByText(/（这一本：CLOUD_BODY）/)).toBeVisible();
    await expect(page.getByText(/（这一本：云上那本改了内容）/)).toHaveCount(0);
  });
});

/**
 * 2026-10-09 拿制作人的云**只读**跑出来的形状（读数在 `docs/云端书库方案.md` §22）：
 * 库里没建 `cloud_books` 那张表时云端回 **404 `PGRST205`，而且错误也带 CORS 头**，
 * 浏览器读得到正文 ⇒ 界面必须说"那张表还没建"。归成「云端没有这个文件」是把"他没建库"
 * 说成"他书没传"；归成「云端没有回话」是把"答了"说成"没答"。两句都是假话，都要红。
 */
test.describe("云端那张表还没建（真云实测形状）", () => {
  test("BC8：「检查」与书架扫描都说「那张表还没建」，第一行仍许说「有回话」", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [], tableMissing: true });
    await openOnline(page);
    await enableCloudFromUi(page, cloudBaseUrl(page), cloud.cloud.key);

    await page.getByRole("button", { name: "检查" }).click();
    await expect(page.getByText("✅ 云端连接正常")).toBeVisible();
    await expect(page.getByText(/云端书库还没有初始化/).first()).toBeVisible();
    await expect(page.getByText("云端没有这个文件")).toHaveCount(0);

    // 书架那一段走的是另一条腿（`scanCloud`），同一格也得说准
    await loginThroughUi(page, CLOUD_ACCOUNT.email, CLOUD_ACCOUNT.password);
    await leaveSettings(page);
    await scanBtn(page).click();
    await expect(page.locator("[data-cloud-error]")).toContainText("云端书库还没有初始化");
    await expect(page.locator("[data-cloud-pull]")).toHaveCount(0);
    expect(cloud.objectHits(), "表都没有，不许白下去任何一对象").toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P2 写腿（㉔-A／㉕-A／㉖-A／㉗-A，方案 §21.6 的判据 2／3／5 与 §19-D 那批的真浏览器半）。
// 这一档比单测多判的只有一件事：**上云这一跑压在谁的时间线上**——jsdom 里 `void` 掉的
// promise 与界面渲染是两条互不相干的队列，量不出"卡片先出来"这件事。
// ─────────────────────────────────────────────────────────────────────────────

/** 往桶里写的那些发（POST／DELETE）——"没重传""先删对象"都读这一格，GET 下载不算 */
const objectWrites = (cloud: CloudStub) =>
  cloud.hits().filter((h) => h.method !== "GET" && h.path.includes("/storage/v1/"));
const rowWrites = (cloud: CloudStub) =>
  cloud.hits().filter((h) => h.method !== "GET" && h.path.includes("/rest/v1/"));
const deletes = (cloud: CloudStub) => cloud.hits().filter((h) => h.method === "DELETE");
/**
 * 打向**池子那两份**的 DELETE（`cloud_books` 那一行＋桶里那只对象）。㊀-C 之后 App 允许对自己那几格
 * 发 DELETE，所以"零 DELETE"这句换成了"零打向池子的 DELETE"——这一枚就是那条改窄后的靶子。
 */
const poolDeletes = (cloud: CloudStub) =>
  deletes(cloud).filter((h) => h.path.includes("/rest/v1/cloud_books") || h.path.includes("/storage/v1/"));
/**
 * 从库里读书架那几行的**本机事实**（`id`／`title`／`contentHash`）。
 * 按屏幕上的书名数"几本"会数错（云端名单那一枚同名标题也带书名，坑 208），
 * 而这三格判据要的是指纹本身——那一枚只存在库里，所以读库这一层，不读界面。
 */
async function shelfRows(page: Page): Promise<{ id: string; title: string; contentHash: string }[]> {
  const rows = await page.evaluate((u) => new Promise((resolve) => {
    const req = indexedDB.open(`ai-novel-reader-${u}`);
    // 每一条回调都要能落定：`evaluate` 只搬源码不搬闭包，接不住 err 的那一支会把 promise 挂死，
    // 我最后只会看见自己那句"超时"（坑 205）
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("novels")) { db.close(); resolve([]); return; }
      const tx = db.transaction("novels", "readonly");
      const all = tx.objectStore("novels").getAll();
      all.onsuccess = () => { db.close(); resolve(all.result as Record<string, unknown>[]); };
      all.onerror = () => { db.close(); resolve([]); };
      tx.onerror = () => { db.close(); resolve([]); };
    };
  }), USER);
  return (rows as Record<string, unknown>[]).map((r) => ({
    id: String(r.id ?? ""), title: String(r.title ?? ""), contentHash: String(r.contentHash ?? ""),
  }));
}
const pendingLine = (page: Page) => page.locator("[data-cloud-pending]");

test.describe("写腿：上架不等云端（㉔-A）", () => {
  test("BC9：云端挂住 6 秒，卡片不许等它——先上架，回执随后才到", async ({ page }) => {
    const cloud = await stubCloud(page, { uploadDelayMs: 6_000 });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    const t0 = Date.now();
    await importFiles(page, [txtFile("山门的雪.txt", miniNovel("山门的雪"))]);
    await expect(shelfTitle(page, "山门的雪")).toBeVisible({ timeout: 5_000 });
    const shelfMs = Date.now() - t0;
    // 这一条就是"不许 await 上云"的牙：改成写完才上架，这里必红（读数会写到消息里）
    expect(shelfMs, `卡片等了 ${shelfMs} ms 才出现：那一跑把上云挂到了导入头上`).toBeLessThan(5_000);

    await expect(page.getByText(/已把《山门的雪》传到云端/)).toBeVisible({ timeout: 30_000 });
    expect(objectWrites(cloud)).toHaveLength(1);
    expect(rowWrites(cloud)).toHaveLength(1);
    await expect(pendingLine(page)).toHaveCount(0);
  });

  test("BC10：云端回 500 → 导入照成、云端那一栏挂着「还没上云」，点「补发」补得回去", async ({ page }) => {
    const cloud = await stubCloud(page, { uploadFails: { status: 500, body: { message: "内部错误" } } });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    await importFiles(page, [txtFile("挂住的这本.txt", miniNovel("挂住的这本"))]);
    await expect(shelfTitle(page, "挂住的这本")).toBeVisible();
    await expect(page.getByText(/还没上传到云端：云端回了一个没认出来的错/)).toBeVisible({ timeout: 30_000 });

    await expect(page.locator("[data-cloud-pending-list]")).toContainText("尚未上传到云端 1 本");
    await expect(pendingLine(page)).toContainText("已重试 1 次未成功");
    // 挂着不等于白挂着：原文字节要真的停在这台机器上，「补发」才是颗活的按钮
    expect(await page.evaluate((u) => new Promise((resolve) => {
      const req = indexedDB.open(`ai-novel-reader-${u}`);
      req.onerror = () => resolve({ hasStore: false, keys: [], why: String(req.error) });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("cloudPendingBlobs")) { db.close(); resolve({ hasStore: false, keys: [], why: "库里没有待传字节仓" }); return; }
        const tx = db.transaction("cloudPendingBlobs", "readonly");
        const all = tx.objectStore("cloudPendingBlobs").getAllKeys();
        all.onsuccess = () => { db.close(); resolve({ hasStore: true, keys: all.result as unknown[], why: "" }); };
        tx.onerror = () => { db.close(); resolve({ hasStore: true, keys: [], why: String(tx.error) }); };
      };
    }), USER)).toMatchObject({ hasStore: true, keys: expect.arrayContaining([expect.any(String)]) });

    cloud.cloud.setOptions({ uploadFails: undefined });
    await page.getByRole("button", { name: "补发" }).click();
    await expect(page.getByText(/已重新上传 1 本/)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("[data-cloud-pending-list]")).toHaveCount(0);
    // 补发只补那一本：一次点一发上传，不许反复刷公网（㉖-A 的原话）
    expect(objectWrites(cloud)).toHaveLength(2);
    await scanBtn(page).click();
    await expect(cloudTitle(page, "挂住的这本")).toBeVisible();
  });
});

test.describe("写腿：同 hash 不重传（㉕-A）、删本机不带走池子那两份（㉗-A／㊀-E）、App 里没有池子的删除手（㉝）", () => {
  const SAME_BODY = miniNovel("SAME_BODY");
  /** 独立实现算出来的锚（node 的 crypto）——拿我自己那份纯 TS 去预置假云，红了分不清是谁错 */
  const SAME_HASH = createHash("sha256").update(Buffer.from(SAME_BODY, "utf8")).digest("hex");

  test("BC11：云端已经有字节相同的这一本 → 一个字节都不重传，回执说的是「没重传」", async ({ page }) => {
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: SAME_HASH, title: "云上那一本", file_name: "云上那一本.txt", body: SAME_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    // 本机换了个文件名再导一次：文件名字不同、字节相同 ⇒ 幂等锚要认出来
    await importFiles(page, [txtFile("本机这一本.txt", SAME_BODY)]);
    await expect(shelfTitle(page, "本机这一本")).toBeVisible();
    await expect(page.getByText(/云端已有《本机这一本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });
    expect(objectWrites(cloud), "云端已有同一本还往桶里写＝白花一次出站流量").toHaveLength(0);
    expect(rowWrites(cloud), "也不该再往表里塞第二行").toHaveLength(0);
    // 待传那一栏不许冒出来：这一本**目的已经达成**，挂着它是假话（账在 IndexedDB 不在 localStorage）
    await expect(page.locator("[data-cloud-pending-list]")).toHaveCount(0);
  });

  test("BC12：删本机不许带走池子那两份，重列云端仍能看见那本", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(objectWrites(cloud)).toHaveLength(0);

    page.once("dialog", (d) => void d.accept());
    await page.getByTitle("删除此书", { exact: true }).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(0);

    // ㊁ 之后"这一趟有没有 DELETE 出门"已经不是判据（云上真有我那五格时删除**就该**发摘格那一发，
    // 那是 BC13B 的靶），所以这里按**打在哪一张表**判：池子那两份永远零 DELETE（㉝／㊀-E）
    expect(poolDeletes(cloud), "㉗-A／㊀-E：删本机不许把池子那两份一起带走（那是不可逆的，而且是全用户的）").toHaveLength(0);
    // 换到"能看见全量的那一面"重列，而不是信我这一发的返回值（坑 81／86）
    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(poolDeletes(cloud)).toHaveLength(0);
  });

  /**
   * 2026-10-09 ㉝ 立的是"整条旅程一发 DELETE 都不许出去"。**㉗-A／㊀-C 之后这句不再成立，也不该成立**：
   * 云上属于我的那五格是"这个人还要不要这本"的那一份，**删除那一刻**就得替这个账号摘掉。
   * 于是这一条只钉**射程**：池子那两份（`cloud_books` 那一行＋桶里那只对象）**永远零 DELETE**（㉝／㊀-E），
   * 因为删它会打掉别人书架上那本"以后还能取回"；界面上也**不许长出那颗手**（没有『删云端』那颗按钮）。
   *
   * 对照臂在同一段的 BC13B：那条真打出一发 `DELETE` 到 `cloud_data`，说明这一档的读手是活的
   * ——不然"零 DELETE"可能只是我没数到（坑账 115／134）。
   *
   * 红的方式：把删除手加回 `client.ts` 并在卡片上挂一颗按钮 → 下面两句同时红。
   */
  test("BC13：界面上没有「删云端那一份」那颗手，整条旅程对池子那两份零 DELETE（㉝／㊀-E）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();

    /**
     * 动作清单要在**还没点取回之前**查。刀 P3 第一次跑这一条是**绿的**——我把这两句放在了
     * `pullBtn().click()` 之后，而那本一旦进书架，卡片上的按钮就被「已在书架」那枚徽章换掉了，
     * 于是"这颗按钮不存在"是恒真（坑账 76 同族：负向判据站的不是能出错的那一侧）。
     */
    const assertNoDeleteAffordance = async () => {
      const ALLOWED = new Set(["读取云端书库", "重新读取", "读取中...", "补发", "加入书架", "下载解析中..."]);
      const names = (await cloudSection(page).locator("button").allInnerTexts()).map((n) => n.trim()).filter(Boolean);
      expect(names.filter((n) => !ALLOWED.has(n)), `云端那一段只许有『读取／补发／加入书架』这三类动作，实际是：${names.join("、")}`).toEqual([]);
      await expect(cloudSection(page).getByRole("button", { name: /删/ })).toHaveCount(0);
    };
    await assertNoDeleteAffordance();

    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    page.once("dialog", (d) => void d.accept());
    await page.getByTitle("删除此书", { exact: true }).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(0);
    // 书架上那本没了 ⇒ 云端那张卡的出口又回来了，这一侧也照样不许有删除动作
    await assertNoDeleteAffordance();

    // ㊀-C 之后"这一趟有没有 DELETE 出门"不再是判据，**打在哪一张表**才是
    expect(poolDeletes(cloud), "㉝／㊀-E：取回与删本机都不许碰池子那两份，那一发只归管理页").toHaveLength(0);
    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(poolDeletes(cloud)).toHaveLength(0);
  });

  /**
   * BC13B：㊁ 规则①在浏览器层（**挂点判据**）——点『从书架移除』那一刻，云上**那一枚指纹**名下我的那几格当场摘掉，
   * 那句话真上屏幕（`data-notice`，不是只写控制台）。
   *
   * 为什么㊁ 之后浏览器层还要单独一条：jsdom 那一档（`BookSelect-cloud-shelf`）判的是级联那几只手接没接上，
   * 这一条判的是**真页面 + 真浏览器 fetch** 那一发打到 `cloud_data`、键是真从本机那一行里读出来的指纹，
   * 而且摘完只剩在册那本（射程）。
   *
   * 在册那一本的格用**它自己库里记的那枚指纹**摆（不硬编码 `cb1`）：取回那条路到底把哪一枚写进本机那行，
   * 是这一条要一起量出来的事实，不是我该猜的前提——写错的那一版会让"另一本被带走"那一句误红。
   */
  test("BC13B：点删除那一刻，云上那一枚指纹名下我那一格当场摘掉，回执要说出来（㊁）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    // 本机导一本"这台要留着"的：它那一格是射程的靶（在册的一本一个字都不许动）
    await importFiles(page, [txtFile("在册的那本.txt", miniNovel("在册的那本"))]);
    await expect(shelfTitle(page, "在册的那本")).toBeVisible();
    // 云端那一栏的名单是组件里的 `useState`：没点『读取云端书库』就没有那张卡，`pullBtn` 压根不存在（坑 215）
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    const rows = await shelfRows(page);
    expect(rows.length, "书架上应该有两本（一台导的一本云上取回的）").toBe(2);
    // 取回那一本到底记没记指纹：没记就压根没有云上那半句可说，这一条要红给我看，不许静默跳过
    for (const r of rows) expect(r.contentHash, `《${r.title}》本机那行没有内容指纹 ⇒ 那一发压根打不出去`).toBeTruthy();
    const keepHash = rows.find((r) => r.title === "在册的那本")!.contentHash;
    const goneHash = rows.find((r) => r.title === CLOUD_TITLE)!.contentHash;
    expect(keepHash, "两本记了同一枚指纹：样本没分开，这一条判不出射程").not.toBe(goneHash);

    cloud.cloud.putData({ kind: "notes", key: keepHash, json: { v: 1, items: [] } });
    cloud.cloud.putData({ kind: "notes", key: goneHash, json: { v: 1, items: [] } });

    // 点名删**那一本**：同名标题在「云端书库」那一栏还挂着一份（坑 208），所以只许在书架那个 grid 里找卡片
    page.once("dialog", (d) => void d.accept());
    await page
      .locator(`xpath=//h2[contains(., "我的书架")]/following::div[contains(@class, "grid")][1]/div[.//h3[contains(., "《${CLOUD_TITLE}》")]]`)
      .locator('[title="删除此书"]')
      .click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(0);
    await expect(shelfTitle(page, "在册的那本")).toBeVisible();

    // 回执那句要上屏幕（删除那一记走的是 `data-notice`，不是扫描那一栏）：只记在控制台等于读者看不见
    await expect(page.locator("[data-notice]")).toContainText("这本书在云端的数据已一并清除 1 条（笔记 1）", { timeout: 20_000 });
    const dataDeletes = deletes(cloud).filter((h) => h.path.includes("/rest/v1/cloud_data"));
    expect(dataDeletes, "摘格那一发要真出门，且只打 `cloud_data`").toHaveLength(1);
    expect(decodeURIComponent(dataDeletes[0].url)).toContain(`key=in.(${goneHash})`);
    expect(poolDeletes(cloud), "同一趟里池子那两份不许被碰").toHaveLength(0);
    // 换到"能看见那张表的那一面"重列：在册那一本的那格一个字不动（坑 81／86：别信我这一发的返回值）
    const left = cloud.cloud.dataRows().filter((r) => r.kind === "notes").map((r) => r.key);
    expect(left).toEqual([keepHash]);
  });

  /**
   * BC13C：㊁ 拆掉"空书架不对账"那道护栏之后的形状——**删掉最后一本也当场摘干净**。
   *
   * 旧那一形（㊀-C）是"这台报上去的是空清单 ⇒ 那一趟不对账 ⇒ 云上那几格留着，界面上要讲清为什么没对"。
   * ㊁ 不需要那道护栏：摘格那一发**按那一枚指纹**打、压根不问书架上有几本，所以"这台只剩这一本"
   * 与"这台还有五本"是同一条路。这一条判的就是这件事，顺带钉**比对腿没回来**：
   * 删完再点一次『读取云端书库』，不许多出一发 DELETE，而且**云上那一格（＝另一台在删之后写的）必须还在**。
   * 后一句不是多余的（刀 KE3）：删除那一刻这台已经把那一格摘空了，"扫描不许多发 DELETE"若只数发数
   * 会绿在"没靶可摘"上 ⇒ 必须留一格活靶在那儿（坑 175）。
   */
  test("BC13C：删掉最后一本 ⇒ 云上那一格照样当场摘掉；再点一次『读取』不许多出一发 DELETE（㊁ 没有比对腿）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();
    const rows = await shelfRows(page);
    expect(rows.length).toBe(1);
    const goneHash = rows[0].contentHash;
    cloud.cloud.putData({ kind: "notes", key: goneHash, json: { v: 1, items: [] } });

    page.once("dialog", (d) => void d.accept());
    await page.getByTitle("删除此书", { exact: true }).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(0);

    await expect(page.locator("[data-notice]")).toContainText("已一并清除 1 条", { timeout: 20_000 });
    expect(cloud.cloud.dataRows().filter((r) => r.kind === "notes"), "书架空了那一形照样摘得动（不再看这台报得出几本）").toEqual([]);

    cloud.cloud.putData({ kind: "notes", key: "另一台刚写的那格", json: { v: 1, items: [{ id: "n-8", content: "另一台在删之后写的那条笔记", createdAt: 1, updatedAt: 1 }] } });
    const afterDelete = deletes(cloud).length;
    await scanBtn(page).click();
    /**
     * 这一句不是装饰（刀 KE3 第一次没红就是这么来的）：`click()` 只等点击动作本身，而 `expect(值).toHaveLength()`
     * **不会重试**——扫描那一趟的尾巴（五发列＋摘格）还没跑完，这一数就已经按"没多"绿了。
     * R6H-5：不睡死窗（摘格逻辑将来改成异步调度，1.2s 就量不到、KE3 那把刀白落），改等
     * **扫描真落定的边界**——`scanCloud` 收尾把 `cloudListing` 翻回 false，按钮从 disabled
     * 恢复 enabled（文案从"读取中..."变回）。按钮没锁过＝判据前提塌了，单独一格守着。
     */
    await expect(scanBtn(page), "扫描期间按钮必须锁着（这一格塌了＝disabled 链被改，下面的收敛等待在等一个不存在的信号）").toBeDisabled();
    await expect(scanBtn(page)).toBeEnabled({ timeout: 20_000 });
    expect(deletes(cloud), "比对那一只手已经拆了：扫描那一趟不许替这台再摘任何东西").toHaveLength(afterDelete);
    expect(cloud.cloud.dataRows().filter((r) => r.kind === "notes"), "云上那一格是另一台的，这台书架空着也不许替账号摘它").toHaveLength(1);
  });

  /**
   * BC13D：**『取回』只是一只读手**（㊁ 把丙那一记整条反过来的那一条）＋固有代价①在浏览器层的形状。
   *
   * 丙（制作人 10-12 午「选丙」）那一版是"点『取回』当场摘那五格"；㊁ 把摘格的手搬回**删除那一刻**，
   * 于是『取回』一个字都不往云上写。这条判三件事：
   * 1. 删除那一刻五格当场摘（`key=in.(那一枚)` 五发，只打 `cloud_data`）；
   * 2. **删完之后往云上按同一枚指纹再摆一格**（＝另一台在删之后又写了这一次——㊁ 口径里云上那一格
   *    只能这么来）⇒ 紧接着点『取回』把正文搬回来，**一发 DELETE 都不许多、那一格必须还在**。
   *    这一格不能省（刀 KE2 教的）：删除那一刻那五格已经空了，直接点『取回』去判"零发 DELETE"
   *    会绿在"压根没东西可摘"上，把丙那只手装回去也照样绿（坑 175：靠"今天没靶"绿着的防线要造一条打通它的对照刀）。
   *    取回来的仍是一本**干净的正文**（那五样是别台后来写的，不是这台退掉的那五样）＝代价①；
   * 3. **正控**：下一次扫描要真把云上那一格当"新增"落回本机——读腿活着，
   *    前面那句"没落回来"才算数（坑 134／214）。
   */
  test("BC13D：『取回』一个字都不往云上写；误删之后取回来的是干净的正文，而读腿照样活着（㊁＋代价①）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    // 摘格打的键＝这台**真记下来**的那枚指纹（不硬编码 `cb1`）；没落住这一条要红给我看
    const rows = await shelfRows(page);
    const hash = rows.find((r) => r.title === CLOUD_TITLE)!.contentHash;
    expect(hash, "取回那一本没把云端指纹落到本机行上 ⇒ 摘格那一发压根打不中").toBeTruthy();

    const KINDS = ["progress", "notes", "summaries", "maps", "graphs"] as const;
    for (const kind of KINDS) cloud.cloud.putData({ kind, key: hash, json: { v: 1, items: [] } });
    cloud.cloud.putData({ kind: "notes", key: "别的书", json: { v: 1, items: [] } });

    page.once("dialog", (d) => void d.accept());
    await page.getByTitle("删除此书", { exact: true }).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toHaveCount(0);
    await expect(page.locator("[data-notice]")).toContainText("已一并清除 5 条", { timeout: 20_000 });
    expect(cloud.cloud.dataRows().filter((r) => r.key === hash), "删除那一刻就该一行不剩").toEqual([]);

    // 靶留到『取回』那一发手里（刀 KE2）：按同一枚指纹再摆一格＝另一台在删之后写的
    cloud.cloud.putData({ kind: "notes", key: hash, json: { v: 1, items: [{ id: "n-9", content: "另一台刚写的那条笔记", createdAt: 1, updatedAt: 1 }] } });

    const afterDelete = deletes(cloud).length;
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(deletes(cloud), "㊁：『取回』不许替这台摘任何东西（那一发压根没这只手）").toHaveLength(afterDelete);
    expect(cloud.cloud.dataRows().filter((r) => r.key === hash), "取回那一刻云上那一格必须一格不少（有靶才判得出「不许打」）").toHaveLength(1);
    expect(cloud.cloud.dataRows().some((r) => r.key === "别的书"), "点名拿这一本，不许把另一本也带走").toBe(true);
    expect(poolDeletes(cloud), "池子那两份（`cloud_books`＋桶）不许被碰").toHaveLength(0);
    await expect(page.locator("[data-cloud-notice]")).toContainText("已从云端导入", { timeout: 20_000 });

    // 正控：读腿活着——上面那一格（＝另一台在删之后写的）下一次扫描要真把它当"新增"落回本机。
    // 前面那句"取回没把它摘掉"与"云上那一格还在"全靠这一条撑着：读腿要是压根不动，
    // 那两句绿的是我的桩不是产品（坑 134／214）。
    await scanBtn(page).click();
    await expect(page.locator("[data-cloud-notice]")).toContainText("云端的笔记：新增 1 条", { timeout: 20_000 });
  });
  /**
   * ㉚㉜：这一段列的是**全用户共用的一池**，所以每本要标出是谁传上来的。
   * 认的是云端盖章的 `owner_id`（假云按登录者的 `sub` 盖，与真表的 `DEFAULT (auth.jwt() ->> 'sub')` 同形），
   * **不是**书名——这一档比 jsdom 那条多判的正是"那把 `sub` 是真从 JWT 里解出来的"。
   */
  test("BC14：池子里我传的说「我传的」、别人传的说「别人传的」（认人不认书名）", async ({ page }) => {
    const OTHER = "22222222-2222-2222-2222-222222222222";
    const cloud = await stubCloud(page, {
      books: [
        fakeBook({ content_hash: CLOUD_HASH, title: CLOUD_TITLE, body: CLOUD_BODY, owner_id: CLOUD_ACCOUNT_SUB }),
        fakeBook({ content_hash: "cb2", title: "别人传的那本", body: miniNovel("别人传的那本"), owner_id: OTHER }),
      ],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();

    await expect(page.locator(`[data-cloud-uploader="${CLOUD_HASH}"]`)).toHaveText("我传的");
    await expect(page.locator('[data-cloud-uploader="cb2"]')).toHaveText("别人传的");
    // 别人传的那一本照样给取回出口：池子是共用的，读不限制（㉚），限制只落在"删"那一格（BC13）
    await expect(page.locator('[data-cloud-pull="cb2"]')).toBeVisible();
  });
});

/**
 * ㉜ 第 3 步（制作人 2026-10-09「3和4都同意」）：书架上「同一本」**只认内容哈希**，不认文件名。
 *
 * §27 那一格的形状是"从云端把同一本书换个文件名再取一遍，书架上就长出第二份原文"——
 * 旧判定比的是文件名，那一格一直是漏的。这里判两条腿接上的那一环：
 * ①写腿把指纹落到本机那一行上，而且**落到 IndexedDB**（刷新一次页面，列表是从库里重读的，
 *   只活在组件 state 里的那份假象活不过刷新）；②读腿据此不再给取回出口，一个字节都不下。
 */
test.describe("取回按内容并入（㉜ 第 3 步）", () => {
  const BODY = miniNovel("BODY");
  /** 独立实现算出来的锚（node 的 crypto），不用产品自己那只手（BC11 同一口径） */
  const HASH = createHash("sha256").update(Buffer.from(BODY, "utf8")).digest("hex");

  test("BC15：本机这本换了文件名，云端那张卡也认得出是同一本——刷新一遍之后照样认", async ({ page }) => {
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: HASH, title: "云上那一本", file_name: "云上那一本.txt", body: BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    // 同一批字节换个文件名从真入口导进来：写腿算出同一枚指纹，并把它落到本机那一行
    await importFiles(page, [txtFile("本机这一本.txt", BODY)]);
    await expect(shelfTitle(page, "本机这一本")).toBeVisible();
    await expect(page.getByText(/云端已有《本机这一本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await scanBtn(page).click();
    await expect(inGrid(page, "云端书库", "云上那一本")).toBeVisible();
    await expect(pullBtn(page, HASH), "换了文件名也是同一本，这一格不许再给取回出口").toHaveCount(0);
    await expect(page.getByText("已在书架")).toBeVisible();

    // 刷新：这一发把"哈希到底落在库里还是只落在 state 里"切开——不落库的话这里就会重新长出出口
    await page.reload();
    await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 20_000 });
    await expect(cloudSection(page)).toHaveAttribute("data-cloud-state", "on-signed-in", { timeout: 20_000 });
    await scanBtn(page).click();
    await expect(inGrid(page, "云端书库", "云上那一本")).toBeVisible();
    await expect(pullBtn(page, HASH), "列表是从 IndexedDB 重读的：指纹没落到那一行，上面那一格就是假的").toHaveCount(0);
    await expect(page.getByText("已在书架")).toBeVisible();
    expect(cloud.objectHits(), "认出同一本之后一个字节都不该下").toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 一期＝进度（文档 §34 的分期那一节；表在 §38 第 5 步建好的那张 `cloud_data`）。
// 这一档比 jsdom 那一档（`src/cloud/__tests__/cloud-progress.test.ts`）多判的是同一件事：
// **真页面上那一发到底有没有出去、落在哪一列上**。假云的 `dataRows()` 是"能看见全量的那一面"，
// 判"落没落到那一行"要重列它，不读 fetch 的返回值（坑 81／86／87 同一口径）。
// ─────────────────────────────────────────────────────────────────────────────

const P_BODY = miniNovel("P_BODY");
/** 独立实现算出来的锚（node 的 crypto）：拿我自己那份纯 TS 去核对，红了分不清是谁错 */
const P_HASH = createHash("sha256").update(Buffer.from(P_BODY, "utf8")).digest("hex");

const dataHits = (cloud: CloudStub) => cloud.hits().filter((h) => h.path.includes("/rest/v1/cloud_data") || h.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer"));
const dataWrites = (cloud: CloudStub) => dataHits(cloud).filter((h) => h.method !== "GET");
const shelfMainText = (page: Page) => page.locator("main");

test.describe("一期：阅读进度那一格上云／下云（①②㉛㉞）", () => {
  test("BC16：翻到第三章再回书架 ⇒ 假云收到那一发，`key` 是内容指纹、json 里只有第几章", async ({ page }) => {
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: P_HASH, title: "进度这本", file_name: "进度这本.txt", body: P_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    await importFiles(page, [txtFile("进度这本.txt", P_BODY)]);
    await expect(shelfTitle(page, "进度这本")).toBeVisible();
    // 指纹先落到本机那一行（㉜ 第 3 步），进度那一发才拿得出 `key`——这句回执就是那一格落好的凭据
    await expect(page.getByText(/云端已有《进度这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await openBook(page, "进度这本");
    await navChapter(page, 2).click();
    await backToShelf(page);
    // 切书那一下不等满防抖：上一本那一发立刻出去（读者很可能再也不回到那一本）
    await expect
      .poll(() => dataWrites(cloud).length, { timeout: 20_000, message: "回书架之后云端该收到那一发进度" })
      .toBeGreaterThan(0);

    // ⚠ 「那一发出去了」与「那一格落住了」是两件事：假云的请求计数在 `page.route` 里**先**记（`fixtures/cloud.ts:51`），
    //    表是 `await cloud.fetchImpl(...)` **之后**才改（同一文件 52 行）⇒ 上一版在这里同步读表，
    //    八工全量跑时撞出 `Received length: 0`（写那一发的 poll 已经过了，表还没落）。
    //    判据读的必须是"能看见全量的那一面"，并且**等满那一窗**——这条红过一次才知道要这么写。
    const progressRows = () => cloud.cloud.dataRows().filter((r) => r.kind === "progress");
    await expect
      .poll(() => progressRows().length, { timeout: 20_000, message: "重列假云那张表才算落住（返回值说了不算）" })
      .toBe(1);
    const rows = progressRows();
    expect(rows[0].key, "key 必须是内容指纹——本机 novelId 换台设备就变，拿它当键会把进度挂错地方").toBe(P_HASH);
    expect(rows[0].owner_id).toBe(CLOUD_ACCOUNT_SUB);
    const json = rows[0].json as Record<string, unknown>;
    expect(json.chapterIndex).toBe(2);
    expect(json, "章 id 是本机现造的 UUID，压根不许上云").not.toHaveProperty("chapterId");
    expect(json, "本机 novelId 同理").not.toHaveProperty("novelId");
    expect(rows[0].updated_at, "设备那一把要送出去（㉛）").toBeTruthy();
  });

  test("BC17：有会话的时候翻章真会发一发（对照臂）；把开关关掉之后再翻就一发都不许多（⑩）", async ({ page }) => {
    // 抬的是**时间预算**，一条判据都没松。这一条自己装着：等进度那一发出去的 8 秒防抖轮询＋等挂点防抖
    // 走满的 10 秒硬等＋两轮"开书→翻章→回书架"，而默认天花板只有 30 秒。满档八工并行下实测：
    // 绿的那一跑 22.8 秒（余量 7 秒），红的那一跑顶到 32.3 秒报 `Test timeout of 30000ms exceeded`
    // （红在最后那句"回书架之后卡片还写着已读至第 2 章"，断言本身没失败）。单拎六遍全绿＝纯争用。
    test.setTimeout(60_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: P_HASH, title: "进度这本", file_name: "进度这本.txt", body: P_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile("进度这本.txt", P_BODY)]);
    await expect(shelfTitle(page, "进度这本")).toBeVisible();

    // 对照臂：开关开着＋有会话，翻一章回书架该真出去一发。这一臂不是为了好看——
    // 没有它，下面那句"关掉之后零发"站在"压根没人登录"那一侧，天生红不了（坑 126）。
    await openBook(page, "进度这本");
    await navChapter(page, 2).click();
    await backToShelf(page);
    await expect
      .poll(() => dataWrites(cloud).length, { timeout: 20_000, message: "开关开着时那一发该出去" })
      .toBeGreaterThan(0);
    const sentWhileOn = dataWrites(cloud).length;

    // 正臂：把云总开关关掉。会话还在（没退出登录），所以这一格唯一能拦住的只有那道开关闸。
    await openSettings(page);
    await gotoSettingsPage(page, "sync");
    await page.locator("#cloud-enabled").click();
    await expect(page.locator("#cloud-enabled")).not.toBeChecked();
    await leaveSettings(page);
    await expect(cloudSection(page)).toHaveCount(0);

    await openBook(page, "进度这本");
    await navChapter(page, 1).click();
    await backToShelf(page);
    await expect(shelfMainText(page)).toContainText("已读至第 2 章", { timeout: 20_000 });
    // 本机这一份照常落盘（关云不许把进度本身关掉），并且要等满挂点那 8 秒防抖再说零发
    await page.waitForTimeout(10_000);
    expect(dataWrites(cloud), "⑩：开关关着时这一条新腿一发都不许多出去").toHaveLength(sentWhileOn);
    expect(dataHits(cloud).filter((h) => h.method === "GET").length, "关掉之后连'列一下进度'也不该有").toBe(0);
  });

  test("BC18：按「读取云端书库」把云上那一格进度拿下来，本机卡片改口「已读至第 3 章」", async ({ page }) => {
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: P_HASH, title: "进度这本", file_name: "进度这本.txt", body: P_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    // 第一次读云端：本机还没这本（按指纹找不到的那一格只能"不动"），先把书取回来
    await scanBtn(page).click();
    await pullBtn(page, P_HASH).click();
    await expect(shelfTitle(page, "进度这本")).toBeVisible({ timeout: 30_000 });

    /**
     * 这一格**排在『取回』后面摆**，但理由换了（㊁，制作人 2026-10-12 午「我接受你的全部建议」）：
     * 『取回』今天**一个字都不往云上写**（摘格只在删除那一刻，`BC13D` 判的就是这件事），所以摆前摆后
     * 都不会被那一发抹掉——这里仍然排后面，是因为这条要判的是**另一台后来写的那一格能不能并进来**，
     * `updated_at` 也跟着往后推一分钟把这个身份写死。
     * 摆晚一步不影响它本意那件事：**下云那一发真把云上那一格并进本机**。
     * `owner_id` 要按登录者那一枚摆，否则 RLS 那一侧压根不给列（㉚）。
     */
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB,
      kind: "progress",
      key: P_HASH,
      json: { chapterIndex: 2 },
      updated_at: new Date(Date.now() + 60_000).toISOString(),
    });

    // 第二次「重新读取」才轮得到进度：这一发要真的把云上那一格并进本机
    await scanAndWaitDone(page, cloud);
    await expect(shelfMainText(page)).toContainText("已读至第 3 章", { timeout: 20_000 });
    expect(dataHits(cloud).filter((h) => h.method === "GET").length, "下云那一发是列这一类，不是随便撞的").toBeGreaterThan(0);

    // 落下去之后不许立刻再推回去盖掉云端（合并时刷 `Date.now()` 就正好是那个假绿）
    const writesAfterPull = dataWrites(cloud).length;
    await scanAndWaitDone(page, cloud);
    await expect(shelfMainText(page)).toContainText("已读至第 3 章");
    expect(dataWrites(cloud), "刚从云上拿下来的那一格本机就是最新，重读一遍不该再写一发").toHaveLength(writesAfterPull);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §43：没指纹的那几本（乙＝点名，丙＝指认原文件）。
//
// 为什么要这一档：文档 §43.3 量到的形状是**他真机上全部 7 本都没有指纹**——指纹＝导入那一刻的
// 原文字节 sha256（`src/cloud/write.ts:116`），而本机 `NovelRecord` 与后端 `novels` 都不留那份字节
// （`src/db/database.ts:9-15`、`server/database.js:23-33`）⇒ "自动重算"这一支压根不存在。
// 丙只能是界面上的一只手，而那只手在 jsdom 里判不了两件事：真 `input type=file` 的 filechooser
// 走不走得通、走通之后**真浏览器算出来的那枚 sha256** 有没有落进假云那一行的 `key`（坑 92 同族）。
//
// 这一档用的形状就是他真机那批的形状：**云端关着的时候把书导进来**（`pushTarget` 在闸后面才算指纹，
// 所以那一行至今没有 `contentHash`）。
// ─────────────────────────────────────────────────────────────────────────────

const H_BODY = P_BODY;
const H_NAME = "没指纹那本.txt";
/** 与 BC16 同一个锚：node 的 crypto 独立算，不用产品自己那份纯 TS 核对（红了分不清是谁错） */
const H_HASH = P_HASH;

const noHashPanel = (page: Page) => page.locator("[data-hash-nohash-list]");
const noHashRow = (page: Page, title: string) =>
  page.locator("[data-hash-nohash]").filter({ hasText: `《${title}》` });
const pickBtn = (page: Page, title: string) => noHashRow(page, title).locator("button[data-hash-pick]");
const hashNotice = (page: Page) => page.locator("[data-hash-notice]");
/**
 * 那只隐藏的 `input`：判的就是"用完要把值清掉"这一行。
 * 为什么单独钉：不清值的话，读者**第二次指认同一只文件**时浏览器不再发 `change`（同一只 input 的值没变），
 * 点上没反应、也没有任何回执。⚠ 这一格在 Playwright 的 `filechooser` 路径上**撞不出来**——
 * `setFiles()` 是直接派发事件的，摘掉那一行 BC22 照样绿（刀 HB8 实测少牙）。所以这里不演"第二次点没反应"，
 * 改成**直接读那个观测量**：用完必须是空的。
 */
const hashInput = (page: Page) => page.locator("#novel-hash-input");
const progressRows = (cloud: CloudStub) => cloud.cloud.dataRows().filter((r) => r.kind === "progress");
/**
 * **列目录**那一发（书架那条读腿）。只能按它自己那条查询串认：`cloud_books` 上还有别的 GET
 * （指认那一趟自己就带两发：查这本在不在云上、配额那一发 `select=size_bytes`）。
 */
/**
 * 把**库里**某一本书的书名改掉（裸 IndexedDB）——制造"React state 与库不一致"的人造形状。
 *
 * 为什么要它：指认做成之后那一页会**重读本机库**（`BookSelect.refreshAfterHashAttach`），
 * 而"重读一次"这件事在界面上只有在**库里与 state 不一样**时才看得出来：库里改名、屏幕上还是旧名，
 * 重读之后才换成新名。只断言"名单少了一行"是看不出重读的——那一行 `onAttached` 就能让它消失。
 */
async function renameShelfBookInDb(page: Page, db: string, oldTitle: string, newTitle: string): Promise<void> {
  await page.evaluate(
    ({ db, oldTitle, newTitle }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const tx = open.result.transaction("novels", "readwrite");
          tx.onerror = () => reject(new Error(`改书名失败：${String(tx.error)}`));
          const store = tx.objectStore("novels");
          const all = store.getAll();
          all.onsuccess = () => {
            const rows = (all.result ?? []) as { id: string; title: string }[];
            const hit = rows.find((r) => r.title === oldTitle);
            if (!hit) { reject(new Error(`库里没有《${oldTitle}》（现有：${rows.map((r) => r.title).join("/")}）`)); return; }
            store.put({ ...hit, title: newTitle });
          };
          tx.oncomplete = () => resolve();
        };
      }),
    { db, oldTitle, newTitle },
  );
}

const catalogueLists = (cloud: CloudStub) =>
  cloud.hits().filter((h) =>
    h.method === "GET" && h.path.includes("/rest/v1/cloud_books") && h.url.includes("order=uploaded_at.desc"));

/** 云端关着导一本 + 翻一章（那一趟必须零发）→ 回来开云端。三条用例共用。 */
async function importWhileOff(page: Page, cloud: CloudStub): Promise<Backend> {
  const backend = await openOnline(page);
  await importFiles(page, [txtFile(H_NAME, H_BODY)]);
  await expect(shelfTitle(page, "没指纹那本")).toBeVisible();

  await openBook(page, "没指纹那本");
  await navChapter(page, 2).click();
  await backToShelf(page);
  expect(dataWrites(cloud), "⑩：云端关着时读一整趟也不许出一发").toHaveLength(0);
  // 口径丁之后导入那一刻就有指纹了，"关着云端"不再等于"没指纹"——这里抹掉那一格，
  // 演的正是制作人真机上那批：**升级之前**导的书（名单与「指认原文件」那只手只看 contentHash 在不在，
  // 不看 id 长什么样，所以 id 保持派生那枚不影响这一档要判的东西）。
  await makeLegacyRow(page, USER, "没指纹那本");
  return backend;
}

test.describe("§43 没指纹的那几本：点名与指认（乙＋丙）", () => {
  test("BC21：开云端之后界面上点名（那几本没有指纹）；指认同一只文件 ⇒ 那一格落住、进度恰好一发、`key` 是那只文件的指纹", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [] });
    const backend = await importWhileOff(page, cloud);
    await signInCloudAndBack(page, cloud);

    await expect(noHashPanel(page)).toBeVisible();
    // 文案与云解耦（第五轮块 1）：这句说的是"指纹是什么、为什么要你指认"，不再写"它们的阅读进度上不了云"
    // ——那句在云关着时读不通，正是那一块要解开的结（云关也能补那一半在设置页那只工具上判）。
    // 判的是**栏目标题**上那句总述（每一行是书名＋文件名＋那只手），所以按栏判而不是按行判
    await expect(noHashPanel(page)).toContainText("缺少识别标记");
    await expect(noHashPanel(page)).not.toContainText("上不了云");
    await expect(noHashRow(page, "没指纹那本")).toContainText("没指纹那本.txt");
    expect(dataWrites(cloud), "名单只读本机列表，出现它不该多打一发").toHaveLength(0);

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickBtn(page, "没指纹那本").click(),
    ]);
    await chooser.setFiles(txtFile(H_NAME, H_BODY));

    await expect(hashNotice(page)).toContainText("已同步到云端");
    // 第七轮 P1#9：指认四件事的后端腿（patchBackendHash）此前在 e2e 恒吃 500——openOnline
    // 桩表没有 PATCH，回执带着「没能更新」半句而四条旅程的断言全是子串匹配读不到 ⇒
    // 把 patchBackendHash 整段删掉旅程照绿。钉住：回执不许带失败半句，那一发恰好一发、
    // 打在这本书的 /hash 上、补的是那只文件的指纹（fill-once 形状）。
    await expect(hashNotice(page), "后端补指纹没落住会拼进回执，不许假装没事").not.toContainText("没能更新");
    const patches = backend.seen().filter((h) => h.method === "PATCH");
    expect(patches, "指认的后端补指纹腿恰好一发").toHaveLength(1);
    expect(patches[0].path, "fill-once 的目标是这本书的 /hash 格").toContain("/hash");
    expect(JSON.parse(patches[0].body ?? "{}"), "补的是那只文件的字节指纹").toMatchObject({ contentHash: H_HASH });
    await expect
      .poll(() => progressRows(cloud).length, { timeout: 20_000, message: "指认之后那一格要真落到假云表上" })
      .toBe(1);
    const row = progressRows(cloud)[0];
    expect(row.key, "key 必须是那只文件的字节指纹，不是本机那枚 novelId").toBe(H_HASH);
    expect((row.json as Record<string, unknown>).chapterIndex, "翻到第 3 章那一条要跟着上去").toBe(2);
    expect(row.json, "本机章 id 不许上云").not.toHaveProperty("chapterId");
    // 第五轮块 3：指认顺手把**原文那份字节**也送上云（云上那份原先只有"导入那一刻"送过，老书从来没送过）
    await expect
      .poll(() => cloud.objectHits().length, { timeout: 20_000, message: "指认之后原文那一发要真打出去" })
      .toBeGreaterThan(0);
    expect(cloud.objectHits().at(-1)?.path, "送上云的就是用户刚指认的那份字节").toBe(
      `/cloud/storage/v1/object/library/novels/${H_HASH}.txt`,
    );
    // 闭环：补完之后这本从名单里消失
    await expect(noHashRow(page, "没指纹那本")).toHaveCount(0);
  });

  test("BC22：指认一只**名字对不上**的文件 → 先问一次；取消则一个字都不写、一发都不出去；认了才按那只文件算", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [] });
    const backend = await importWhileOff(page, cloud);
    await signInCloudAndBack(page, cloud);

    const asked: string[] = [];
    let accept = false;
    page.on("dialog", async (d) => {
      asked.push(d.message());
      if (accept) await d.accept(); else await d.dismiss();
    });

    // 第一支：取消。按错的字节落指纹会让这本在云端认成另一本，那一发覆写下去回不来。
    let [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickBtn(page, "没指纹那本").click(),
    ]);
    await chooser.setFiles(txtFile("改了名的另一本.txt", H_BODY));
    await expect(hashNotice(page)).toContainText("没有做任何更改");
    // 用完要把值清掉：不清的话第二次指认**同一只文件**时浏览器不再发 `change`——点下去没反应、也没回执。
    // 这个症状在 Playwright 的 `filechooser` 路径上撞不出来（`setFiles()` 直接派发事件，刀 HB8 实测少牙），
    // 所以钉**观测量本身**：那一发之后这只 input 必须是空的。
    await expect(hashInput(page)).toHaveValue("");
    expect(asked, "名字对不上必须问一次").toHaveLength(1);
    expect(asked[0]).toContain("文件名");
    expect(dataWrites(cloud)).toHaveLength(0);
    expect(progressRows(cloud)).toHaveLength(0);
    // 第七轮 P1#9 对照臂：取消连后端补指纹那一发也不许出
    expect(backend.seen().filter((h) => h.method === "PATCH"), "取消＝后端那一格也不许动").toHaveLength(0);
    await expect(noHashRow(page, "没指纹那本")).toBeVisible();

    // 第二支：用户认了 ⇒ 就照他选的这只文件算（内容一样，所以指纹还是那一枚）
    accept = true;
    [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickBtn(page, "没指纹那本").click(),
    ]);
    await chooser.setFiles(txtFile("改了名的另一本.txt", H_BODY));
    await expect(hashNotice(page)).toContainText("已同步到云端");
    await expect.poll(() => progressRows(cloud).length, { timeout: 20_000 }).toBe(1);
    expect(progressRows(cloud)[0].key).toBe(H_HASH);
    expect(asked, "两支各问一次").toHaveLength(2);
  });

  test("BC23：开了云端但没登录 → 指认照样把指纹落住，进度那一发不许出去，回执说「没登录」不说成功（㉒／⑩）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [] });
    await importWhileOff(page, cloud);
    await enableCloudFromUi(page, cloudBaseUrl(page), cloud.cloud.key);
    await leaveSettings(page);

    await expect(noHashRow(page, "没指纹那本")).toBeVisible();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickBtn(page, "没指纹那本").click(),
    ]);
    await chooser.setFiles(txtFile(H_NAME, H_BODY));

    await expect(hashNotice(page)).toContainText("没登录");
    await expect(hashNotice(page)).not.toContainText("已同步到云端");
    expect(dataWrites(cloud), "没有会话就不该有一发写").toHaveLength(0);
    expect(cloud.restHits().filter((h) => h.method !== "GET").length).toBe(0);
  });

  /**
   * BC37（2026-10-16 制作人在真机上提的：「指认原文件成功后应该自动重新获取并刷新页面」）：
   * 做成之后**这一页自己重列一发云端目录**，人不用去按「重新读取」。
   *
   * 锚只能打在**列目录那条查询串**上：`cloud_books` 上还有别的 GET（指认那一趟自己会查"这本在不在云上"
   * 与配额那一发 `select=size_bytes`）——按"几发 GET"数，量到的是它们（jsdom 那一档实测踩到过一次）。
   */
  test("BC37：指认做成之后这一页自己重列一发云端目录、并重读一次本机书架（两样都不用人去按刷新）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [] });
    await importWhileOff(page, cloud);
    await signInCloudAndBack(page, cloud);
    await expect(noHashPanel(page)).toBeVisible();

    // 邻居那一本（有指纹、会出现在「我的书架」）：下面拿它当"这一页重没重读本机库"的读数
    const NEIGHBOR = "邻居本";
    const RENAMED = "邻居本（库里改过名）";
    await importFiles(page, [txtFile(`${NEIGHBOR}.txt`, "第一章 邻居\n\n邻居那一本的正文。\n")]);
    await expect(shelfTitle(page, NEIGHBOR)).toBeVisible();

    // 先真读一次目录（用户自己按的那一下）⇒ 计数有个起点，"多了一发"才说得清
    // 邻居那本一导上去，云上目录里就有它了（这一条不再看"云端书库里还没有书"那个空态）
    await page.locator("#cloud-scan").click();
    await expect
      .poll(() => catalogueLists(cloud).length, { timeout: 20_000, message: "用户那一发列目录要真出去（计数的起点）" })
      .toBe(1);

    // 只在**库里**改名：屏幕上还是旧名（这一条自己就是对照组——没重读就不许出现新名）
    await renameShelfBookInDb(page, `ai-novel-reader-${USER}`, NEIGHBOR, RENAMED);
    await expect(shelfTitle(page, NEIGHBOR), "对照组：改的是库，页面上还停在旧名").toBeVisible();
    expect(await shelfTitle(page, RENAMED).count(), "改库那一下本身不该让界面动（动了就不是在判重读）").toBe(0);

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      pickBtn(page, "没指纹那本").click(),
    ]);
    await chooser.setFiles(txtFile(H_NAME, H_BODY));
    await expect(hashNotice(page)).toContainText("已同步到云端");

    // ① 云上刚多了一份原文 ⇒ 目录该重列一发
    await expect
      .poll(() => catalogueLists(cloud).length, { timeout: 15_000, message: "做成之后这一页该自己重列一发" })
      .toBe(2);
    // ② 本机那一份也要重读：库里的新名字上了屏（只发生在"重读一次"之后）
    await expect(shelfTitle(page, RENAMED), "做成之后这一页重读了本机库（库里的新名上屏）").toBeVisible();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 二期＝笔记／摘要那一叠（文档 §45）在真页面上的两条。
//
// jsdom 那一档（`src/cloud/__tests__/cloud-cell.test.ts`）判的是编排手本身；这一档只多判一件事：
// **那一叠在真页面上到底有没有出去、取回来之后在界面上有没有家。**
// 后半个尤其要紧：摘要面板那三组是按 `type` 分组的（`SummaryPanel.tsx:277-279` 压根不看 `chapterId`），
// 所以"哨兵落对了但 `type` 丢了"这一种形状在数据层一切正常、在界面上三张卡一张都不剩
// ——坑 137（立判据先问它读哪个观测量）在浏览器层的版本。
//
// 这一档**过去**判不到的（现已结清）：**墓碑下发**原先只在 jsdom 判过（`cloud-cell.test.ts`＋`useNotes-internals`），
// 这一档没那条腿——10-10 由 **BC26** 补上（云上那条带墓碑 ⇒ 真页面上本机那一行跟着软删，读回库而不是看话术）。
// 仍未量（点名）：真云上的并发写、真云端到端的墓碑跨设备（§45.7／本轮后台架那一趟）。
// ─────────────────────────────────────────────────────────────────────────────

const CELL_BODY = miniNovel("CELL_BODY");
/** 独立实现算出来的锚（同 BC16）：拿产品自己那只手核对，红了分不清是谁错 */
const CELL_HASH = createHash("sha256").update(Buffer.from(CELL_BODY, "utf8")).digest("hex");
const CELL_TITLE = "整叠这本";
const CELL_FILE = "整叠这本.txt";
/** 云上那把戳要新于本机一切，否则逐条 LWW 会把它当旧的丢掉（那条判据在 jsdom 那一档） */
const CELL_MOM = Date.now() + 60_000;

/**
 * 下云是**按类分列**的（三类各一发 GET），判"少取了一类"只能看查询串里的 `kind=eq.X`——
 * `path` 把查询串剥掉了，拿它判就退化成"三发都算撞过 cloud_data"（坑 147）。
 */
const kindGets = (cloud: CloudStub, kind: string) =>
  dataHits(cloud).filter((h) => h.method === "GET" && h.url.includes(`kind=eq.${kind}`));
const kindRows = (cloud: CloudStub, kind: string) => cloud.cloud.dataRows().filter((r) => r.kind === kind);

/**
 * 点「读取云端书库」并**等到这一趟真跑完**再返回。
 *
 * 为什么不能点完就断言写数：那五格拉取是异步的，按钮还停在「读取中...」时写数当然还是旧值；
 * 判据会绿在"那一趟还没开始写"，而不是"这一趟不该写"（坑 289 家族：判据过得是错的理由）。
 * 先等至少一发新的 GET 出门（证明这一趟真开始了），再等按钮回到「重新读取」（证明它收工了）。
 */
async function scanAndWaitDone(page: Page, cloud: CloudStub): Promise<void> {
  const before = dataHits(cloud).filter((h) => h.method === "GET").length;
  await scanBtn(page).click();
  await expect
    .poll(() => dataHits(cloud).filter((h) => h.method === "GET").length, { timeout: 20_000, message: "这一趟至少该发一发新的 GET" })
    .toBeGreaterThan(before);
  await expect
    .poll(async () => (await scanBtn(page).innerText()).trim(), { timeout: 20_000, message: "按钮该从「读取中...」回到「重新读取」" })
    .toBe("重新读取");
}

/**
 * 进书要点**自己那一格**的卡：点过「读取云端书库」之后，同一本书在「我的书架」与「云端书库」
 * 各挂一张同名卡 ⇒ 全局按标题点会撞 strict violation（`inGrid` 那一段同一理由）。
 */
async function openShelfBook(page: Page, title: string): Promise<void> {
  await shelfTitle(page, title).click();
  await expect(page.locator(".chapter-section").first()).toBeVisible();
}

test.describe("二期：笔记／摘要整叠在真页面上出去与回来（①②㉛㉝③）", () => {
  test("BC24：按「读取云端书库」取回那一叠摘要 ⇒「全书分析」里三条各有一张卡（不是三颗「生成」按钮）", async ({ page }) => {
    test.setTimeout(120_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: CELL_HASH, title: CELL_TITLE, file_name: CELL_FILE, body: CELL_BODY })],
    });
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB,
      kind: "summaries",
      key: CELL_HASH,
      updated_at: new Date(CELL_MOM).toISOString(),
      json: {
        v: 1,
        items: [
          { id: "g1", chapterIndex: null, chapterTitle: "全书总览", content: "云上取回的全书总览正文", type: "global", tokensUsed: 11, createdAt: CELL_MOM - 3000, updatedAt: CELL_MOM - 3000 },
          { id: "t1", chapterIndex: null, chapterTitle: "剧情时间线", content: "云上取回的时间线正文", type: "timeline", tokensUsed: 12, createdAt: CELL_MOM - 3000, updatedAt: CELL_MOM - 3000 },
          { id: "p1", chapterIndex: null, chapterTitle: "全书人物关系", content: "云上取回的人物关系正文", type: "characters", tokensUsed: 13, createdAt: CELL_MOM - 3000, updatedAt: CELL_MOM - 3000 },
        ],
      },
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(CELL_FILE, CELL_BODY)]);
    await expect(shelfTitle(page, CELL_TITLE)).toBeVisible();
    // 指纹落住是这一格的前置：那一叠的 `key` 就是它，没有它下云那一发压根认不出"这叠属于这本"
    await expect(page.getByText(/云端已有《整叠这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await scanBtn(page).click();
    await expect
      .poll(() => kindGets(cloud, "summaries").length, { timeout: 20_000, message: "摘要那一类该被列一遍" })
      .toBeGreaterThan(0);
    await expect
      .poll(() => kindGets(cloud, "notes").length, { timeout: 20_000, message: "笔记那一类也该被列一遍" })
      .toBeGreaterThan(0);

    await openShelfBook(page, CELL_TITLE);
    await openSummaryPanel(page);
    await panel.tab(page, "全书分析").click();
    // `exact: true` 是要的：空状态那颗按钮的名字是「生成全书总览」，含住"全书总览"这个子串——
    // 不 exact 会在"三张卡都没了"时点到生成按钮上，把红演成一次 AI 调用（坑 126：负向判据要站在能出错的那一侧）
    for (const [label, text] of [
      ["全书总览", "云上取回的全书总览正文"],
      ["剧情时间线", "云上取回的时间线正文"],
      ["全书人物关系", "云上取回的人物关系正文"],
    ] as const) {
      await panel.root(page).getByRole("button", { name: label, exact: true }).click();
      await expect(panel.text(page, text)).toBeVisible({ timeout: 20_000 });
    }

    // 刚从云上拿下来的那一叠，本机就是最新：回书架再读一遍不许把它推回去盖掉云端（合并时刷"现在"就正好是那个假绿）。
    // 先等**进度**那一发落定再数：读这一本本身就该出一发进度（BC16 判的就是它），上一版直接拿总数比
    // 撞在这发还没出去的窗上，报出来像"重读把摘要推回去了"（实测 1 发 POST 就是这么来的）。
    await backToShelf(page);
    await expect
      .poll(() => kindRows(cloud, "progress").length, { timeout: 20_000, message: "进度那一发该落定" })
      .toBeGreaterThan(0);
    const writesBefore = dataWrites(cloud).length;
    await scanAndWaitDone(page, cloud);
    await expect(cloudSection(page)).toHaveAttribute("data-cloud-state", "on-signed-in");
    expect(dataWrites(cloud), "重读一遍不该再多写一发").toHaveLength(writesBefore);
  });

  test("BC25：界面上记一条笔记 ⇒ 假云那一行装的是整叠（`key`＝指纹、条目里没有本机 id），换书那一下不等满防抖", async ({ page }) => {
    test.setTimeout(120_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: CELL_HASH, title: CELL_TITLE, file_name: CELL_FILE, body: CELL_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(CELL_FILE, CELL_BODY)]);
    await expect(shelfTitle(page, CELL_TITLE)).toBeVisible();
    await expect(page.getByText(/云端已有《整叠这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await openShelfBook(page, CELL_TITLE);
    await openSummaryPanel(page);
    await panel.tab(page, "笔记").click();
    await panel.root(page).locator("#note-input").fill("云上要有这一条");
    await panel.button(page, "保存笔记").click();

    // 回书架＝面板卸载：那一发不该等满 8 秒防抖（读者很可能再也不回到这一本）
    await backToShelf(page);
    await expect
      .poll(() => kindRows(cloud, "notes").length, { timeout: 20_000, message: "重列假云那张表才算落住（返回值说了不算）" })
      .toBe(1);
    const row = kindRows(cloud, "notes")[0];
    expect(row.key, "key 必须是内容指纹：本机 novelId 换台设备就变，拿它当键会把笔记挂错地方").toBe(CELL_HASH);
    expect(row.owner_id).toBe(CLOUD_ACCOUNT_SUB);
    const items = (row.json as { items: Record<string, unknown>[] }).items;
    expect(items, "一格装的是这本书这一类的全部，不是单条").toHaveLength(1);
    expect(items[0].content).toBe("云上要有这一条");
    expect(items[0], "章 id 是本机现造的 UUID，压根不许上云").not.toHaveProperty("chapterId");
    expect(items[0], "本机 novelId 同理").not.toHaveProperty("novelId");
    expect(typeof items[0].chapterIndex, "章要用序号带过去，两边各自换算").toBe("number");
    expect(row.updated_at, "行上那把＝叠里最新一条的设备时刻，不是『现在』").toBeTruthy();
  });

  /**
   * BC25b＝B 口径的用户可见失败（2026-10-21 制作人拍「B 根治」）：
   * 云端没有 `merge_cloud_cell` 时，保存笔记必须**明确提示升级**，不许退回旧的直写 `cloud_data`，
   * 也不许把本机那条笔记弄丢；把假云开关拨回去之后，「补发」要能把那一格补上去。
   *
   * 待补推账一变就会发 `UNSENT_CHANGED_EVENT`，书架那行当场刷新——判据不 reload，
   * 量的就是"用户保存后回到书架马上能看到什么"。
   */
  test("BC25b：云端没有合并函数 ⇒ 提示升级、不退回直写、本机笔记不丢；补装后补发成功", async ({ page }) => {
    test.setTimeout(120_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: CELL_HASH, title: CELL_TITLE, file_name: CELL_FILE, body: CELL_BODY })],
      mergeRpcMissing: true,
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(CELL_FILE, CELL_BODY)]);
    await expect(shelfTitle(page, CELL_TITLE)).toBeVisible();
    await expect(page.getByText(/云端已有《整叠这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await openShelfBook(page, CELL_TITLE);
    await openSummaryPanel(page);
    await panel.tab(page, "笔记").click();
    const content = "B 口径：没有合并函数也不能退回旧写法";
    await panel.root(page).locator("#note-input").fill(content);
    await panel.button(page, "保存笔记").click();
    await backToShelf(page);

    await expect
      .poll(
        () => cloud.hits().filter((h) => h.path.includes("/rest/v1/rpc/merge_cloud_cell")).length,
        { timeout: 20_000, message: "缺函数的那一发 RPC 要真出门" },
      )
      .toBeGreaterThan(0);
    // 不能数所有 POST cloud_data：读这一本本身会推**进度**那一格（那是允许的 CAS）。
    // 笔记有没有走回退，看云上最后有没有 notes 那一行——直写回退一定会把它造出来。
    expect(
      cloud.cloud.dataRows().filter((r) => r.kind === "notes"),
      "缺函数时退回了直写 cloud_data（B 口径不许）",
    ).toHaveLength(0);

    const unsent = page.locator("[data-cloud-unsent-list]");
    await expect(unsent).toContainText("云端还没升级写入函数", { timeout: 20_000 });
    await expect(unsent).toContainText("重新跑一次");
    expect(await unsent.textContent()).not.toContain("断网期间");

    const local = await readAllNotes(page);
    expect(local.some((n) => String(n.content) === content), "失败路径把本机笔记弄丢了").toBe(true);
    expect(cloud.cloud.dataRows().filter((r) => r.kind === "notes"), "缺函数时云上不该多出那一格").toHaveLength(0);

    cloud.cloud.setOptions({ mergeRpcMissing: false });
    await page.locator("#cloud-flush-unsent").click();
    await expect(unsent).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(() => kindRows(cloud, "notes").length, { timeout: 20_000 }).toBe(1);
    const items = (kindRows(cloud, "notes")[0].json as { items: Array<{ content: string }> }).items;
    expect(items.some((i) => i.content === content), "补发上去的不是那条笔记").toBe(true);
  });

  /**
   * BC26＝㉝③ 那一格在**浏览器层**的凭据（这一档原先自认没判：见上面 §45 那段末尾那句"墓碑下发只在 jsdom 判过"）。
   *
   * 量的是"另一台"：本机库里有两条笔记（裸 IndexedDB 种的——界面上没有一只旋钮能把一条笔记摆成
   * "云上已经删了、本机还活着"那一形），云上那一格里一条带墓碑、一条比本机旧。点「读取云端书库」之后：
   * ①回执点名"1 条按云端记录删除"②**读回本机那一行**真带 `deleted`（不看界面话术）
   * ③没带墓碑那条**正文一个字没被盖**（它的戳比本机旧 ⇒ 走 `kept` 那一支）且仍没有 `deleted`
   * ④下云那一发的查询串里不许出现 `deleted=is.false`（出现就是"把云上删掉的那条当没有"，下一次整叠推回去会复活）。
   *
   * ③④是 ①②的**正向对照臂**（坑 155）：读取路径要是压根没跑，①②会因为"什么都没发生"而假绿不了——
   * 但少了③④这一对，"合并腿整条没被调用"与"墓碑那一支单独坏了"两种坏法就分不开。
   */
  test("BC26：云上那条带墓碑 → 本机这一条跟着软删（㉝③ 在真页面上，另一台删的）", async ({ page }) => {
    test.setTimeout(120_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: CELL_HASH, title: CELL_TITLE, file_name: CELL_FILE, body: CELL_BODY })],
    });
    const LOCAL_MOM = CELL_MOM - 60_000;
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB,
      kind: "notes",
      key: CELL_HASH,
      updated_at: new Date(CELL_MOM).toISOString(),
      json: {
        v: 1,
        items: [
          // 云上这条已被本人删掉：戳比本机新 ⇒ 逐条 LWW 赢家是云端那一枚墓碑
          { id: "bc26-dead", chapterIndex: null, chapterTitle: "全书", content: "云上删掉的那条", source: "user", sourceLabel: "", createdAt: LOCAL_MOM - 3000, updatedAt: CELL_MOM - 3000, deleted: CELL_MOM },
          // 同格里这条活着，但戳比本机旧 ⇒ 本机赢，一个字不许动（对照臂）
          { id: "bc26-alive", chapterIndex: null, chapterTitle: "全书", content: "云上那条更旧的正文", source: "user", sourceLabel: "", createdAt: LOCAL_MOM - 9000, updatedAt: CELL_MOM - 90_000 },
        ],
      },
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(CELL_FILE, CELL_BODY)]);
    await expect(shelfTitle(page, CELL_TITLE)).toBeVisible();
    await expect(page.getByText(/云端已有《整叠这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await seedTwoLocalNotes(page, LOCAL_MOM);

    await scanBtn(page).click();
    await expect(page.getByText(/1 条按云端记录删除/)).toBeVisible({ timeout: 30_000 });

    await expect
      .poll(() => readLocalNote(page, "bc26-dead"), { timeout: 20_000, message: "本机那一行要真落下墓碑那一格" })
      .toMatchObject({ deletedIsNumber: true, content: "云上删掉的那条" });
    await expect
      .poll(() => readLocalNote(page, "bc26-alive"), { timeout: 20_000, message: "对照那条：读取路径是活的，正文字一个字都不许被盖" })
      .toMatchObject({ deletedIsNumber: false, content: "本机自己写的那条" });

    const gets = kindGets(cloud, "notes");
    expect(gets.length, "笔记那一格必须真列过一遍").toBeGreaterThan(0);
    expect(gets.some((h) => h.url.includes("deleted=is.false")), "下云把软删的那条过滤掉＝删掉的笔记下一次整叠推回来会复活").toBe(false);
  });
});

/**
 * 往本机库里种两条挂在《整叠这本》名下的笔记（`chapterId` 用笔记那一类的"不挂章"哨兵）。
 * 不许空转：`novels` 里必须已有那本（指纹落住了），而 `notes` 里这两个 id 本来必须不存在——
 * 已经存在就说明上一趟残留或种重了，那这条判据会恒过。
 */
async function seedTwoLocalNotes(page: Page, mom: number): Promise<void> {
  await page.evaluate(
    ({ db, novelId, mom }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction(["novels", "notes"], "readwrite");
          tx.onerror = () => reject(new Error(`种笔记失败：${String(tx.error)}`));
          const books = tx.objectStore("novels").get(novelId);
          books.onsuccess = () => {
            if (!books.result) { reject(new Error(`库里没有那本（novelId＝${novelId}），这一台压根挂不上笔记`)); return; }
            const store = tx.objectStore("notes");
            const dead = store.get("bc26-dead");
            const alive = store.get("bc26-alive");
            dead.onsuccess = () => {
              if (dead.result) { reject(new Error("本机已经有 bc26-dead 那一条，这台不干净")); return; }
              alive.onsuccess = () => {
                if (alive.result) { reject(new Error("本机已经有 bc26-alive 那一条，这台不干净")); return; }
                for (const [id, content] of [["bc26-dead", "云上删掉的那条"], ["bc26-alive", "本机自己写的那条"]] as const) {
                  store.put({ id, novelId, chapterId: "__book__", chapterTitle: "", content, source: "user", sourceLabel: "", createdAt: mom - 3000, updatedAt: mom });
                }
              };
            };
          };
          tx.oncomplete = () => resolve();
        };
      }),
    { db: `ai-novel-reader-${USER}`, novelId: CELL_HASH, mom },
  );
}

/** 读回本机那一行的两个观测量（`deleted` 在不在＝㉝③ 落没落住；`content`＝有没有被盖） */
async function readAllNotes(page: Page): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(
    ({ db }) =>
      new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const tx = open.result.transaction("notes", "readonly");
          const got = tx.objectStore("notes").getAll();
          got.onerror = () => reject(new Error("读不到本机笔记表"));
          got.onsuccess = () => resolve(got.result as Array<Record<string, unknown>>);
        };
      }),
    { db: `ai-novel-reader-${USER}` },
  );
}

async function readLocalNote(page: Page, id: string): Promise<{ deletedIsNumber: boolean; content: string }> {
  return page.evaluate(
    ({ db, id }) =>
      new Promise<{ deletedIsNumber: boolean; content: string }>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const tx = open.result.transaction("notes", "readonly");
          const got = tx.objectStore("notes").get(id);
          got.onerror = () => reject(new Error(`读不到笔记 ${id}`));
          got.onsuccess = () => {
            const rec = got.result as Record<string, unknown> | undefined;
            if (!rec) { reject(new Error(`本机库里没有笔记 ${id}：那两条压根没种进去`)); return; }
            resolve({ deletedIsNumber: typeof rec.deleted === "number", content: String(rec.content ?? "") });
          };
        };
      }),
    { db: `ai-novel-reader-${USER}`, id },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 三期＝地图那一叠（口径甲，制作人 2026-10-10 深夜「按照甲」，文档 §57）在真页面上的两条。
//
// jsdom 那一档（`src/cloud/__tests__/cloud-stack.test.ts`）判的是编排手本身；这一档多判的只有两件事，
// 而那两件事天生只能在浏览器里判：
// 1. **取回来的那一叠真画在屏幕上**——`pullCloudStacks` 写的是库，而面板画的是组件 state 里那一份
//    （`BookTab.tsx` 的地图 effect 读 `loadMap`）。写腿落对了、面板没重读，症状是"数据在库里而读者看见的还是旧图"，
//    那是坑 93／161 那一族（界面到不了的那只手没牙）在浏览器层的形状。
// 2. **甲那句"换掉的还留着"读者看得见、那颗按钮按得动**——`superseded` 留在库里不等于在界面上，
//    而"一键换回"要真把那一发推上云（只在 jsdom 判过的话，挂错父面、少传 props、忘了重画都抓不到）。
//
// 仍未判（点名）：图谱那一叠（同一只手换个类，`cloud-stack.test.ts` 有臂）；**生成**地图／图谱之后那一发
// 上云只在静态清单与 jsdom 判过（浏览器层要真厂商或假厂商端点，代价另计）。
// ─────────────────────────────────────────────────────────────────────────────

const STACK_BODY = miniNovel("STACK_BODY");
const STACK_HASH = createHash("sha256").update(Buffer.from(STACK_BODY, "utf8")).digest("hex");
const STACK_TITLE = "整叠地图这本";
const STACK_FILE = "整叠地图这本.txt";
/** 本机那叠是五分钟前画的、云上那叠是刚刚 ⇒ 整叠换的赢家是云上那份（写反方向就红在这里） */
const STACK_LOCAL_MOM = Date.now() - 5 * 60_000;
const STACK_CLOUD_MOM = Date.now() + 60_000;
/**
 * 两份各带一枚只有自己能认出来的地名。**判"画的是哪一份"只看图上有没有那个地名**，不看回执话术——
 * 回执与图不一致（面板没重读库）正是这一档要抓的那一格。
 */
const LOCAL_MAP = mapFixture([mapPlace("p1", "本机大陆", 1, "", 500, 500), mapPlace("p-local", "本机那座城", 2, "p1", 700, 400)]);
const CLOUD_MAP = mapFixture([mapPlace("p1", "云上大陆", 1, "", 500, 500), mapPlace("p-cloud", "云上那座城", 2, "p1", 300, 400)]);

/** 那一叠在本机那一行上的样子：画的那份＋留着的那份＋它是怎么没的 */
interface LocalMapState {
  dataNames: string;
  supersededNames: string;
  supersededFrom: string;
  deletedIsNumber: boolean;
}

/**
 * 往本机库里种那一叠地图（裸 IndexedDB——界面上没有任何旋钮能把一叠地图摆成"云上已经有一份更新的"）。
 * 不许空转：`novels` 里必须已有那本（指纹落住了），而 `maps` 里那一行本来必须不存在——
 * 已经存在就说明上一趟残留或种重了，那这一条会恒过。
 */
async function seedLocalMap(page: Page, data: unknown, updatedAt: number): Promise<void> {
  await page.evaluate(
    ({ db, novelId, data, updatedAt }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction(["novels", "maps"], "readwrite");
          tx.onerror = () => reject(new Error(`种地图失败：${String(tx.error)}`));
          const book = tx.objectStore("novels").get(novelId);
          book.onsuccess = () => {
            if (!book.result) { reject(new Error(`库里没有那本（novelId＝${novelId}）：指纹没落住，这一台挂不上任何一叠`)); return; }
            const store = tx.objectStore("maps");
            const had = store.get(novelId);
            had.onsuccess = () => {
              if (had.result) { reject(new Error("本机已经有那一叠地图，这台不干净")); return; }
              store.put({ id: novelId, novelId, data, createdAt: updatedAt - 1000, updatedAt });
            };
          };
          tx.oncomplete = () => resolve();
        };
      }),
    { db: `ai-novel-reader-${USER}`, novelId: STACK_HASH, data, updatedAt },
  );
}

/** 读回本机那一行地图的三个观测量：画的那份、留着的那份、那份是怎么没的 */
async function readLocalMap(page: Page): Promise<LocalMapState> {
  return page.evaluate(
    ({ db, novelId }) =>
      new Promise<LocalMapState>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const tx = open.result.transaction("maps", "readonly");
          const got = tx.objectStore("maps").get(novelId);
          got.onerror = () => reject(new Error(`读不到地图那一行 ${novelId}`));
          got.onsuccess = () => {
            const rec = got.result as Record<string, unknown> | undefined;
            if (!rec) { reject(new Error("本机库里没有那一行地图：下云那一下压根没落")); return; }
            const names = (d: unknown): string => {
              const places = (d as { places?: { name?: string }[] } | undefined)?.places ?? [];
              return places.map((p) => String(p?.name ?? "")).join(",");
            };
            const back = rec.superseded as { data?: unknown; from?: unknown } | undefined;
            resolve({
              dataNames: names(rec.data),
              supersededNames: back ? names(back.data) : "",
              supersededFrom: String(back?.from ?? ""),
              deletedIsNumber: typeof rec.deleted === "number",
            });
          };
        };
      }),
    { db: `ai-novel-reader-${USER}`, novelId: STACK_HASH },
  );
}

/**
 * 展开「全书分析 → 小说地图」，返回注入的那张 SVG 上画出来的**地名**（`<text>` 正文串起来）。
 *
 * 三个不显然的地方：
 * 1. 只认 `<text>` 里的正文，不认 `g[data-id]`。那张图是先过 `sanitizeSvg` 再用
 *    `dangerouslySetInnerHTML` 注进去的（`NovelMapSection.tsx:386`），而「属性活得过消毒器」这件事
 *    浏览器层从没判过——G4 特意绕开图上热区走大图里的下拉，给的理由就是"产品自己都不信那个热区"
 *    （`e2e/specs/g-narrow.spec.ts:149`）。地名是 `escapeXml` 拼进元素正文的，
 *    `sanitize-svg-whitelist.test.ts:193` 实测「西夏」活得下来，所以这一层有凭据。
 * 2. 那颗标题是**开关**不是"展开"（`BookTab.tsx:208`：`setBookSub(bookSub === "map" ? null : "map")`），
 *    而展开区是条件渲染的。这条 helper 在一趟用例里会被调两次（换进来一次、换回来一次），
 *    闭着眼睛点第二下就把它关上了 ⇒ 先看图上有没有东西，没有才点。
 * 3. 顶级地点在图上不画圆点（`renderMap.ts:258` 只画 `level > topLevel`），所以这里只会看到二级那一枚
 *    ——两份样本的二级地名各带一个只有自己能认出来的后缀，够分「画的是哪一份」。
 */
async function mapPlacesOnScreen(page: Page): Promise<string> {
  await panel.tab(page, "全书分析").click();
  const header = panel.button(page, /^小说地图/);
  await expect(header).toBeVisible({ timeout: 20_000 });
  // 面板里 lucide 图标也是 svg，注入的那张是唯一不带 class 的（同 C4 的筛法）
  const svg = panel.root(page).locator("div.h-48.overflow-hidden svg[viewBox]:not([class])");
  if ((await svg.count()) === 0) await header.click();
  await expect(svg).toHaveCount(1, { timeout: 20_000 });
  return svg.first().evaluate((el) => [...el.querySelectorAll("text")]
    .map((t) => t.textContent?.trim() ?? "")
    .join("|"));
}

test.describe("三期：地图那一叠整叠换掉与一键换回在真页面上（甲）", () => {
  test("BC27：云上那叠更新 ⇒ 画的是云上那份、那句『被换掉了』看得见、按『换回那一份』真换回来并真推上云", async ({ page }) => {
    test.setTimeout(150_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: STACK_HASH, title: STACK_TITLE, file_name: STACK_FILE, body: STACK_BODY })],
    });
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB,
      kind: "maps",
      key: STACK_HASH,
      updated_at: new Date(STACK_CLOUD_MOM).toISOString(),
      json: { v: 1, data: CLOUD_MAP, updatedAt: STACK_CLOUD_MOM },
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(STACK_FILE, STACK_BODY)]);
    await expect(shelfTitle(page, STACK_TITLE)).toBeVisible();
    await expect(page.getByText(/云端已有《整叠地图这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await seedLocalMap(page, LOCAL_MAP, STACK_LOCAL_MOM);

    await scanBtn(page).click();
    // 回执那句人话（甲要的是"不许静默"的第一半）：整叠换掉那一记要报名字，不许混在"落回 N 叠"里
    await expect(page.getByText(/整叠换掉 1 叠/)).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => readLocalMap(page), { timeout: 20_000, message: "本机那一行：换进来的是云上那份，被换掉那份也得还在" })
      .toMatchObject({
        dataNames: "云上大陆,云上那座城",
        supersededNames: "本机大陆,本机那座城",
        supersededFrom: "cloud",
        deletedIsNumber: false,
      });

    // 屏幕上画的是**云上**那枚地名：库里换了而面板没重读＝这一句红，而那正是坑 93 那一族
    await openShelfBook(page, STACK_TITLE);
    await openSummaryPanel(page);
    await expect(mapPlacesOnScreen(page)).resolves.toContain("云上那座城");

    const notice = panel.root(page).locator("[data-testid=\"cloud-stack-notice\"]");
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText("被另一台那份换掉了");

    await panel.button(page, "换回之前的地图").click();
    // 换回来算这台在这一刻的一个决定：那叠的时刻刷成"现在"再推上去（不刷＝下一轮取回又被对面换掉）
    await expect
      .poll(() => readLocalMap(page), { timeout: 20_000, message: "按下去之后本机那一行要真换回来，刚才在用那份也留着" })
      .toMatchObject({ dataNames: "本机大陆,本机那座城", supersededNames: "云上大陆,云上那座城", supersededFrom: "back" });
    await expect(mapPlacesOnScreen(page)).resolves.toContain("本机那座城");
    await expect(notice).toContainText("换回来过");

    // 云上那一格真被这一发换回来了（只看库里那份不算数：对面那台读的是那一格）
    await expect
      .poll(() => {
        const row = kindRows(cloud, "maps")[0];
        const places = (row?.json as { data?: { places?: { id?: string }[] } } | undefined)?.data?.places ?? [];
        return `${String(row?.key ?? "")}|${places.map((p) => String(p?.id ?? "")).join(",")}`;
      }, { timeout: 20_000, message: "换回那一发要真打出去：云上那一格装的得是本机这一份" })
      .toBe(`${STACK_HASH}|p1,p-local`);
  });

  test("BC28：界面上删掉那一叠 ⇒ 假云那一行翻成软删（㉝③ 在地图这一类上，key＝指纹、内容不抹）", async ({ page }) => {
    test.setTimeout(150_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: STACK_HASH, title: STACK_TITLE, file_name: STACK_FILE, body: STACK_BODY })],
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(STACK_FILE, STACK_BODY)]);
    await expect(page.getByText(/云端已有《整叠地图这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });
    await seedLocalMap(page, LOCAL_MAP, STACK_LOCAL_MOM);

    await openShelfBook(page, STACK_TITLE);
    await openSummaryPanel(page);
    await panel.button(page, /数据管理/).click();
    // 「小说地图」那一行右边那枚只有图标的删除按钮（同 `DataMgr-rows` jsdom 那一档：按行取兄弟按钮）
    page.on("dialog", (d) => void d.accept());
    await panel.root(page)
      .locator("div.max-h-32")
      .getByText("小说地图", { exact: true })
      .locator("xpath=following-sibling::button[1]")
      .click();

    // 回书架＝面板卸载：那一发不该等满 8 秒防抖（同 BC25 那半句理由）
    await backToShelf(page);
    await expect
      .poll(() => kindRows(cloud, "maps").length, { timeout: 20_000, message: "重列假云那张表才算落住（返回值说了不算）" })
      .toBe(1);
    const row = kindRows(cloud, "maps")[0];
    expect(row.key, "key 必须是内容指纹：本机 novelId 换台设备就变").toBe(STACK_HASH);
    expect(row.deleted, "整叠删要写成**云上那一行的软删**——那一格不消失，只翻那一枚").toBe(true);
    const json = row.json as { v?: number; data?: unknown; deleted?: number };
    expect(typeof json.deleted, "叠内那一枚第二把戳也要带上（对面按它落软删）").toBe("number");
    expect(json.data, "删的是那一行，不是把整格抹成没有内容").toBeTruthy();

    await expect
      .poll(() => readLocalMap(page), { timeout: 20_000, message: "本机那一行还是软删那一枚，不许被物理抹" })
      .toMatchObject({ deletedIsNumber: true, dataNames: "本机大陆,本机那座城" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 三期补：**图谱那一叠**——同一只手换一个类（2026-10-16 补齐）。
//
// 为什么单列：地图那一路（BC27／BC28 ＋ §57.6 的真云端到端）都量过，而图谱是
// `pullCloudStacks(id, "graphs")` **同一个函数换个 kind**，浏览器层一直只有 jsdom 的臂
// （`cloud-stack.test.ts`）⇒ 这两格在真页面上从来没人走过：
//   1. 取回来的那一叠**真画在屏幕上**——面板画的是 `SummaryPanel` state 里那份（读的是 `loadGraph`），
//      写腿落对了、面板没重读，症状是"数据在库里而读者看见的还是旧图"（坑 93／161 那一族）；
//   2. 换掉那份留着、那颗「换回之前的人物图谱」按得动，且按下去之后**真把本机那份推回云上**
//      （`CloudStackNotice` 的 `onRestored` → `SummaryPanel.reloadGraph`）。
//
// 判"屏幕上画的是哪一份"只读**那一行计数**（`CharacterGraphSection:88` 那句「N 个角色 · M 条关系」）：
// 图谱是 d3 力导向画出来的（帧不定、标签还可能是 id），而计数是数据本身的直接读数——
// 两份样本故意给不同的数（本机 3／2，云上 5／4）。
// ─────────────────────────────────────────────────────────────────────────────

const GRAPH_BODY = miniNovel("GRAPH_BODY");
const GRAPH_HASH = createHash("sha256").update(Buffer.from(GRAPH_BODY, "utf8")).digest("hex");
const GRAPH_TITLE = "整叠图谱这本";
const GRAPH_FILE = "整叠图谱这本.txt";
/** 本机那叠是五分钟前画的、云上那叠是刚刚 ⇒ 整叠换的赢家是云上那份（写反方向就红在这里） */
const GRAPH_LOCAL_MOM = Date.now() - 5 * 60_000;
const GRAPH_CLOUD_MOM = Date.now() + 60_000;
/** 两份各带一批只有自己能认出来的 id：判"画的是哪一份"只看计数与 id 集，不看回执话术 */
const LOCAL_GRAPH = {
  nodes: [
    { id: "lg1", group: "本机", description: "本机那位" },
    { id: "lg2", group: "本机", description: "本机那位之二" },
    { id: "lg3", group: "本机", description: "本机那位之三" },
  ],
  edges: [
    { source: "lg1", target: "lg2", label: "本机连着" },
    { source: "lg2", target: "lg3", label: "本机也连着" },
  ],
};
const CLOUD_GRAPH = {
  nodes: [
    { id: "cg1", group: "云上", description: "云上那位" },
    { id: "cg2", group: "云上", description: "云上那位之二" },
    { id: "cg3", group: "云上", description: "云上那位之三" },
    { id: "cg4", group: "云上", description: "云上那位之四" },
    { id: "cg5", group: "云上", description: "云上那位之五" },
  ],
  edges: [
    { source: "cg1", target: "cg2", label: "云上连着" },
    { source: "cg2", target: "cg3", label: "云上连着二" },
    { source: "cg3", target: "cg4", label: "云上连着三" },
    { source: "cg4", target: "cg5", label: "云上连着四" },
  ],
};

/** 那一叠在本机那一行上的样子：画的那份的 id 集＋留着的那份＋它是怎么没的 */
interface LocalGraphState {
  nodeIds: string;
  supersededNodeIds: string;
  supersededFrom: string;
  deletedIsNumber: boolean;
}

/**
 * 往本机库里种那一叠图谱（裸 IndexedDB——界面上没有旋钮能把一叠摆成"云上已经有一份更新的"）。
 * 与 `seedLocalMap` 同一套不许空转的规矩：书那一行必须在、这一行必须本来不存在。
 */
async function seedLocalGraph(page: Page, data: unknown, updatedAt: number): Promise<void> {
  await page.evaluate(
    ({ db, novelId, data, updatedAt }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction(["novels", "graphs"], "readwrite");
          tx.onerror = () => reject(new Error(`种图谱失败：${String(tx.error)}`));
          const book = tx.objectStore("novels").get(novelId);
          book.onsuccess = () => {
            if (!book.result) { reject(new Error(`库里没有那本（novelId＝${novelId}）：指纹没落住，这一台挂不上任何一叠`)); return; }
            const store = tx.objectStore("graphs");
            const had = store.get(novelId);
            had.onsuccess = () => {
              if (had.result) { reject(new Error("本机已经有那一叠图谱，这台不干净")); return; }
              store.put({ id: novelId, novelId, data, createdAt: updatedAt - 1000, updatedAt });
            };
          };
          tx.oncomplete = () => resolve();
        };
      }),
    { db: `ai-novel-reader-${USER}`, novelId: GRAPH_HASH, data, updatedAt },
  );
}

async function readLocalGraph(page: Page): Promise<LocalGraphState> {
  return page.evaluate(
    ({ db, novelId }) =>
      new Promise<LocalGraphState>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const tx = open.result.transaction("graphs", "readonly");
          const got = tx.objectStore("graphs").get(novelId);
          got.onerror = () => reject(new Error(`读不到图谱那一行 ${novelId}`));
          got.onsuccess = () => {
            const rec = got.result as Record<string, unknown> | undefined;
            if (!rec) { reject(new Error("本机库里没有那一行图谱：下云那一下压根没落")); return; }
            const ids = (d: unknown): string =>
              ((d as { nodes?: { id?: string }[] } | undefined)?.nodes ?? []).map((n) => String(n?.id ?? "")).join(",");
            const back = rec.superseded as { data?: unknown; from?: unknown } | undefined;
            resolve({
              nodeIds: ids(rec.data),
              supersededNodeIds: back ? ids(back.data) : "",
              supersededFrom: String(back?.from ?? ""),
              deletedIsNumber: typeof rec.deleted === "number",
            });
          };
        };
      }),
    { db: `ai-novel-reader-${USER}`, novelId: GRAPH_HASH },
  );
}

/**
 * 打开「全书分析」那一屏，读「人物关系分析图」那一行右边那句计数。
 * **不展开那张图**：计数在标题行上（`CharacterGraphSection:88`），而图本身是 d3 力导向的（帧不定）。
 */
async function graphCountsOnScreen(page: Page): Promise<string> {
  await panel.tab(page, "全书分析").click();
  await expect(panel.button(page, /^人物关系分析图/)).toBeVisible({ timeout: 20_000 });
  const line = panel.root(page).getByText(/个角色 · \d+ 条关系/).first();
  await expect(line).toBeVisible({ timeout: 20_000 });
  return ((await line.textContent()) ?? "").replace(/\s+/g, " ").trim();
}

test.describe("三期补：图谱那一叠整叠换掉与一键换回在真页面上", () => {
  test("BC38：云上那叠更新 ⇒ 面板那行计数换成云上那份、那句『被换掉了』看得见、按『换回之前的人物图谱』真换回来并真推上云", async ({ page }) => {
    test.setTimeout(150_000);
    const cloud = await stubCloud(page, {
      books: [fakeBook({ content_hash: GRAPH_HASH, title: GRAPH_TITLE, file_name: GRAPH_FILE, body: GRAPH_BODY })],
    });
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB,
      kind: "graphs",
      key: GRAPH_HASH,
      updated_at: new Date(GRAPH_CLOUD_MOM).toISOString(),
      json: { v: 1, data: CLOUD_GRAPH, updatedAt: GRAPH_CLOUD_MOM },
    });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await importFiles(page, [txtFile(GRAPH_FILE, GRAPH_BODY)]);
    await expect(shelfTitle(page, GRAPH_TITLE)).toBeVisible();
    await expect(page.getByText(/云端已有《整叠图谱这本》这一本，没重传/)).toBeVisible({ timeout: 30_000 });

    await seedLocalGraph(page, LOCAL_GRAPH, GRAPH_LOCAL_MOM);

    await scanBtn(page).click();
    // 回执那一半（甲要的是"不许静默"）：整叠换掉那一记要报出来，不许混在"落回 N 叠"里
    await expect(page.getByText(/整叠换掉 1 叠/)).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => readLocalGraph(page), { timeout: 20_000, message: "本机那一行：换进来的是云上那份，被换掉那份也得还在" })
      .toMatchObject({
        nodeIds: "cg1,cg2,cg3,cg4,cg5",
        supersededNodeIds: "lg1,lg2,lg3",
        supersededFrom: "cloud",
        deletedIsNumber: false,
      });

    // 屏幕上那行计数必须是**云上**那份：库里换了而面板没重读＝这一句红（坑 93 那一族）
    await openShelfBook(page, GRAPH_TITLE);
    await openSummaryPanel(page);
    await expect
      .poll(() => graphCountsOnScreen(page), { timeout: 20_000, message: "面板得真重读库：计数要是云上那份的数" })
      .toContain("5 个角色 · 4 条关系");

    const notice = panel.root(page).locator("[data-testid=\"cloud-stack-notice\"]");
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText("被另一台那份换掉了");

    await panel.button(page, "换回之前的人物图谱").click();
    // 换回来算这台在那一刻的一个决定：那叠的时刻刷成"现在"再推上去（不刷＝下一轮取回又被对面换掉）
    await expect
      .poll(() => readLocalGraph(page), { timeout: 20_000, message: "按下去之后本机那一行要真换回来，刚才在用那份也留着" })
      .toMatchObject({ nodeIds: "lg1,lg2,lg3", supersededNodeIds: "cg1,cg2,cg3,cg4,cg5", supersededFrom: "back" });
    await expect
      .poll(() => graphCountsOnScreen(page), { timeout: 20_000, message: "换回来了，面板也得跟着重读" })
      .toContain("3 个角色 · 2 条关系");
    await expect(notice).toContainText("换回来过");

    // 云上那一格真被这一发换回来了（只看库里那份不算数：对面那台读的是那一格）
    await expect
      .poll(() => {
        const row = kindRows(cloud, "graphs")[0];
        const nodes = (row?.json as { data?: { nodes?: { id?: string }[] } } | undefined)?.data?.nodes ?? [];
        return `${String(row?.key ?? "")}|${nodes.map((n) => String(n?.id ?? "")).join(",")}`;
      }, { timeout: 20_000, message: "换回那一发要真打出去：云上那一格装的得是本机这一份" })
      .toBe(`${GRAPH_HASH}|lg1,lg2,lg3`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ㊁ 批次 10：新设备自动搬整架（制作人 2026-10-12 午「第二格」）。
//
// jsdom 那一档（`shelf-auto-move-cloud-legs.test.ts` 判据 T3／T3B）判的是"钩子在那趟同步里
// 会拉那五格、而且排在正文落库之后"。这一条判的是**读者看得见的那一格**：卡片自己改口
// 「已读至第 3 章」，全程没点过『读取云端书库』——那是这一批的产品承诺，只有真页面能证。
//
// 顺序是这一条的本体，不是实现细节：三条下云腿都拿"本机书架有没有这本"起手，本机还没这本时
// 只数一枚 `orphan` 一个字不写 ⇒ 先拉格后搬书 ＝ 云上那一格永远并不进来，症状正好是
// "书搬来了却像从没读过"。所以那一格**排在第二趟之前摆好**（第一趟云上还没有它，也不该有）。
// ─────────────────────────────────────────────────────────────────────────────

const MOVE_TITLE = "自动搬那本";
/** 后端那一行的章节（派生 id 形状 `<书指纹>-chN`，与 `server/routes/novels.js` 下发那一份同形） */
const MOVE_CHAPTERS = [0, 1, 2].map((i) => ({
  id: `${P_HASH}-ch${i + 1}`, novelId: P_HASH, index: i,
  title: `第${["一", "二", "三"][i]}章`, content: `${MOVE_TITLE}的第${i + 1}章正文。`,
  startOffset: 0, endOffset: 12,
}));

/**
 * 与 `openOnline` 同一套在线台架，只差一件事：**服务器什么时候把那本报告成 joined 由测试握着**。
 * 这一档要的是"这台第一次听说卡上有这本"的那一趟同步，而不是页面一打开就搬完（那时云端还没登录）。
 */
async function openOnlineWithCard(page: Page, card: () => unknown[]): Promise<Backend> {
  const backend = await stubBackend(page, {
    ...idleTtsStatus,
    "GET /api/novels": () => ({ body: card() }),
    "GET /api/novels/**": { body: MOVE_CHAPTERS },
    "GET /api/rag/statuses/all": { body: {} },
    "POST /api/novels": { body: { novelId: P_HASH } },
    "POST /api/novels/**": { body: { ok: true } },
    "POST /api/sync/**": { body: { ok: true } },
    "GET /api/sync/**": { body: { ok: true, data: null } },
  });
  await page.addInitScript((u) => {
    localStorage.setItem("sync-username", u);
    localStorage.setItem("sync-token", "e2e-token");
  }, USER);
  await openApp(page);
  await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 20_000 });
  return backend;
}

/**
 * 与 `openOnlineWithCard` 同一套在线台架，唯一差别是**不预置身份**：书架之前要真点一次登录。
 *
 * 为什么非得起手无身份：`openOnline` 那两只用 `addInitScript` 把 `sync-username` 直接写进
 * localStorage，于是开机那一趟在页面加载时就跑完了（那时云端必然还没配），测试里再去点登录
 * 就永远只能当"第二趟"。甲那两个只在**真登录链**上才有的把手——①同一页会话里
 * `handleLogin` 那一圈＋`startSync` 延迟那一圈，两圈只许出一组；②换一个后端身份不许沿用
 * 上一位的云端配置与会话（`src/cloud/auth.ts:35` 的 `cloudScopedKey`）——只能从这里走得到。
 *
 * 桩照 D 组那一份真登录的形状来（`specs/d-settings.spec.ts` 的 `beforeEach`）：不桩
 * `POST /api/sync/register` 就卡在登录门上。`GET /api/sync/**` 回的对象里没有 `online`
 * ⇒ 不弹「踢掉其他设备」；书单给空数组 ⇒ `localNovelCount && serverNovelCount` 那格里
 * 服务器一侧是 0 ⇒ 也不弹「合并／覆盖／改名」那个 `window.prompt`。
 */
async function openOnlineBare(page: Page): Promise<Backend> {
  const backend = await stubBackend(page, {
    ...idleTtsStatus,
    "GET /api/novels": { body: [] },
    "GET /api/novels/**": { body: [] },
    "GET /api/rag/statuses/all": { body: {} },
    "POST /api/novels": { body: { novelId: P_HASH } },
    "POST /api/novels/**": { body: { ok: true } },
    "POST /api/sync/register": {
      body: { isNew: false, clientId: "e2e-client", token: "e2e-token", activeCount: 1, data: null },
    },
    "GET /api/sync/**": { body: { ok: true, data: null } },
    "POST /api/sync/**": { body: { ok: true } },
  });
  await openApp(page);
  await expect(sel.loginGate(page)).toBeVisible({ timeout: 20_000 });
  return backend;
}

test.describe("㊁ 批次 10：卡上那一本没点任何东西就带着那五格落到这台", () => {
  /**
   * BC34 判的是**数据自己来了**：全程没点过『读取云端书库』，那本的正文与云上那一格进度都落进了这台。
   *
   * 两处台架取舍要说清，别让它们看起来像产品在放水：
   * ①**上屏要再刷一次**——书架那一片是 IndexedDB 的快照（`BookSelect.tsx:99` 的 `savedNovels` 只在挂载
   *    与换身份时重读），同步途中落进来的东西不会自己重拍。真新设备第一次登录后端没有这一格，
   *    因为那一趟跑在书架挂载**之前**；这一档为了"云端先登录"（登录门是 `fixed inset-0`，登录前点不到设置）
   *    只能让搬书那一趟落在书架已挂载之后。记成已知限制（文档 §19），不改产品：在本机开着的时候
   *    插一次局部重绘＝动跨标签页那套广播语义（`broadcast.send` 天生只通知**别的**标签页）。
   * ②**那五发在冷 boot 上会超时**（假云也躲不过 Vite 编译窗：`listCloudData` 带着 `AbortSignal.timeout`，
   *    量到过一次 `status:"failed", reason:"offline"`）。产品本来就有的出路是"下一次开机再试"，
   *    台架跟着走同一条路（最多三趟），不在测试里替它按那颗按钮。
   */
  test("BC34：第二次同步 ⇒ 正文自动落库＋云上那格进度自动并入，全程零点击（读腿跟着搬书那一圈跑）", async ({ page }) => {
    test.setTimeout(180_000);
    const POS_KEY = `novel-reader-positions:${USER}`;
    const cloud = await stubCloud(page, { books: [] });
    let joined = false;
    await openOnlineWithCard(page, () => (joined
      ? [{ id: P_HASH, title: MOVE_TITLE, author: "", fileName: `${MOVE_TITLE}.txt`, fileFormat: "txt",
        totalChars: P_BODY.length, chapterCount: 3, contentHash: P_HASH, createdAt: 1, updatedAt: 1, joined: true }]
      : []));
    await signInCloudAndBack(page, cloud);
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB, kind: "progress", key: P_HASH, json: { chapterIndex: 2 },
      updated_at: new Date(Date.now() + 60_000).toISOString(),
    });

    // 第一趟：卡上还没有这本 ⇒ 架上不该有它（顺带钉住"自动搬不许去云上取原文"：池子里压根没这本书）
    await expect(shelfTitle(page, MOVE_TITLE)).toHaveCount(0);

    /** 云上那一格有没有真并进本机——读产品自己写下的那一把键，不读界面（界面那一格要等重拍快照） */
    const 进度已并入 = () => page.evaluate(([k, id]: string[]) => {
      const raw = localStorage.getItem(k);
      if (!raw) return false;
      try {
        return (JSON.parse(raw) as Record<string, { chapterIndex?: number }>)[id]?.chapterIndex === 2;
      } catch {
        return false;
      }
    }, [POS_KEY, P_HASH] as string[]);

    joined = true;
    let 搬到 = false;
    for (let 趟 = 0; 趟 < 3 && !搬到; 趟 += 1) {
      await page.reload();
      await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 30_000 });
      搬到 = await 等到(进度已并入, true);
    }
    expect(搬到, "三趟开机同步都没把那格并进来＝那一发压根没挂在同步那一趟上").toBe(true);

    // 再刷一次＝书架重拍快照：那本与那一格都在本机库里，所以上屏不需要任何一次『读取云端书库』
    await page.reload();
    await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 30_000 });
    await expect(shelfTitle(page, MOVE_TITLE)).toBeVisible({ timeout: 30_000 });
    await expect(shelfMainText(page)).toContainText("已读至第 3 章", { timeout: 20_000 });

    const progressLists = dataHits(cloud).filter((h) => h.method === "GET" && h.url.includes("kind=eq.progress"));
    expect(progressLists.length, "那一趟要真去列过 progress 那一类，否则上面那句是界面自己在猜").toBeGreaterThan(0);
    expect(cloud.objectHits(), "自动搬只走后端那条腿：池子里的原文一页都不许从云上取").toHaveLength(0);
    expect(dataHits(cloud).filter((h) => h.method !== "GET"), "读那一趟不该往云上写任何东西").toHaveLength(0);
  });

  /**
   * BC35＝**甲**（制作人 2026-10-12「选方案甲自动同步」）在真页面上的那一格。
   *
   * BC34 判的是"真搬下来过正文 ⇒ 跟着拉"——那一形里 `movedDown` 自己就是理由，旧口径也过得去。
   * 甲把触发条件放宽成"开机／登录那一趟也拉一次"，补的正是 BC34 覆盖不到的那条：**架上全有、这一趟一本都没搬**
   * （＝"先登录后端、之后才开云端"的那台设备；登录门是 `fixed inset-0`，云端设置在后端登录之前点不到）。
   * 所以第二趟刻意做成"什么都没搬"的一趟：那一趟里唯一能让本机位置换掉的把手，就是甲那五发。
   *
   * 它同时是甲那条**固有代价**的现场（他认过）：**云上较新的那一份会悄悄换掉这台没点过的东西**——
   * 这台从头到尾没读过那本、没按过任何键，屏幕上那句"已读至第 3 章"是云上那格自己盖上来的。
   * 预算＝每个身份每一页一次（`cloudPullDoneFor` 只在内存里）⇒ 刷一次＝放一趟新的开机那一趟，与产品自己那条出路一致。
   */
  test("BC35：架上全有、那一趟一本都没搬 ⇒ 开机那一趟仍把云上那格换进来（甲：零点击，云上那份自己盖上来）", async ({ page }) => {
    test.setTimeout(180_000);
    const POS_KEY = `novel-reader-positions:${USER}`;
    const cloud = await stubCloud(page, { books: [] });
    await openOnlineWithCard(page, () => ([{
      id: P_HASH, title: MOVE_TITLE, author: "", fileName: `${MOVE_TITLE}.txt`, fileFormat: "txt",
      totalChars: P_BODY.length, chapterCount: 3, contentHash: P_HASH, createdAt: 1, updatedAt: 1, joined: true,
    }]));
    await signInCloudAndBack(page, cloud);
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB, kind: "progress", key: P_HASH, json: { chapterIndex: 0 },
      updated_at: new Date(Date.now() + 30_000).toISOString(),
    });

    /** 本机读到第几章——读产品自己写下的那一把键，不读界面（界面那一片是 IDB 快照，要重拍才动） */
    const 本机读到 = () => page.evaluate(([k, id]: string[]) => {
      const raw = localStorage.getItem(k);
      if (!raw) return -1;
      try {
        return (JSON.parse(raw) as Record<string, { chapterIndex?: number }>)[id]?.chapterIndex ?? -1;
      } catch {
        return -1;
      }
    }, [POS_KEY, P_HASH] as string[]);

    // 第一趟：这一趟**真搬下了正文**（架上原本没有）⇒ 那五格跟着搬书那一圈跑，本机落到云上那格说的"第一章"
    let 第一趟 = -1;
    for (let 趟 = 0; 趟 < 3 && 第一趟 !== 0; 趟 += 1) {
      await page.reload();
      await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 30_000 });
      第一趟 = await 等到(本机读到, 0);
    }
    expect(第一趟, "三趟开机同步都没把云上那格并进来＝那一发压根没挂在同步那一趟上").toBe(0);

    // 第二趟：那本**已经在架上**、章节完整 ⇒ `shouldDownloadNovel` 假、`movedDown` 是空的。
    // 这一形里旧口径一发都不出去；只有甲那"开机那一趟也拉一次"才会把刚换上去的那格带进来。
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB, kind: "progress", key: P_HASH, json: { chapterIndex: 2 },
      updated_at: new Date(Date.now() + 300_000).toISOString(),
    });
    let 第二趟 = 0;
    for (let 趟 = 0; 趟 < 3 && 第二趟 !== 2; 趟 += 1) {
      await page.reload();
      await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 30_000 });
      第二趟 = await 等到(本机读到, 2);
    }
    expect(第二趟, "架上全有那一趟没把云上那格换进来＝甲那发（开机就拉）压根没挂上").toBe(2);

    // 屏幕上那句跟着换：这台一个字都没读过这本，"已读至第 3 章"是云上那格自己盖上来的（＝甲那条固有代价的现场）
    await expect(shelfTitle(page, MOVE_TITLE)).toBeVisible({ timeout: 30_000 });
    await expect(shelfMainText(page)).toContainText("已读至第 3 章", { timeout: 20_000 });

    expect(cloud.objectHits(), "还是不许去云上取原文：这一趟只动那五格").toHaveLength(0);
    expect(dataHits(cloud).filter((h) => h.method !== "GET"), "甲那五发全是读腿：一本书都没搬的那一趟不许往云上写一个字").toHaveLength(0);
  });

  /**
   * BC36＝**甲那五发的"组数"与"归谁"**在真登录 UI 上（补测 D＋E，制作人 2026-10-12「按顺序补测」）。
   *
   * BC34／BC35 判的是"某一趟有没有把那格带进来"，用的是**存在性**判据（`> 0`）。甲的两条固有形状
   * 那里判不到，因为它们要的观测量是**次数**与**身份**：
   * ①**一次登录＝两圈开机那一趟**（`handleLogin` 里那一圈＋`startSync` 延迟那一圈），预算写的是
   *    "每个身份每一页一次" ⇒ 云上最多只能出**一组**五发。少了水位就变两组十发，那是甲那条代价
   *    翻倍；多了别的手（比如给定时器那圈也挂上）也一样红。jsdom 那一档（T3C 第二条）判的是同一件事，
   *    但它 mock 的是 `loadCloudConfig`；这里走的是真设置屏 → 真 `sharedDB` → 真按用户名分键的那把钥匙。
   * ②**换一个后端身份 ⇒ 上一位的云端配置与会话一概不跟**（㊀-D 那条跨用户红线在本机的对应面）。
   *    这一条只有真 UI 能证：`cloud-config:<sync-username>` 与 `cloud-auth:<sync-username>` 都在
   *    `sharedDB.settings` 里活着，后端的『退出登录』**不清云端会话**（`clearCloudSession` 不在
   *    `Header.tsx:47` 那条退出链上）⇒ 要是配置键写成全局的，新身份那一趟会拿着上一位的 token 出门，
   *    症状就是"换了个用户名，却读到了别人的云上那五格"。
   *
   * 三处台架取舍：
   * ― 书单给**空数组**：`movedDown` 恒为 0，于是那一组五发唯一的出处就是甲那颗开机标记，
   *    不会被"真搬下了正文"那一条例外混掉计数（BC34 判的是那条例外，这里刻意避开）。
   * ― 每段负向断言前面都先立一只**证人**（后端那一圈列书单的次数）：新身份那两圈若压根没跑，
   *    下面那句"云上零增长"就是假绿（坑 137 那一族：判据要站在能出错的那一侧）。
   * ― ⑤ 刻意用"再登一次"而不是"刷一次"取那一组：开机那一趟落在页面挂载时，五发会撞
   *    `AbortSignal.timeout`（坑 232，BC34／BC35 为此各刷了三趟）；登录后面那一趟是点出来的，
   *    页面已经热了，计数只可能来自产品，不可能来自工具的运气。
   */
  test("BC36：真登录链上一趟只出一组五发；换一个后端身份不许沿用上一位的云端", async ({ page }) => {
    // 这条要 8 次页面加载（四次登录各一次 goto ＋三次退出各一次 reload）＋两次设置屏往返。
    // 本机量到一次 `signIn` 4~7 秒、冷启那一发 13 秒，耗时随并发线性恶化
    // （归因与同族先例见 `specs/d-settings.spec.ts` 的 D3）⇒ 预算按 boot 的**个数**给。
    test.setTimeout(240_000);
    const USER2 = "e2e-cloud-user-2";
    const POS_KEY = `novel-reader-positions:${USER}`;
    const PULL_KINDS = ["progress", "notes", "summaries", "maps", "graphs"] as const;
    const cloud = await stubCloud(page, { books: [] });
    cloud.cloud.putData({
      owner_id: CLOUD_ACCOUNT_SUB, kind: "progress", key: P_HASH, json: { chapterIndex: 2 },
      updated_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const backend = await openOnlineBare(page);

    /** 甲那一趟的五发各列一类；拿最长的那一类当"这是第几组"读 */
    const 每类几发 = () => PULL_KINDS.map((k) => kindGets(cloud, k).length);
    const 出了几组 = () => Math.max(...每类几发());
    /** 后端那一圈每跑一次就列一次书单（`useSyncOrchestration.ts:102`）——甲那五发的证人 */
    const 书单发了几回 = () => backend.count("GET", "/api/novels");
    /**
     * 等这一页会话里那两圈跑完：先让**证人**到（后端那一圈每跑一次列一次书单，一次登录里
     * 登录前查重 1 ＋两圈各 1 ⇒ 至少 3 发），再给四秒余量——云上那一发排在书单回来之后，
     * 证人到了那一发可能还在路上；负向断言（"计数没涨"）必须站在这两者之后。
     */
    const 等两圈跑完 = async (from: number) => {
      await expect
        .poll(() => 书单发了几回() - from, { timeout: 40_000, message: "登录后那两圈开机同步没跑完＝证人倒了，下面的计数不算数" })
        .toBeGreaterThanOrEqual(3);
      await page.waitForTimeout(4_000);
    };

    // ── ① 只登录后端、这台压根没配过云端 ⇒ 五发一发都不该出去（README 那句限定的就是这一形）
    const 书单零 = 书单发了几回();
    await signIn(page, USER);
    await 等两圈跑完(书单零);
    expect(dataHits(cloud), "没配云端却列了 `cloud_data`＝拿空配置出了门").toHaveLength(0);

    // ── ② 在设置里配好云端＋登录那一刻也不该自己拉：甲的水位只挂在开机／登录那一趟上
    await signInCloudAndBack(page, cloud);
    expect(出了几组(), "配好云端那一手不该顺手拉那五格（那是『读取云端书库』与开机那一趟的手）").toBe(0);

    // ── ③ 退出后**再登同一个身份**：这一页会话里那两圈只许出一组
    const 书单甲 = 书单发了几回();
    await signOut(page);
    await signIn(page, USER);
    await expect
      .poll(() => 出了几组(), { timeout: 40_000, message: "登录那一趟没把甲那五发带出去＝标记压根没挂在登录链上" })
      .toBe(1);
    await expect
      .poll(() => 每类几发().every((n) => n === 1), { timeout: 20_000, message: "五格该各出一发：缺一格＝那一发压根不在射程里" })
      .toBe(true);
    await 等两圈跑完(书单甲);
    expect(
      出了几组(),
      "两圈跑完只剩一组＝水位活着；出到两组就是十发，甲那条代价在这台翻倍",
    ).toBe(1);
    expect(
      await page.evaluate((k) => localStorage.getItem(k), POS_KEY),
      "本机书架没有这本 ⇒ 云上那一格只能算孤儿，一个字都不许写进本机进度",
    ).toBeNull();

    // ── ④ 换一个后端身份：它那两圈照跑，但云上零增长（不许拿上一位的配置与会话出门）
    const 组数乙 = 出了几组();
    const 书单乙 = 书单发了几回();
    await signOut(page);
    await signIn(page, USER2);
    await 等两圈跑完(书单乙);
    expect(出了几组(), "新身份沿用了上一位的云端配置／会话＝跨用户串号（㊀-D）").toBe(组数乙);

    // ── ⑤ 给新身份自己配上云端，再登一次 ⇒ 它自己那一趟出它自己那一组（④不是"这台坏了"，是"还没配"）
    await signInCloudAndBack(page, cloud);
    const 书单丙 = 书单发了几回();
    await signOut(page);
    await signIn(page, USER2);
    await expect
      .poll(() => 出了几组(), { timeout: 40_000, message: "新身份配好云端后那一趟仍不出门＝水位或那把按用户名分的键认死了上一位" })
      .toBe(组数乙 + 1);
    await 等两圈跑完(书单丙);
    expect(出了几组(), "同一页会话里新身份也只许一组").toBe(组数乙 + 1);

    expect(cloud.objectHits(), "全程只动那五格：池子里的原文一页都不许从云上取").toHaveLength(0);
    expect(
      dataHits(cloud).filter((h) => h.method !== "GET"),
      "甲那五发全是读腿：四次登录／开机那一趟里一个字都不该写上云",
    ).toHaveLength(0);
  });
});
