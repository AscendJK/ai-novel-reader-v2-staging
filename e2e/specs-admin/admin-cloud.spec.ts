/**
 * 第二批：管理页「云端」这一段的浏览器层判据（丁-4）。
 *
 * 这一页加的是**不可逆**动作（删云上那一份原文），所以每条判据都得是能立红的：
 * 确认框给不给、取消时那一发出去没有、非管理员时这一档不给列（第 4 步之后云端对任何登录者都放开读，
 * 那道闸只能是这一页的角色闸，不再是"云端只给它半截"）、失败不许说成成功、
 * 钥匙不许落盘。伺服与假云端在 `e2e/serve-admin.mjs`（云地址由用例自己填成
 * `…/cloud/<本条 token>`，两条腿才落在同一间房里）。
 */
import { test, expect, type Page } from "@playwright/test";

const ORIGIN = `http://127.0.0.1:${Number(process.env.E2E_ADMIN_PORT ?? 5276)}`;
/** 真地址由界面上填（口径 ㉓）；这里给的是台架那只假云的地址，不是任何厂商地址 */
const CLOUD_URL = (tok: string) => `${ORIGIN}/cloud/${tok}`;

let tok = "";
const adminProbe = (p: string, method: string = "GET", body?: unknown) =>
  fetch(`${ORIGIN}${p}`, { method, headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const cloudState = () => adminProbe("/__probe/cloud-state");

/** 走到"已登录、清单里两本"那个现场 */
async function signInAsAdmin(page: Page) {
  await page.getByRole("button", { name: "云端", exact: true }).click();
  await page.fill("#cUrl", CLOUD_URL(tok));
  await page.fill("#cKey", "publishable-fake-key");
  await page.fill("#cEmail", "admin@family.test");
  await page.fill("#cPass", "hunter2-not-a-real-secret");
  await page.getByRole("button", { name: "登录云端", exact: true }).click();
  await expect(page.locator("#cloudStatus")).toContainText("已登录", { timeout: 20_000 });
}

test.beforeEach(async ({ page }, testInfo) => {
  tok = `e2e-${testInfo.testId.replace(/[^a-z0-9]/gi, "")}`;
  await adminProbe("/__probe/reset", "POST");
  await page.goto(`${ORIGIN}/admin?token=${tok}`);
});

test("AC1 「云端」这一档进得去，四格都在，没点登录之前一发云请求都不许出去", async ({ page }) => {
  await page.getByRole("button", { name: "云端", exact: true }).click();
  for (const id of ["cUrl", "cKey", "cEmail", "cPass"]) await expect(page.locator("#" + id)).toBeVisible();
  await expect(page.locator("#cloudStatus")).toHaveText("还没登录（或会话已过期）");
  // 页面上不许有默认地址：填进去的必须是空的（口径 ㉓）
  expect(await page.inputValue("#cUrl")).toBe("");
  expect(await page.inputValue("#cKey")).toBe("");
  expect((await cloudState()).log).toEqual([]);
});

test("AC2 登录成管理员 ⇒ 状态说清这一把能删云端那一份，清单自动列出来（读到 2 本）", async ({ page }) => {
  await signInAsAdmin(page);
  // 第 4 步之后：清单对任何登录者都是全量，管理员这一把独有的是「删」那只手 ⇒ 状态行要说准这件事
  await expect(page.locator("#cloudStatus")).toContainText("管理员：能删云端那一份");
  await expect(page.locator("#cloudCount")).toHaveText("云端这一页读到 2 本");
  await expect(page.locator("#cloudList tbody tr")).toHaveCount(2);
  await expect(page.locator("#cloudList tbody tr").first()).toContainText("萧十一郎");
  const log = (await cloudState()).log as string[];
  // 查询串也钉住：`select=*` 与排序是"读全量"这句话的一部分，写成 `select=title` 那种半截列不许绿
  expect(log.filter((l) => l.startsWith("GET "))).toEqual(["GET /rest/v1/cloud_books?select=*&order=uploaded_at.desc"]);
});

test("AC3 邮箱或密码不对：不许说成已登录，且不许打列表那一发", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { loginStatus: 400 });
  await page.getByRole("button", { name: "云端", exact: true }).click();
  await page.fill("#cUrl", CLOUD_URL(tok));
  await page.fill("#cKey", "publishable-fake-key");
  await page.fill("#cEmail", "admin@family.test");
  await page.fill("#cPass", "wrong-password");
  await page.getByRole("button", { name: "登录云端", exact: true }).click();
  await expect(page.locator("#cloudErr")).toContainText("云端回 400：Invalid login credentials", { timeout: 20_000 });
  await expect(page.locator("#cloudStatus")).toHaveText("还没登录（或会话已过期）");
  await expect(page.locator("#cloudList")).toContainText("登录后才会列云端清单");
  expect((await cloudState()).log.filter((l: string) => l.includes("rest/v1"))).toEqual([]);
});

test("AC4 这把账号在云端不是管理员 ⇒ 这一档不给它列清单（第 4 步之后这道闸只能是这一页自己的角色闸：云端对任何登录者都放开读）", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { role: "user" });
  await page.getByRole("button", { name: "云端", exact: true }).click();
  await page.fill("#cUrl", CLOUD_URL(tok));
  await page.fill("#cKey", "publishable-fake-key");
  await page.fill("#cEmail", "jia@family.test");
  await page.fill("#cPass", "hunter2");
  await page.getByRole("button", { name: "登录云端", exact: true }).click();
  await expect(page.locator("#cloudStatus")).toContainText("不是管理员", { timeout: 20_000 });
  await expect(page.locator("#cloudErr")).toContainText("这一档只给管理员用");
  // ⚠ 2026-10-09 第 4 步在他真云量过：`select` 放开给全用户 ⇒ 非管理员真去列也会拿到全量。
  //    所以旧那句「列出来的只会是它自己名下那几本」现在是假话，这一条不许它回来。
  await expect(page.locator("#cloudErr")).not.toContainText("自己名下那几本");
  await expect(page.locator("#cloudList")).toContainText("登录后才会列云端清单");
  // ⚠ 这一条原本是恒真的：登录那一支自己有 `if (cloud.admin)` 把关，自动路径永远走不到 `cloudRefresh` 里那道闸。
  //    所以必须**再手动按一次「重新列云端」**——刀M6（摘掉 cloudRefresh 里的非管理员闸）只有这一支打得红。
  await page.getByRole("button", { name: "重新列云端", exact: true }).click();
  await page.waitForTimeout(400);
  await expect(page.locator("#cloudList")).toContainText("登录后才会列云端清单");
  await expect(page.locator("#cloudErr")).toContainText("这一档只给管理员用");
  await expect(page.locator("#cloudErr")).not.toContainText("自己名下那几本");
  // 这一条钉的是"这一档不给不是管理员的账号用"那句实话：连列表的请求都不许发
  expect((await cloudState()).log.filter((l: string) => l.includes("rest/v1"))).toEqual([]);
});

test("AC5 地址那格有中文／全角：实话是「那一格坏了」，不许说成「云端没回话」", async ({ page }) => {
  await page.getByRole("button", { name: "云端", exact: true }).click();
  await page.fill("#cUrl", CLOUD_URL(tok) + "中文");
  await page.fill("#cKey", "publishable-fake-key");
  await page.fill("#cEmail", "a@b.test");
  await page.fill("#cPass", "x");
  await page.getByRole("button", { name: "登录云端", exact: true }).click();
  await expect(page.locator("#cloudErr")).toContainText("半角", { timeout: 20_000 });
  expect((await cloudState()).log).toEqual([]);
});

test("AC6 删云端这一份先给确认，原文要说清本机不动；点【取消】则云端一发都收不到", async ({ page }) => {
  await signInAsAdmin(page);
  let seen = "";
  page.once("dialog", (d) => { seen = d.message(); void d.dismiss(); });
  await page.locator("#cloudList tbody tr").first().getByRole("button", { name: "删云端这一份" }).click();
  await expect.poll(() => seen).toMatch(/本机书库不动/);
  expect(seen).toContain("《萧十一郎》");
  await page.waitForTimeout(400);
  const log = (await cloudState()).log as string[];
  expect(log.filter((l) => l.startsWith("DELETE "))).toEqual([]);
  await expect(page.locator("#cloudList tbody tr")).toHaveCount(2);
});

test("AC7 确认之后：先删对象再删行，删完必须重新列一次（复列才是能看见全量的面）", async ({ page }) => {
  await signInAsAdmin(page);
  page.once("dialog", (d) => void d.accept());
  await page.locator("#cloudList tbody tr").first().getByRole("button", { name: "删云端这一份" }).click();
  // 丁（2026-10-15 夜）：那一份删掉之后还多打一发——**那本书名下的五格**也一起清（这本一格都没有 ⇒ 如实说）
  await expect(page.locator("#toast")).toHaveText("云端这一份已删除；那本名下本来就没有格", { timeout: 20_000 });
  await expect(page.locator("#cloudList tbody tr")).toHaveCount(1);
  const st = await cloudState();
  const log = st.log as string[];
  const order = log.filter((l) => l.startsWith("DELETE ") || l.startsWith("GET /rest/v1"));
  expect(order).toEqual([
    "GET /rest/v1/cloud_books?select=*&order=uploaded_at.desc",
    "DELETE /storage/v1/object/library/novels/" + "a".repeat(64) + ".txt",
    "DELETE /rest/v1/cloud_books?content_hash=eq." + "a".repeat(64),
    "DELETE /rest/v1/cloud_data?kind=in.(progress,notes,summaries,maps,graphs)&key=eq." + "a".repeat(64),
    "GET /rest/v1/cloud_books?select=*&order=uploaded_at.desc",
  ]);
  // 对象那边也要真的少一只（返回值只算局部面）
  expect(st.objects).toEqual(["novels/" + "b".repeat(64) + ".epub"]);
});

/**
 * 丁（2026-10-15 夜）：**删云端那一份时，那本书名下的五格也一起清**。
 *
 * 为什么单独一条：AC7 那本书名下压根没有格（走的是"本来就没有格"那一支），所以那一条判不出
 * "清没清"——这里把两格摆上（**两个不同的 owner**：这本是全用户共用的，格是每人一格）。
 * 过滤只按 `kind＋key`（不带 owner_id）＝这一发清的是**全用户**在这本书上的格，与"只清这一格"那条不同形状。
 */
test("AC7b 删云端那一份：连那本书名下的五格一起清（跨 owner），读数要说清清了几格", async ({ page }) => {
  const HASH_A = "a".repeat(64);
  const JIA = "2f89c2c8-1111-4444-8888-000000000001";
  const YI = "23dac5b7-1111-4444-8888-000000000002";
  await adminProbe("/__probe/cloud", "POST", {
    data: [
      { owner_id: JIA, kind: "progress", key: HASH_A, json: { chapterIndex: 7 }, updated_at: "2026-10-09T09:00:00.000Z", arrived_at: "2026-10-09T09:00:03.000Z", deleted: false },
      { owner_id: YI, kind: "notes", key: HASH_A, json: { v: 1, items: [] }, updated_at: "2026-10-08T20:00:00.000Z", arrived_at: "2026-10-08T20:00:02.000Z", deleted: false },
      { owner_id: YI, kind: "notes", key: "别的书", json: { v: 1, items: [] }, updated_at: "2026-10-08T20:00:00.000Z", arrived_at: "2026-10-08T20:00:02.000Z", deleted: false },
    ],
  });
  await signInAsAdmin(page);
  page.once("dialog", (d) => void d.accept());
  await page.locator("#cloudList tbody tr").first().getByRole("button", { name: "删云端这一份" }).click();

  await expect(page.locator("#toast")).toHaveText("云端这一份已删除；那本名下的五格清了 2 格", { timeout: 20_000 });
  const st = await cloudState();
  // 假云那一档的现场按「哪一类／哪一枚锚（首字符）／谁的格（uid 末位）」回字符串（老约定），不是原始行
  expect(st.data, "那两格得真没了、别的那一本那格一个字不动（返回值只算局部面，重列才算落住）").toEqual(["notes/别@2"]);
  const del = (st.log as string[]).filter((l) => l.startsWith("DELETE /rest/v1/cloud_data"));
  expect(del, "一发，且过滤只有 kind＋key 两段（跨 owner 才清得掉全用户的）").toEqual([
    "DELETE /rest/v1/cloud_data?kind=in.(progress,notes,summaries,maps,graphs)&key=eq." + HASH_A,
  ]);
});

test("AC8 云端把删除挡掉时不许说「已删除」，复列之后那一本必须还在", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { denyObject: true });
  await signInAsAdmin(page);
  page.once("dialog", (d) => void d.accept());
  await page.locator("#cloudList tbody tr").first().getByRole("button", { name: "删云端这一份" }).click();
  await expect(page.locator("#toast")).toHaveText("云端那一份没删掉", { timeout: 20_000 });
  await expect(page.locator("#cloudList tbody tr")).toHaveCount(2);
  expect((await cloudState()).objects.length).toBe(2);
});

test("AC9 「清除这次的会话」之后，页面不再拿旧会话去打云端", async ({ page }) => {
  await signInAsAdmin(page);
  const before = (await cloudState()).log.length;
  await page.getByRole("button", { name: "清除这次的会话", exact: true }).click();
  await expect(page.locator("#cloudStatus")).toHaveText("还没登录（或会话已过期）");
  await expect(page.locator("#cloudList")).toContainText("登录后才会列云端清单");
  await page.getByRole("button", { name: "重新列云端", exact: true }).click();
  await expect(page.locator("#cloudErr")).toContainText("云端还没登录", { timeout: 20_000 });
  expect((await cloudState()).log.length).toBe(before);
});

test("AC11 五类那一档：没按「重新列五类」之前一发都不许出去，按了恰好一发 GET", async ({ page }) => {
  await signInAsAdmin(page);
  // 书那一档自动列，五类**不自动列**：那一档是"管理员要不要看全用户的内容"的开关，多打一发公网不该是默认
  expect((await cloudState()).log.filter((l: string) => l.includes("cloud_data"))).toEqual([]);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  const log = (await cloudState()).log as string[];
  expect(log.filter((l) => l.includes("cloud_data")))
    .toEqual(["GET /rest/v1/cloud_data?select=*&order=arrived_at.desc"]);
  await expect(page.locator("#dataCount")).toHaveText("五类小数据读到 4 格（全用户的）");
});

test("AC12 这把账号不是管理员 ⇒ 五类那一档只给管理员用，且那一发都不许出去（闸长在这一页上）", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { role: "user" });
  await page.getByRole("button", { name: "云端", exact: true }).click();
  await page.fill("#cUrl", CLOUD_URL(tok));
  await page.fill("#cKey", "publishable-fake-key");
  await page.fill("#cEmail", "jia@family.test");
  await page.fill("#cPass", "hunter2");
  await page.getByRole("button", { name: "登录云端", exact: true }).click();
  await expect(page.locator("#cloudStatus")).toContainText("不是管理员", { timeout: 20_000 });
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await page.waitForTimeout(400);
  await expect(page.locator("#dataErr")).toContainText("只给管理员用");
  // 第 4 步之后云端的 select 对全用户放开 ⇒ 不许再拿"云端看不见"当话术，要说准这是这一页自己的闸
  await expect(page.locator("#dataErr")).toContainText("不是云端不给它看");
  await expect(page.locator("#dataList")).toContainText("登录后才会列五类小数据");
  expect((await cloudState()).log.filter((l: string) => l.includes("cloud_data"))).toEqual([]);
});

test("AC13 列表形状：主人／哪一类／那一格／内容／两把戳／哪把算／状态，软删那一格也列出来", async ({ page }) => {
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  const rows = page.locator("#dataList tbody tr");
  await expect(rows).toHaveCount(4, { timeout: 20_000 });
  await expect(page.locator("#dataList thead")).toContainText("设备那把");
  await expect(page.locator("#dataList thead")).toContainText("云端那把");
  await expect(page.locator("#dataList thead")).toContainText("哪把算");
  // 主人认的是云端盖章的 owner_id 前缀，不是内容里的名字
  await expect(rows.nth(0)).toContainText("2f89c2c8…");
  await expect(rows.nth(0)).toContainText("进度");
  await expect(rows.nth(2)).toContainText("23dac5b7…");
  await expect(rows.nth(2)).toContainText("笔记");
  await expect(rows.nth(2)).toContainText("乙的笔记");
  // ㉝：本人删过的那一格是软删，行还在——管理员要看得见才好清理，所以这一行必须列出来并说清状态
  await expect(rows.nth(3)).toContainText("已软删");
});

test("AC14 换类别只在本地筛：不许换一次下拉就多打一发公网", async ({ page }) => {
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  await page.selectOption("#dKind", "progress");
  await expect(page.locator("#dataList tbody tr")).toHaveCount(2);
  await expect(page.locator("#dataList tbody tr").first()).toContainText("进度");
  await page.selectOption("#dKind", "");
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4);
  const log = (await cloudState()).log as string[];
  expect(log.filter((l) => l.includes("cloud_data"))).toHaveLength(1);
});

test("AC15 清理先给确认，三格实话都得说（硬删／本机不动／对方收不到通知）；点【取消】则云端收不到任何 DELETE", async ({ page }) => {
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  let seen = "";
  page.once("dialog", (d) => { seen = d.message(); void d.dismiss(); });
  await page.locator("#dataList tbody tr").first().getByRole("button", { name: "清理云端这一格" }).click();
  await expect.poll(() => seen).toMatch(/硬删/);
  expect(seen).toContain("本机");
  expect(seen).toContain("不会收到任何通知");
  expect(seen).toContain("2f89c2c8…");
  await page.waitForTimeout(400);
  const log = (await cloudState()).log as string[];
  expect(log.filter((l) => l.startsWith("DELETE "))).toEqual([]);
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4);
});

test("AC16 确认之后：那一发 DELETE 必须带全三段过滤，删完必须重新列一次", async ({ page }) => {
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  page.once("dialog", (d) => void d.accept());
  await page.locator("#dataList tbody tr").first().getByRole("button", { name: "清理云端这一格" }).click();
  await expect(page.locator("#toast")).toContainText("已清理", { timeout: 20_000 });
  const log = (await cloudState()).log as string[];
  const del = log.filter((l) => l.startsWith("DELETE /rest/v1/cloud_data"));
  // 少一段就会顺手打掉别人在同一枚 key 上的那一格（主键是 (owner_id,kind,key)＝㉛ 的"每人一格"）
  expect(del).toHaveLength(1);
  expect(del[0]).toContain("kind=eq.progress");
  expect(del[0]).toContain("key=eq." + "c".repeat(64));
  expect(del[0]).toContain("owner_id=eq.2f89c2c8-1111-4444-8888-000000000001");
  expect(log.filter((l) => l.startsWith("GET /rest/v1/cloud_data"))).toHaveLength(2);
  const st = await cloudState();
  expect(st.data).not.toContain("progress/c@1");
  expect(st.data).toHaveLength(3);
  await expect(page.locator("#dataList tbody tr")).toHaveCount(3);
});

test("AC17 云端把删除挡掉（403）时不许说「已清理」，复列之后那一格还在", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { denyDataDelete: true });
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  page.once("dialog", (d) => void d.accept());
  await page.locator("#dataList tbody tr").first().getByRole("button", { name: "清理云端这一格" }).click();
  await expect(page.locator("#toast")).toContainText("没清理掉", { timeout: 20_000 });
  await expect(page.locator("#toast")).not.toContainText("已清理");
  expect((await cloudState()).data).toHaveLength(4);
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4);
});

test("AC18 云端回 200 但 0 行（策略没放开那一形）也不许说成已清理——这一形与 403 分得开", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { dataDeleteEmpty: true });
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  page.once("dialog", (d) => void d.accept());
  await page.locator("#dataList tbody tr").first().getByRole("button", { name: "清理云端这一格" }).click();
  await expect(page.locator("#toast")).toContainText("删了 0 格", { timeout: 20_000 });
  await expect(page.locator("#toast")).not.toContainText("已清理");
  expect((await cloudState()).data).toHaveLength(4);
});

test("AC19 ㉛「看得出哪把赢」：两把戳差过一天那一格改用云端那把，没差的那一格用设备那把", async ({ page }) => {
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  const rows = page.locator("#dataList tbody tr");
  // 第 2 行是那一本的地图格：updated_at=2026-01-01、arrived_at=2026-10-09（差过 24 小时＝那把钟不可信）
  await expect(rows.nth(1)).toContainText("云端收到的那把");
  await expect(rows.nth(1)).toContainText("离谱");
  // 第 1 行是刚写的进度：两把差 3 秒＝按设备那把说事
  await expect(rows.nth(0)).toContainText("设备那把");
});

test("AC20 五类读不到时要说准是哪一种红：缺表不许说成『云端没有这个文件』，没授权不许并成『没登录』", async ({ page }) => {
  await adminProbe("/__probe/cloud", "POST", { dataTableMissing: true });
  await signInAsAdmin(page);
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataErr")).toContainText("这张表还没建", { timeout: 20_000 });
  await expect(page.locator("#dataErr")).toContainText("cloud_data");
  // 对照：书那张表的原话不许出现在这一档（§39 那条同一格毛病就是在这儿犯的）
  await expect(page.locator("#dataErr")).not.toContainText("没有这个文件");
  await expect(page.locator("#dataErr")).not.toContainText("cloud_books");

  await adminProbe("/__probe/cloud", "POST", { dataTableMissing: false, dataGrantMissing: true });
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataErr")).toContainText("没被授权读它", { timeout: 20_000 });
});

test("AC10 走完登录→列→删整圈之后，浏览器存储里三样都还是空的（钥匙不留）", async ({ page }) => {
  await signInAsAdmin(page);
  page.once("dialog", (d) => void d.accept());
  await page.locator("#cloudList tbody tr").first().getByRole("button", { name: "删云端这一份" }).click();
  await expect(page.locator("#cloudList tbody tr")).toHaveCount(1, { timeout: 20_000 });
  // 五类那一档也走一遍（新加的那只手同样不许落盘）：列一次＋清理一格
  await page.getByRole("button", { name: "重新列五类", exact: true }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(4, { timeout: 20_000 });
  page.once("dialog", (d) => void d.accept());
  await page.locator("#dataList tbody tr").first().getByRole("button", { name: "清理云端这一格" }).click();
  await expect(page.locator("#dataList tbody tr")).toHaveCount(3, { timeout: 20_000 });
  const left = await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) || [];
    return { ls: Object.keys(localStorage), ss: Object.keys(sessionStorage), idb: dbs.map((d) => d.name) };
  });
  expect(left).toEqual({ ls: [], ss: [], idb: [] });
});

