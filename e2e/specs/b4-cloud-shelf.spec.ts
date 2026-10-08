import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { stubBackend, idleTtsStatus, type Backend } from "../fixtures/backend";
import { stubCloud, cloudBaseUrl, CLOUD_ACCOUNT, fakeBook, type CloudStub } from "../fixtures/cloud";
import { openApp, sel } from "../pages/app";
import { openSettings, leaveSettings } from "../pages/settings";
import { chapterSection, miniNovel, importFiles, txtFile } from "../pages/shelf";

/**
 * B4 组：书架上「云端书库」那一段（方案 §19-D 的 2／3／5 条，真浏览器层）。
 *
 * 这一档比 jsdom 那一档（`src/components/layout/__tests__/BookSelect-cloud-shelf.test.tsx`）
 * 多判的只有一件事，而那件事天生只能在浏览器里判：**云字节 → `new File` → `parseFile`
 * 那座桥在真 fetch 下通不通**（jsdom 的 `File` 装不住 fetch 响应的 Blob，实测 `text()`
 * 回字面量 `[object Blob]`，所以逐字节那一格只能压在这里）。
 * 顺带在真页面上钉：默认关 ⇒ 一条 `/cloud` 都不许出去；开了没登录 ⇒ 按钮按住；
 * 同名的一本 ⇒ 不再下第二遍。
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
const CLOUD_BODY = miniNovel().replace(
  "船家说从没人见崖上有人下来过",
  "船家说从没人见崖上有人下来过，😀 这一句是码点测试，故意跨代理对。",
);
const CLOUD_HASH = "cb1";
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

/** 走到「开了云端、填好地址与钥匙」这一步。全部通过界面点，不绕过界面直接写库。 */
async function enableCloudFromUi(page: Page, base: string, key: string): Promise<void> {
  await openSettings(page);
  // `check()` 在这一枚上会红在工具自己手里：`#cloud-enabled` 是受控框，落库是异步的
  // （`CloudSettings.tsx:69 handleToggle` 先 `await saveCloudConfig` 再 `setCfg`），
  // React 在事件收尾时把 DOM 的 checked 回滚成旧值，Playwright 当场判"点了没变"。
  // 实测：满并发的 4 条都红在这一句，单跑那条反而是绿的——所以用 click + 自动等的断言。
  await page.locator("#cloud-enabled").click();
  await expect(page.locator("#cloud-enabled")).toBeChecked();
  await page.locator("#cloud-baseurl").fill(base);
  await page.locator("#cloud-key").fill(key);
  await page.getByRole("button", { name: "保存地址与钥匙" }).click();
}

async function loginThroughUi(page: Page): Promise<void> {
  await page.locator("#cloud-email").fill(CLOUD_ACCOUNT.email);
  await page.locator("#cloud-password").fill(CLOUD_ACCOUNT.password);
  await page.getByRole("button", { name: "登录云端" }).click();
  await expect(page.getByText("已登录这台浏览器的云端账号")).toBeVisible();
}

async function signInCloudAndBack(page: Page, cloud: CloudStub): Promise<void> {
  await enableCloudFromUi(page, cloudBaseUrl(page), cloud.cloud.key);
  await loginThroughUi(page);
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
    await expect(page.getByText("⚠ 没有云端会话（下面的列表会是空的）")).toBeVisible();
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
    // 钥匙不对时云端照样回话（401），所以第一行只能是"有回话"，不许顺嘴说钥匙能用
    await expect(page.getByText(/云端有回话/)).toBeVisible();
    await expect(page.getByText(/地址与钥匙能用/)).toHaveCount(0);
    await expect(page.getByText(/读得到目录/)).toHaveCount(0);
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
    await expect(page.getByText(/浏览器发不出去的字符/).first()).toBeVisible();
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
    expect(cloud.restHits()).toHaveLength(1);
    expect(cloud.restHits()[0].path).toBe("/cloud/rest/v1/cloud_books");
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

  test("BC4：本机已有同名的一本 → 云端那张卡不再给出口，也不再下第二遍", async ({ page }) => {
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
    expect(cloud.objectHits(), "同名的一本不该再下第二遍").toHaveLength(1);
    expect(cloud.restHits()).toHaveLength(2);
  });

  test("BC6：会话进了续期窗口 → 先补一发 refresh 才轮得到列目录，界面不报错", async ({ page }) => {
    // expiresIn=1 秒：登录拿到的会话一出门就落进"提前 60 秒该续"的窗口
    const cloud = await stubCloud(page, { expiresIn: 1, books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    // 1 发登录 + 1 发 refresh_token，然后才轮到列目录那一发
    expect(cloud.authHits()).toHaveLength(2);
    expect(cloud.restHits()).toHaveLength(1);
    await expect(page.locator("[data-cloud-error]")).toHaveCount(0);
  });

  test("BC7：云端那本与本地导入的是同一条入库路（同名文件照样被去重）", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    // 先从真文件入口导一本同名的，再从云端点同一本：两路必须撞在同一个去重口径上
    await importFiles(page, [{ name: `${CLOUD_TITLE}.txt`, mimeType: "text/plain", buffer: Buffer.from(CLOUD_BODY, "utf8") }]);
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await expect(page.getByText("已在书架")).toBeVisible();
    expect(cloud.objectHits()).toHaveLength(0);
    await expect(page.getByText(/书架上已经有同名的一本，这次没再下载/)).toHaveCount(0);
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
    await expect(page.getByText("✅ 云端有回话（地址能打通）")).toBeVisible();
    await expect(page.getByText(/那张表还没建/).first()).toBeVisible();
    await expect(page.getByText("云端没有这个文件")).toHaveCount(0);

    // 书架那一段走的是另一条腿（`scanCloud`），同一格也得说准
    await loginThroughUi(page);
    await leaveSettings(page);
    await scanBtn(page).click();
    await expect(page.locator("[data-cloud-error]")).toContainText("那张表还没建");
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
const pendingLine = (page: Page) => page.locator("[data-cloud-pending]");

test.describe("写腿：上架不等云端（㉔-A）", () => {
  test("BC9：云端挂住 6 秒，卡片不许等它——先上架，回执随后才到", async ({ page }) => {
    const cloud = await stubCloud(page, { uploadDelayMs: 6_000 });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);

    const t0 = Date.now();
    await importFiles(page, [txtFile("山门的雪.txt", miniNovel())]);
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

    await importFiles(page, [txtFile("挂住的这本.txt", miniNovel())]);
    await expect(shelfTitle(page, "挂住的这本")).toBeVisible();
    await expect(page.getByText(/还没上云：云端回了一个没认出来的错/)).toBeVisible({ timeout: 30_000 });

    await expect(page.locator("[data-cloud-pending-list]")).toContainText("还没上云 1 本");
    await expect(pendingLine(page)).toContainText("第 1 次没成");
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
    await expect(page.getByText(/补发好了 1 本/)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("[data-cloud-pending-list]")).toHaveCount(0);
    // 补发只补那一本：一次点一发上传，不许反复刷公网（㉖-A 的原话）
    expect(objectWrites(cloud)).toHaveLength(2);
    await scanBtn(page).click();
    await expect(cloudTitle(page, "挂住的这本")).toBeVisible();
  });
});

test.describe("写腿：同 hash 不重传（㉕-A）与删除两侧（㉗-A）", () => {
  const SAME_BODY = miniNovel();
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

  test("BC12：删本机一根手指都不碰云端，重列云端仍能看见那本", async ({ page }) => {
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

    expect(deletes(cloud), "㉗-A：删本机不许把云上那份一起带走（那是不可逆的）").toHaveLength(0);
    // 换到"能看见全量的那一面"重列，而不是信我这一发的返回值（坑 81／86）
    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toBeVisible();
    expect(deletes(cloud)).toHaveLength(0);
  });

  test("BC13：「从云端删除」是单独一枚动作＋一次确认，且先删对象后删行", async ({ page }) => {
    const cloud = await stubCloud(page, { books: [CLOUD_BOOK] });
    await openOnline(page);
    await signInCloudAndBack(page, cloud);
    await scanBtn(page).click();
    await pullBtn(page).click();
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();

    let asked = "";
    page.once("dialog", async (d) => { asked = d.message(); await d.accept(); });
    await expect(page.locator(`[data-cloud-forget="${CLOUD_HASH}"]`)).toBeVisible();
    await page.locator(`[data-cloud-forget="${CLOUD_HASH}"]`).click();

    expect(asked, "不可逆的动作不许不给一次确认").toContain("不可撤销");
    expect(asked).toContain("本机书架上这本不动");
    await expect(page.getByText(/已经从云端删掉（本机那本没动）/)).toBeVisible({ timeout: 20_000 });

    const order = deletes(cloud).map((h) => (h.path.includes("/storage/v1/") ? "object" : "row"));
    expect(order, "§7：先删行会留下永远扫不到的孤儿文件；顺序必须是对象在前").toEqual(["object", "row"]);
    // 重列：云上那张卡要真的没了（不是我只把 state 清了）
    await scanBtn(page).click();
    await expect(cloudTitle(page, CLOUD_TITLE)).toHaveCount(0);
    await expect(shelfTitle(page, CLOUD_TITLE)).toBeVisible();
  });
});
