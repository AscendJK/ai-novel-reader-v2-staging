/**
 * 管理页那只能看见／清理五类小数据的手（制作人 2026-10-09 夜拍的「甲」，文档 §41）。
 *
 * 为什么钉静态而不是只写浏览器层：这几条判的是**这一页不许长出什么**
 * （不许替谁写一格、不许把五类的红说成书那张表的话、不许有两份 24 小时的尺）——
 * "没有"这件事只有按源码扫才扫得干净（坑账 93）。
 *
 * ⚠ 每条负向断言旁边都放一条**同引擎的对照臂**（坑账 115）：同一个读文件的手必须能扫到
 * 那一页真该有的东西（五类那一发 DELETE、`STAMP_ABSURD_MS` 那一行）。一侧扫空了另一侧也扫不到，
 * 红会先落在对照臂上，不会伪装成"合规"。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// `__dirname` 已经在 `src/cloud/__tests__` 里，退三层才到仓库根（退两层是 `src`，
// 第一版就是这么把 `server/admin.html` 找成 `src/server/admin.html` 的——七条一起红，红的是我的路径）
const REPO = path.resolve(__dirname, "../../..");
const ADMIN = path.join(REPO, "server", "admin.html");
const PROGRESS = path.join(REPO, "src", "cloud", "progress.ts");
const admin = () => readFileSync(ADMIN, "utf8");
const progress = () => readFileSync(PROGRESS, "utf8");

/** 把这一页里"打向 cloud_data 的那一发"抠出来：按 fetch 那一行的相邻窗口取，注释也算（写判据时选了含注释的面，
 *  这样"把 owner_id 那段注释删掉"这种刀也拦得住） */
const dataFetchBlocks = (text: string) =>
  text.split(/\r?\n/).map((l, i) => ({ n: i + 1, l })).filter(({ l }) => l.includes("rest/v1/cloud_data"));

describe("管理页五类那一档：形状与禁区", () => {
  it("对照臂：这一页确实有那只手（读一发＋清理那一发带全三段过滤）", () => {
    const t = admin();
    expect(dataFetchBlocks(t).length, "这一页压根没打 cloud_data，下面几条的『不许』全是空的").toBeGreaterThanOrEqual(2);
    // 清理那一发：kind／key／owner_id 三段一段不许少——主键是 (owner_id,kind,key)，
    // 少 owner_id 就会顺手把别人在同一枚 key 上的那一格一起打掉（㉛「每人一格」毁在这一发）
    expect(t).toMatch(/"\?kind=eq\."[\s\S]{0,220}"&key=eq\."[\s\S]{0,220}"&owner_id=eq\."/);
    expect(t).toMatch(/method:\s*"DELETE"[\s\S]{0,160}rest\/v1\/cloud_data|rest\/v1\/cloud_data[\s\S]{0,240}method:\s*"DELETE"/);
  });

  it("这一页不许有『替谁写五类那一格』的手（insert／update 在云端仍锁 owner，固有代价 ③）", () => {
    const t = admin();
    // ⚠ 不能按"这一页有没有 PATCH／PUT／POST"判：那一页对**本机后端**的管理 API 真在写 PUT，
    //    登录那一发也是 POST。判的必须是"打向 cloud_data 的那几发里有没有写动词"。
    const lines = t.split(/\r?\n/);
    const offenders = dataFetchBlocks(t)
      .map(({ n }) => ({ n, w: lines.slice(n - 6, n + 5).join("\n") }))
      .filter(({ w }) => /method:\s*"(POST|PATCH|PUT)"/.test(w))
      .map(({ n }) => `${n}: ${lines[n - 1].trim()}`);
    expect(offenders, "打向 cloud_data 的只许有 GET（看见）与 DELETE（清理）——写与改属于本人那一台设备").toEqual([]);
    // 对照臂的另一半：同一把窗口必须扫得到"清理那一发的 DELETE"（扫不到＝窗口没覆盖，上面那条空名单不算数）
    const windows = dataFetchBlocks(t).map(({ n }) => lines.slice(n - 6, n + 5).join("\n"));
    expect(windows.some((w) => /method:\s*"DELETE"/.test(w)), "窗口没盖住清理那一发，offenders 的空名单是假的").toBe(true);
    expect(windows.some((w) => /method:\s*"(POST|PATCH|PUT)"/.test(w)), "对照臂已经扫到写动词，上面那条红就不是我改坏的").toBe(false);
  });

  it("㉛ 那把尺只许有一份：这一页的 24 小时必须与 App 的 CLOUD_CLOCK_ABSURD_MS 同一个数", () => {
    const inAdmin = admin().match(/STAMP_ABSURD_MS\s*=\s*([^\n;]+);/);
    const inApp = progress().match(/CLOUD_CLOCK_ABSURD_MS\s*=\s*([^\n;]+);/);
    expect(inAdmin, "这一页没有那把尺＝对照臂扫空了，这一条红不算数").not.toBeNull();
    expect(inApp).not.toBeNull();
    // 两边都写成 `24 * 60 * 60 * 1000`：字符串相同才算同一把尺（改一边不改另一边必须红在这里）
    expect(inAdmin![1].replace(/\s+/g, " ").trim()).toBe(inApp![1].replace(/\s+/g, " ").trim());
  });

  it("五类的红不许拿书那张表／桶那边的原话说（缺表与没授权要各自点得出 cloud_data）", () => {
    const t = admin();
    expect(t).toContain("cloud_data");
    expect(t).toMatch(/这张表还没建[\s\S]{0,120}cloud_data|cloud_data[\s\S]{0,120}这张表还没建/);
    expect(t).toMatch(/没被授权读它/);
    // 对照臂的另一半：这一页同时要有 `cloud_books` 的原话（书那一档还在），
    // 否则"没引用错表"可能只是因为表名压根被删干净了
    expect(t).toContain("rest/v1/cloud_books");
  });

  it("清理那一发之后必须重新列一次（复列才是能看见全量的面，toast 只算局部面）", () => {
    const t = admin();
    const fn = t.slice(t.indexOf("async function dataDelete"));
    expect(fn.length, "没找到那只手").toBeGreaterThan(80);
    expect(fn).toContain("await cloudRefreshData()");
    expect(fn).toContain("return=representation");
  });

  it("没登录／不是管理员时，五类那一档一发都不许出去（这一页自己的角色闸）", () => {
    const t = admin();
    const fn = t.slice(t.indexOf("async function cloudRefreshData"), t.indexOf("function dataQuery"));
    expect(fn.length, "没找到那只手＝对照臂扫空了").toBeGreaterThan(80);
    expect(fn).toContain("cloudSignedIn()");
    expect(fn, "非管理员不给列这件事只能长在这一页上：第 4 步之后云端的 select 对全用户放开").toContain("cloud.admin");
    // 判的是**先后**：两道闸都要站在这一发 fetch 前面（摘掉任一道，这一条就红）
    expect(fn.indexOf("cloudSignedIn()")).toBeLessThan(fn.indexOf("await fetch"));
    expect(fn.indexOf("cloud.admin")).toBeLessThan(fn.indexOf("await fetch"));
  });

  it("软删那一格也要列出来（不带 deleted=is.false），否则管理员看不见『本人删过但还占着的那一格』", () => {
    const t = admin();
    const q = t.slice(t.indexOf("function dataQuery"), t.indexOf("function dataErrorHonest"));
    expect(q).toContain("select=*");
    expect(q, "㉝：五类是本人软删、行不消失；管理员这一档要看得见它才好清理").not.toContain("deleted=is.false");
  });
});
