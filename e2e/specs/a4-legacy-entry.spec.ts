import { test, expect } from "@playwright/test";

/**
 * 新旧两扇门在 **dev 档** 的那一格（`specs-build/i-legacy-door.spec.ts` 那三条跑的是 `dist/`）。
 *
 * 为什么 dev 要单独一条：那台静态伺服（`e2e/serve-dist.mjs`）与 GitHub Pages 一样，
 * 会把目录请求映射到 `index.html`，所以入口写 `…/legacy/` 在那里是好的；**dev 档不是**——
 * vite 的 SPA 兜底会把 `/ai-novel-reader-v2/legacy/` 抢走、回**新版**的 `index.html`
 * （10-13 实测：那一发回 200，但正文里 `legacy/assets` 命中 0、新版那两枚一命中），
 * 于是"点旧版"落在新版登录页上——用户看到的就是"旧版打不开"。
 * 这一条钉的就是这个差：入口必须指到**那一个文件**（`legacy/index.html`），
 * 不许指望伺服替我们做目录索引（Pages 会做、vite dev 不做、静态伺服做不做取决于实现）。
 */
test.beforeEach(async ({ page }) => {
  // 与 I1 同一枚护栏：两版共用的 `coi-reload-count` 一旦没钉住，页面可能自己刷一下、撞掉这次导航
  await page.addInitScript(() => sessionStorage.setItem("coi-reload-count", "99"));
});

test("L1 点「旧版」要真的落在旧版那一页（dev 下 SPA 兜底抢不走它）", async ({ page }) => {
  await page.goto("/");
  const entry = page.getByTestId("legacy-entry");
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute("href", /\/ai-novel-reader-v2\/legacy\/index\.html$/);

  await entry.click();
  // 证据＝旧版自己那句「已停止更新」（新版 bundle 里没有这一句；I1 用的是同一枚锚）
  await expect(page.getByText(/已停止更新/)).toBeVisible({ timeout: 15_000 });
  // 反向：不许落在新版那一半（新版登录页有这枚入口，旧版没有）
  await expect(page.getByTestId("legacy-entry")).toHaveCount(0);
});
