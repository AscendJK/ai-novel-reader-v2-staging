import { test, expect, type Page } from "@playwright/test";
import { openApp, sel } from "../pages/app";

/**
 * D2/D3：删本机用户失败／被挡时，登录页**要说话**。
 *
 * 以前这条路径是无声的：`handleDelete` 不 await、先清选中项；`deleteUserData` 一抛就是
 * 没人接的 Promise。用户看到的是"点了删除、确认了、界面闪了一下、用户还在列表里"。
 *
 * 两条臂分别钉两种卡法（都在真 Chrome 里、走真 IndexedDB）：
 *  - D2 **被挡**：页面里按住一条同名库的连接（＝另一个标签页还开着它），`deleteDatabase`
 *    会悬着。判据分两段：①1.5 秒后屏上出现"正在删除「…」"；②把手放开，删除继续、用户从下拉里
 *    消失、库真的没了——证明那句"关掉那个标签页后删除会继续"不是安慰话。
 *  - D3 **失败**：把 `deleteDatabase` 换成"立刻报错"的假请求（只在 `ai-novel-reader-` 前缀上），
 *    判据：屏上出现"没删掉「…」"、选中项还在（能再点一次）；把真实现换回来再点一次 → 删掉。
 */

const BLOCKED_USER = "e2e-blocked-user";
const FAILED_USER = "e2e-failed-user";
const KEYFAIL_USER = "e2e-keyfail-user";

async function seedLocalUser(page: Page, username: string): Promise<void> {
  await page.addInitScript((u) => {
    localStorage.setItem("novel-reader-local-users", JSON.stringify([u]));
  }, username);
  await openApp(page);
  await expect(sel.loginGate(page)).toBeVisible();
  await expect(page.locator("#user-select option", { hasText: username })).toHaveCount(1);
}

test("D2 删除被另一个连接挡着：先说出在等谁，放手之后才删掉", async ({ page }) => {
  await seedLocalUser(page, BLOCKED_USER);
  const dbName = `ai-novel-reader-${BLOCKED_USER}`;

  // 造同名库并按住一条连接：真浏览器里这与"另一个标签页还开着它"是同一件事
  await page.evaluate(async (name) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore("novels", { keyPath: "id" }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    (window as unknown as { __held: IDBDatabase }).__held = db;
  }, dbName);

  page.on("dialog", (d) => void d.accept());
  await page.selectOption("#user-select", BLOCKED_USER);
  await page.getByTitle("删除用户").click();

  // 1.5 秒的缓冲：正常的跨标签页释放只有几百毫秒，不许闪一下
  await expect(page.getByText(`正在删除「${BLOCKED_USER}」`),
    "blocked 时界面一声不吭＝用户以为删完了或者以为按钮坏了").toBeVisible({ timeout: 10_000 });

  // 制作人 10-23 拍的"甲"：不改删除顺序（"书没了、钥匙还在"那一形不许回来），改成把实情说满。
  // 这三句都要在真浏览器里看得见——用户得知道这一发撤不回来、只有两条出路、放弃的代价是重填钥匙。
  const blockedLine = page.locator("p[role='status']").filter({ hasText: "正在删除" });
  await expect(blockedLine).toContainText("撤不回来");
  await expect(blockedLine).toContainText("刷新这一页算放弃");
  await expect(blockedLine).toContainText("云端令牌与 API Key 要重填");

  await page.evaluate(() => {
    (window as unknown as { __held?: IDBDatabase }).__held?.close();
  });

  await expect(page.locator("#user-select option", { hasText: BLOCKED_USER }),
    "放手之后删除要真的继续，用户得从下拉里消失").toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText(`正在删除「${BLOCKED_USER}」`),
    "删完还挂着「正在删除」＝骗用户").toHaveCount(0);
  const deleted = await page.evaluate(async (name) => {
    const all = await indexedDB.databases();
    return !all.some((d) => d.name === name);
  }, dbName);
  expect(deleted, "界面上删掉了、库里还在，下次开机它又回来").toBe(true);
});

test("D3 删库失败：屏上说出没删掉，选中项留着能再点一次", async ({ page }) => {
  await page.addInitScript((u) => {
    localStorage.setItem("novel-reader-local-users", JSON.stringify([u]));
    const real = IDBFactory.prototype.deleteDatabase;
    (window as unknown as { __realDeleteDatabase: typeof real }).__realDeleteDatabase = real;
    IDBFactory.prototype.deleteDatabase = function (this: IDBFactory, name: string) {
      if (!String(name).startsWith("ai-novel-reader-")) return real.call(this, name);
      const fake = {
        onsuccess: null as null | (() => void),
        onerror: null as null | ((ev: unknown) => void),
        onblocked: null,
        error: new DOMException("模拟一次删库失败", "UnknownError"),
      };
      setTimeout(() => {
        fake.onerror?.({ target: fake, stopPropagation() {}, preventDefault() {} });
      }, 0);
      return fake as unknown as IDBOpenDBRequest;
    } as typeof IDBFactory.prototype.deleteDatabase;
  }, FAILED_USER);

  await seedLocalUser(page, FAILED_USER);

  page.on("dialog", (d) => void d.accept());
  await page.selectOption("#user-select", FAILED_USER);
  await page.getByTitle("删除用户").click();

  await expect(page.getByText(`没删掉「${FAILED_USER}」`),
    "删库那一发报错之后界面一言不发＝用户以为删掉了").toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#user-select")).toHaveValue(FAILED_USER);
  await expect(page.locator("#user-select option", { hasText: FAILED_USER })).toHaveCount(1);

  // "请再试一次"必须真的能试：把真实现换回来，再点一次就删掉
  await page.evaluate(() => {
    IDBFactory.prototype.deleteDatabase = (window as unknown as { __realDeleteDatabase: IDBFactory["deleteDatabase"] }).__realDeleteDatabase;
  });
  await page.getByTitle("删除用户").click();
  await expect(page.locator("#user-select option", { hasText: FAILED_USER })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText(`没删掉「${FAILED_USER}」`), "重试成功了那句失败还挂着").toHaveCount(0);
});

/**
 * 他 2026-10-22 拍丙：**钥匙优先、失败全不动**。
 *
 * 清云钥匙（`cloud-auth`／`api-providers` 那五枚，在共享库的 `settings` 里）挪到删正文库之前；
 * 钥匙删不掉就整趟停下、一个字节都不动，名字留着能再试。
 * 这条臂把共享库里 `settings` 的 `delete` 打坏 ⇒ 判三件事：屏上说"没删掉"、名字还在下拉里、
 * **正文库也还在**（旧顺序会让正文库先被删、名字被摘，云令牌留给下一个同名登录的人）。
 */
test("D2b 清钥匙失败：整趟停下——名字还在、正文库还在，屏上说没删掉", async ({ page }) => {
  const dbName = `ai-novel-reader-${KEYFAIL_USER}`;
  await page.addInitScript((u) => {
    localStorage.setItem("novel-reader-local-users", JSON.stringify([u]));
    const realDelete = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (this: IDBObjectStore, key: IDBValidKey) {
      if (this.name === "settings") throw new DOMException("钥匙库被锁", "UnknownError");
      return realDelete.call(this, key);
    };
  }, KEYFAIL_USER);

  // 造一个带 `novels` 表的同名库：readUserNovelIds 见到没有 novels 表会把它当孤儿空库删掉，
  // 那样"正文库还在"这条判据就测不到东西。**必须在 goto 之后造**：about:blank 里没有 origin，
  // indexedDB.open 会抛 SecurityError（第一版就红在这里）。
  await openApp(page);
  await expect(sel.loginGate(page)).toBeVisible();
  await page.evaluate(async (name) => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore("novels", { keyPath: "id" }); };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
  }, dbName);

  page.on("dialog", (d) => void d.accept());
  await page.selectOption("#user-select", KEYFAIL_USER);
  await page.getByTitle("删除用户").click();

  await expect(page.getByText(`没删掉「${KEYFAIL_USER}」`),
    "钥匙没清掉还说删完了＝云令牌留给下一个同名登录的人").toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#user-select")).toHaveValue(KEYFAIL_USER);
  const stillThere = await page.evaluate(async (name) => {
    const all = await indexedDB.databases();
    return all.some((d) => d.name === name);
  }, dbName);
  expect(stillThere, "钥匙失败却把正文库删了＝半截状态").toBe(true);
});
