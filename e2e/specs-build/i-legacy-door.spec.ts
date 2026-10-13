import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * I 组：新旧两扇门。`/ai-novel-reader-v2/` ＝ 新版，`/ai-novel-reader-v2/legacy/` ＝ v2.6.1
 * 那份**冻结**的旧版（`public/legacy/`，以后不再维护）。跑的是 `dist/`，理由和 H 组一样：
 * 这一串的产物侧风险全在打包那一步——`public/legacy` 有没有被拷进 dist、新版 SW 有没有把
 * 旧版吞进 precache、入口的 href 在真 base 下拼得对不对。jsdom 那一档三件都量不到。
 *
 * 制作人 2026-10-11 的口径：旧版就停在 GitHub 上那一份、以后不再维护，Pages 上新旧共存、
 * 默认新版；他要的形状是「登录页面加一个新旧版的切换入口」。所以这一组只判那一枚入口
 * 和它通向的那一页，不判旧版应用本身（旧版的用例早于这批，而且它不再改）。
 */

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist");
const SITE = "/ai-novel-reader-v2/";

test.beforeEach(async ({ baseURL }) => {
  test.setTimeout(60_000);
  // 台架自证（H 组同一把刀）：`reuseExistingServer` 复用的是进程启动时那次 freshness 检查，
  // 之后改了源码它不会再建。这一组判的就是产物字节，跑旧 dist 等于没判。
  const stale = await (await fetch(new URL("__e2e-dist-stale", baseURL ?? "").href)).text();
  if (stale !== "fresh") {
    throw new Error(`dist/ 比源码旧（${stale}）：先 npm run build，或把手工挂着的 e2e/serve-dist.mjs 停掉再跑`);
  }
});

/**
 * 两版 `main.tsx` 共用同一枚 `coi-reload-count`（化石件里那几个字也在这份字节上，
 * `public/legacy/assets/index-*.js` 里能搜到）。这台伺服故意不发 COOP/COEP——那是 H 组的
 * 判据——于是 `ensureCrossOriginIsolated` 会在 SW ready 后 1.2 秒自己刷一次页面。
 * 不钉住它，「点入口」就可能撞在那一次刷新上：红的是导航，不是判据。
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("coi-reload-count", "99"));
});

test("I1 新版登录页点那枚入口，落在旧版那一页，而且旧版真的挂载了", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("login-gate")).toBeVisible();
  const entry = page.getByTestId("legacy-entry");
  await expect(entry).toBeVisible();
  // 入口指到**那一个文件**（10-13 改）：目录式的 `legacy/` 在 Pages 与本台伺服上都被映射到
  // index.html，但 vite dev 的 SPA 兜底会抢走它、回新版 ⇒ 开发时那扇门打不开。
  // dev 档那一条在 `e2e/specs/a4-legacy-entry.spec.ts`（本组跑 dist/，量不到那个差）。
  await expect(entry).toHaveAttribute("href", `${SITE}legacy/index.html`);
  await entry.click();
  await expect(page).toHaveURL(/\/ai-novel-reader-v2\/legacy\/index\.html$/);
  // 挂载证据＝#root 有内容。化石件只要有一格前缀错了，JS 就是 404，#root 永远空着——
  // 这是这一组最容易犯、也最难在上线时看见的坏法（Pages 上它只是"旧版打不开"，没有报错）。
  await expect(page.locator("#root")).not.toBeEmpty();
  await expect(page.getByText(/已停止更新/)).toBeVisible();
});

test("I2 旧版那一页的「回新版」把人送回新的一半，落回的不是同一页", async ({ page }) => {
  await page.goto(`${SITE}legacy/`);
  await expect(page.locator("#root")).not.toBeEmpty();
  await page.getByRole("link", { name: "回新版" }).click();
  await expect(page).toHaveURL(/\/ai-novel-reader-v2\/$/);
  // 这一枚只有新版那份 bundle 会渲染出来：它是"我确实在新版这一半"的可证伪锚，
  // 不是一句"URL 看起来对"（坑 179：跨面导航到位要有读数，不能只认地址栏）。
  await expect(page.getByTestId("legacy-entry")).toBeVisible();
});

test("I3 dist 层：旧版那一份跟着进了包，而新版 SW 一只都没 precache", async () => {
  const fossil = path.join(DIST, "legacy", "index.html");
  expect(fs.existsSync(fossil), "public/legacy 没被拷进 dist：那扇门在线上根本不存在").toBe(true);
  expect(fs.readFileSync(fossil, "utf8")).toContain("已停止更新");

  const sw = fs.readFileSync(path.join(DIST, "sw.js"), "utf8");
  // precache 里的 url 是**相对 SW 作用域**的（实测：`url:"assets/index-x.js"`，不是 `/ai-novel-reader-v2/assets/…`）。
  // 所以这一条必须把清单解析出来按前缀比——直接 grep 站点前缀会永远查不到，红绿都是空的。
  const urls = [...sw.matchAll(/url:"([^"]+)"/g)].map((m) => m[1]);
  // 对照臂：先证明清单不是空的。少了这一句，"零命中 legacy"会因为我的读取路径本来就是瞎的而假绿（坑 115／134／155）。
  expect(urls.length, `dist/sw.js 里一条 precache 都没解析出来（${urls.length}）——这条判据已经没牙了`).toBeGreaterThan(10);
  expect(urls.filter((u) => u.startsWith("assets/")).length, "清单里连新版自己的资源都没有").toBeGreaterThan(0);
  expect(urls.filter((u) => u.startsWith("legacy/")), "新版 SW 把旧版吞进了 precache：两版资源挤进同一只 cache，互相踩").toEqual([]);
});
