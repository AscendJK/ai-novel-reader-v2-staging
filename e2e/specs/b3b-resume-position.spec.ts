import { test, expect } from "@playwright/test";
import { stubBackend, idleTtsStatus } from "../fixtures/backend";
import { seedSession, openApp } from "../pages/app";
import { importFiles, longNovel, navEntry, openBook, txtFile } from "../pages/shelf";

/**
 * B3b：刷新后回到上次读到的章节（滚动模式）。
 *
 * 这条路径以前只有"书架进度文案还在"的判据（B7），没有"正文真的滚回那一章"。
 * 保存走 pagehide／beforeunload＋3 秒节流，恢复走 `initialChapterOffset`；
 * 任何一半坏了，用户看到的都是"刷新回到第一章"。
 */

const USER = "e2e-resume-user";

test("B3b 滚到上次读到的那一章再 reload：正文停在原处，不是回到章首、更不是回第一章", async ({ page }) => {
  test.setTimeout(60_000);
  await stubBackend(page, idleTtsStatus);
  await seedSession(page, { username: USER });
  await page.addInitScript(() => localStorage.setItem("novel-reader-reading-mode", "scroll"));
  await openApp(page);

  await importFiles(page, [txtFile("恢复位置.txt", longNovel(12))]);
  await openBook(page, "恢复位置");
  await expect(page.locator(".chapter-section")).toHaveCount(12);

  await navEntry(page, 6).click();
  const scroller = page.locator(".chapter-scroll-container");
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollTop), { timeout: 10_000, message: "点目录第 6 章要真的滚过去" })
    .toBeGreaterThan(200);

  // 章内再往下滚一段：只恢复“哪一章”不够，章内偏移也必须回来。
  // 跳章后的逐帧纠正窗最长 1.5s（SETTLE_MAX_MS），窗内动 scrollTop 会被它拉回落点；
  // 等它把手感交还之后再滚。容器带 scroll-smooth，这里显式 instant。
  await page.waitForTimeout(1700);
  await scroller.evaluate((el) => { el.style.scrollBehavior = "auto"; el.scrollTop += 300; });
  await page.waitForTimeout(150);
  const before = await scroller.evaluate((el) => el.scrollTop);

  // 滚动落盘是 3 秒节流（pagehide 也会写，但自动化 reload 不保证派发该事件）。
  // 先等到本地那本的位置里真的出现了章内偏移，再刷新——否则测的是“上一发按 0 存的”。
  const saved = async () => page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const positions = JSON.parse(raw) as Record<string, { chapterId: string; chapterOffset?: number }>;
    return Object.values(positions).sort((a, b) => (b.chapterOffset ?? 0) - (a.chapterOffset ?? 0))[0] ?? null;
  }, `novel-reader-positions:${USER}`);
  await expect.poll(async () => (await saved())?.chapterOffset ?? 0, { timeout: 6_000, message: "滚动偏移该在 3 秒节流内落盘" })
    .toBeGreaterThan(200);
  const pos = await saved();
  expect(pos, "落盘里该有这一本的位置").not.toBeNull();
  const chapterId = pos!.chapterId;

  const sectionTop = () =>
    page.locator(`.chapter-section[data-chapter-id="${chapterId}"]`).evaluate((el) => {
      const container = el.closest(".chapter-scroll-container")!;
      return el.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });
  const relBefore = await sectionTop();
  expect(relBefore, "滚进本章 300px 之后该章标题应在容器上方").toBeLessThan(-100);

  await page.reload();
  await expect(page.getByRole("heading", { name: "我的书架" })).toBeVisible({ timeout: 20_000 });
  await openBook(page, "恢复位置");
  await expect(page.locator(".chapter-section")).toHaveCount(12);

  // 同一章的章内偏移要回到刷新前（容差给排版差异；回到章首是 0，回到保存点之前是正数）
  await expect
    .poll(async () => Math.abs((await sectionTop()) - relBefore), { timeout: 10_000, message: "上次那一章的章内偏移该回到刷新前" })
    .toBeLessThan(120);

  const after = await scroller.evaluate((el) => el.scrollTop);
  expect(after, `刷新前 ${Math.round(before)}px，刷新后 ${Math.round(after)}px：回到第一章时这里会是 0`).toBeGreaterThan(before * 0.5);
});
