import { test, expect } from "@playwright/test";
import { stubBackend, idleTtsStatus } from "../fixtures/backend";
import { seedSession, openApp } from "../pages/app";

/**
 * D 组：**主题持久化**。
 *
 * `AppLayout` 里有一枚全局快捷键 `t`，但此前没有任何浏览器判据量过它：
 * 只在单测里 mock 过 toggle 吗？也没有——`AppLayout-shell` 曾声称"主题由 e2e A 判过"，
 * 实际整套 e2e 没有一处断言 `html.dark`。这条把"按 t 真变、刷新还在"钉住。
 */
const USER = "e2e-theme-user";

test("D2 按 t 切主题，刷新后仍是暗色；再按 t 能切回亮色", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await seedSession(page, { username: USER, offline: true });
  await stubBackend(page, { ...idleTtsStatus });

  await openApp(page);
  const html = page.locator("html");
  await expect(html, "系统是亮色、本机没存过 ⇒ 初始必须是亮色").not.toHaveClass(/dark/);

  await page.keyboard.press("t");
  await expect(html, "按 t 之后 html 必须真的挂上 dark").toHaveClass(/dark/);
  expect(
    await page.evaluate((u) => localStorage.getItem(`novel-reader-theme:${u}`), USER),
    "主题要写进按用户分的那把键，不是只活在内存里",
  ).toBe("dark");

  await page.reload();
  await expect(page.locator("#root")).not.toBeEmpty();
  await expect(html, "刷新之后主题必须还在（这是持久化的全部意义）").toHaveClass(/dark/);

  await page.keyboard.press("t");
  await expect(html, "再按一次要能切回亮色，不是单向锁死").not.toHaveClass(/dark/);
  expect(await page.evaluate((u) => localStorage.getItem(`novel-reader-theme:${u}`), USER)).toBe("light");
});
