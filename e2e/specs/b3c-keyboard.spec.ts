import { test, expect } from "@playwright/test";
import { stubBackend, idleTtsStatus } from "../fixtures/backend";
import { seedSession, openApp } from "../pages/app";
import { backToShelf, importFiles, longNovel, openBook, txtFile } from "../pages/shelf";
import { gotoSettingsPage, openSettings } from "../pages/settings";

/**
 * B3c：滚动模式的键盘快捷键（此前一条浏览器判据都没有）。
 * 顺手钉 About 页文案：滚动模式 ←/→ 是“翻一屏”，不是“上一章/下一章”。
 */

const USER = "e2e-keys-user";

test("B3c 滚动模式：←/→ 翻屏、+/- 改字号、i 切沉浸；About 文案与行为一致", async ({ page }) => {
  test.setTimeout(60_000);
  await stubBackend(page, idleTtsStatus);
  await seedSession(page, { username: USER });
  await page.addInitScript(() => localStorage.setItem("novel-reader-reading-mode", "scroll"));
  await openApp(page);
  await importFiles(page, [txtFile("键盘测试.txt", longNovel(12))]);
  await openBook(page, "键盘测试");

  const scroller = page.locator(".chapter-scroll-container");
  await expect(scroller).toBeVisible();
  // 让焦点离开开书那枚按钮，落到阅读区（快捷键挂在 window 上，但先复现真实阅读姿态）
  await scroller.click({ position: { x: 200, y: 200 } });
  // 开书后的落点纠正窗最长 1.5s，窗内它会把 scrollTop 拉回章节落点；等它交还手感再按键。
  await page.waitForTimeout(1700);
  const top = () => scroller.evaluate((el) => el.scrollTop);

  expect(await top()).toBeLessThan(5);
  await page.keyboard.press("ArrowRight");
  await expect.poll(top, { timeout: 5_000, message: "→ 要往下翻一屏" }).toBeGreaterThan(100);
  const afterDown = await top();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(top, { timeout: 5_000, message: "← 要往上翻回一屏" }).toBeLessThan(afterDown);

  const fontPx = () =>
    page.locator('.chapter-section p[data-tts-paragraph="0"]').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const beforeFont = await fontPx();
  await page.keyboard.press("+");
  await expect.poll(fontPx, { timeout: 3_000, message: "+ 要把字号加 1px" }).toBeCloseTo(beforeFont + 1, 1);
  await page.keyboard.press("-");
  await expect.poll(fontPx, { timeout: 3_000, message: "- 要把字号减回去" }).toBeCloseTo(beforeFont, 1);

  await page.keyboard.press("i");
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("immersive")), { timeout: 3_000 }).toBe(true);
  await page.keyboard.press("i");
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("immersive")), { timeout: 3_000 }).toBe(false);

  await backToShelf(page);
  await openSettings(page);
  await gotoSettingsPage(page, "about");
  await expect(page.getByText("向上 / 向下翻页（每次约 0.8 屏）", { exact: true })).toBeVisible();
  await expect(page.getByText("上一章 / 下一章", { exact: true })).toHaveCount(0);
});
