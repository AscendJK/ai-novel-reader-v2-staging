/**
 * 第一批：后端管理页（`server/admin.html`）自己的浏览器层判据。
 *
 * 为什么要先有这一批：丁-4 要把「配云账号」「删云端原文」这种**不可逆**动作加到这一页上，
 * 而这一页今天测试覆盖是 0（全仓只有 `pack-gate` 提过它的文件名）。
 * 没有判据的页面上加删除按钮＝把最危险的动作放在最没人看着的地方。
 *
 * 这一批只钉**已经存在**的行为（不加功能、不改产品一行）：
 *   确认框给不给、原文是什么、取消时那一发出去没有、失败时说哪句、有没有往浏览器存储里落东西。
 * 伺服与可注入现场在 `e2e/serve-admin.mjs`（`/admin` 由后端发，vite dev 那一档里不存在，所以单独起一只）。
 *
 * 每条用例一把自己的 token ⇒ 伺服按 token 分现场（上一版共用一份，前一条删掉的书会串到
 * 后一条的"第一行"上，判据红在别人的动作上）。
 */
import { test, expect, type Page } from "@playwright/test";

const ORIGIN = `http://127.0.0.1:${Number(process.env.E2E_ADMIN_PORT ?? 5276)}`;
const NOVEL_URL = `${ORIGIN}/api/admin/novels`;

let tok = "";
const probe = (p: string, method: string = "GET") => fetch(`${ORIGIN}${p}`, { method, headers: { Authorization: `Bearer ${tok}` } }).then((r) => r.json());
const state = () => probe("/__probe/state");

test.beforeEach(async ({ page }, testInfo) => {
  tok = `e2e-${testInfo.testId.replace(/[^a-z0-9]/gi, "")}`;
  await probe("/__probe/reset", "POST");
  await page.goto(`${ORIGIN}/admin?token=${tok}`);
});

/** tab 的 `data-tab` 是英文（overview/users/novels/backups/settings），中文只是可见文字；
 *  所以按可访问名精确匹配——`exact:true` 是必须的：不加会含住行内那颗「删小说」（坑 97）。 */
const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const rows = (page: Page) => page.locator("#content tbody tr");
const toastText = (page: Page) => page.locator("#toast");

test("AD1 五个 tab 都在，默认停在概览，且概览真的把管理端点的数据渲染出来了", async ({ page }) => {
  await expect(tab(page, "概览")).toHaveClass(/active/);
  await expect(page.locator(".stat .l")).toHaveText(["用户数", "小说数", "AI 总结数", "小说地图数", "人物图谱数", "数据库大小"]);
  await expect(page.locator(".stat .v").nth(1)).toHaveText("3");
});

test("AD2 切到「小说」：表头十列逐字，行数＝端点给的书数", async ({ page }) => {
  await tab(page, "小说").click();
  // 「字节指纹」是 `f65ee5c` 那批加在「大小」与「加入」之间的一栏（空值显示「（没指纹）」）——
  // 这一列逐字钉着，就是为了让"运营面偷偷加/挪一栏"在浏览器层喊出来。
  await expect(page.locator("#content thead th")).toHaveText(["标题", "作者", "格式", "章节", "大小", "字节指纹", "加入", "索引构建", "上传", "操作"]);
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).first()).toContainText("《萧十一郎》");
});

test("AD2b 小说元数据里的 HTML 只当字面量：不生成元素、不执行脚本", async ({ page }) => {
  await tab(page, "小说").click();
  await expect(rows(page)).toHaveCount(3);
  // 两格都带 payload（chapterCount 直插、totalChars 经 fmtSize），任何一格漏转义都会在这里长出元素
  await expect(page.locator('#content img[src="x"], #content img[src="y"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __adminXss?: number }).__adminXss)).toBeUndefined();
  // 转义之后原文仍读得出来（不是把整格抹掉）
  await expect(rows(page).nth(2)).toContainText('<img src=x onerror="window.__adminXss=1">');
});

test("AD9 小说那一页有一行只读盘点：共几本、其中几本没有指纹（第五轮块 4）", async ({ page }) => {
  await tab(page, "小说").click();
  // 现场是"一本带指纹、两本不带"（`serve-admin.mjs` 的 seed），所以这一句能分开"数对了"与"恒报 0"
  await expect(page.locator("[data-nohash-tally]")).toContainText("共 3 本，其中 2 本没有指纹");
  // 盘点归盘点，**表还是那十列**（上面 AD2 逐字钉着；这一句判的是"没顺手往表里塞一列汇总"）
  await expect(page.locator("#content thead th")).toHaveCount(10);
});

test("AD3 删小说给一次确认，原文逐字；点【取消】则那一发 DELETE 一个字节都不许出去", async ({ page }) => {  await tab(page, "小说").click();
  await expect(rows(page)).toHaveCount(3);
  let seen = "";
  page.once("dialog", (d) => { seen = d.message(); void d.dismiss(); });
  await rows(page).first().getByRole("button", { name: "删小说" }).click();
  // 乙（2026-10-15 夜）：确认框里补了"删的是服务器这一份、别的设备会把它补传回来"那两句边界，
  // 这条判据跟着更锚——钉的仍是**逐字**（不许只钉前半句：那样后半句被改动就判不出来）。
  await expect.poll(() => seen).toBe(
    "确认彻底删除该小说及其所有相关数据？此操作不可恢复。\n\n边界先说清：删的是【服务器】上这一份（本机书库与云上那一份都不动）。\n还留着这本书的设备，下次对它有新改动时会把它连同章节一起补传回来——要真删干净，得在每台设备上也删掉。");
  await page.waitForTimeout(300);
  expect((await state()).deletes).toEqual([]);
  await expect(rows(page)).toHaveCount(3);
});

test("AD4 确认之后才真发 DELETE，列表少一行并回执「已删除」", async ({ page }) => {
  await tab(page, "小说").click();
  page.once("dialog", (d) => void d.accept());
  await rows(page).first().getByRole("button", { name: "删小说" }).click();
  await expect.poll(async () => (await state()).deletes).toEqual(["novel:nv-01"]);
  await expect(rows(page)).toHaveCount(2);
  await expect(toastText(page)).toHaveText("已删除");
});

test("AD5 「删索引」只给有 ready 索引的那一行；确认框要说清小说本身不动；删完书还在", async ({ page }) => {
  await tab(page, "小说").click();
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).first().getByRole("button", { name: "删索引" })).toBeVisible();
  await expect(rows(page).nth(1).getByRole("button", { name: "删索引" })).toHaveCount(0);
  await expect(rows(page).nth(2).getByRole("button", { name: "删索引" })).toHaveCount(0);
  let seen = "";
  page.once("dialog", (d) => { seen = d.message(); void d.accept(); });
  await rows(page).first().getByRole("button", { name: "删索引" }).click();
  await expect.poll(() => seen).toMatch(/小说本身不会被删除/);
  await expect.poll(async () => (await state()).deletes).toEqual(["rag:nv-01:Xenova/bge-small-zh-v1.5"]);
  await expect(rows(page)).toHaveCount(3);
});

test("AD6 后端回 500 时不许说成「已删除」，也不许悄悄把行摘掉", async ({ page }) => {
  await tab(page, "小说").click();
  await probe("/__probe/fail-delete", "POST");
  page.once("dialog", (d) => void d.accept());
  await rows(page).first().getByRole("button", { name: "删小说" }).click();
  await expect(toastText(page)).toHaveText("删除失败");
  await expect(rows(page)).toHaveCount(3);
});

test("AD7 这一页不往浏览器存储里落任何东西（丁-4「管理员那把钥匙不留」的地基判据）", async ({ page }) => {
  await tab(page, "小说").click();
  await tab(page, "设置").click();
  await tab(page, "备份").click();
  const left = await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) || [];
    return { ls: Object.keys(localStorage), ss: Object.keys(sessionStorage), idb: dbs.map((d) => d.name) };
  });
  // ⚠ 覆盖面点名：这一档的 origin 与 App 不同，所以它只能证「这一页自己不落盘」，测不到跨 origin 的读写。
  //    等管理页真加上云端配置，这一条就是"不许把钥匙存下来"的那道闸。
  expect(left).toEqual({ ls: [], ss: [], idb: [] });
});

test("AD8 管理端点的形状不许被页面自己猜：/novels 走的是 GET，删除走的是 DELETE", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", (r) => { if (r.url().startsWith(NOVEL_URL)) seen.push(`${r.method()} ${r.url().replace(NOVEL_URL, "")}`); });
  await tab(page, "小说").click();
  await expect.poll(() => seen).toContain("GET ");
  page.once("dialog", (d) => void d.accept());
  await rows(page).first().getByRole("button", { name: "删小说" }).click();
  await expect.poll(() => seen).toContain("DELETE /nv-01");
});
