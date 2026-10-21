import { test, expect, type Locator, type Page } from "@playwright/test";
import { stubBackend, idleTtsStatus } from "../fixtures/backend";
import { seedSession, openApp } from "../pages/app";
import { backToShelf, importFiles, miniNovel, navChapter, openBook, txtFile } from "../pages/shelf";
import { openSummaryPanel } from "../pages/settings";
import { panel } from "../pages/panel";

/**
 * B2b：跨书「全部笔记」整屏（此前只有 jsdom，浏览器层零判据）。
 * 这一屏与阅读页那侧栏不是同一份组件：它自己读全库笔记与书目、自己搜索/筛选/删除。
 * 判据只认屏上卡片与删除后的持久化，不认 store 内部状态。
 */

const USER = "e2e-global-notes";
const A = "甲部";
const B = "乙部";
const LONG_A1 = `城下雪落了三日。${"守城的兵卒围着火盆打盹，铁甲上结了一层薄霜，谁也不肯先开口说话。".repeat(3)}`;
const A2 = "虎牢关的鼓声一夜未停，探马第三次回报说敌军尚在三十里外。";
const B1 = "黑木崖上有人吹笛，船家说从没人见崖上有人下来过。";

const noteCard = (page: Page, text: string) => page.locator("div.group").filter({ hasText: text });

/** 侧栏笔记页写一条并把卡片等到手（与 C22 的写法同一口径：不拿 textarea 的值当证据） */
async function writeNote(page: Page, text: string): Promise<void> {
  await panel.tab(page, "笔记").click();
  await panel.root(page).locator("#note-input").fill(text);
  await panel.button(page, "保存笔记").click();
  await expect(panel.root(page).locator("div.shadow-none.overflow-hidden.min-w-0").first()).toContainText(text);
}

async function openGlobalNotes(page: Page): Promise<void> {
  await page.getByTitle("全部笔记").click();
  await expect(page.getByRole("heading", { name: "全部笔记", exact: true })).toBeVisible();
}

test("B2b 跨书全部笔记：搜索/按书/来源筛选、展开、删除后刷新仍不在、清空后空态", async ({ page }) => {
  test.setTimeout(120_000);
  await stubBackend(page, idleTtsStatus);
  await seedSession(page, { username: USER });
  await openApp(page);
  await importFiles(page, [txtFile(`${A}.txt`, miniNovel(A)), txtFile(`${B}.txt`, miniNovel(B))]);

  // ── 造数：甲部两条（第一章一条长、第二章一条），乙部第一章一条 ──
  await openBook(page, A);
  await openSummaryPanel(page);
  await writeNote(page, LONG_A1);
  await navChapter(page, 1).click();
  await writeNote(page, A2);
  await backToShelf(page);
  await openBook(page, B);
  await openSummaryPanel(page);
  await writeNote(page, B1);
  await backToShelf(page);

  await openGlobalNotes(page);
  await expect(page.getByText("(3)", { exact: true })).toBeVisible();
  await expect(noteCard(page, LONG_A1)).toHaveCount(1);
  await expect(noteCard(page, A2)).toHaveCount(1);
  await expect(noteCard(page, B1)).toHaveCount(1);

  // ── 搜索：正文、章名、书名三条路都要真过滤 ──
  const search = page.locator("#notes-search");
  await search.fill("城下雪落");
  await expect(page.locator("div.group")).toHaveCount(1);
  await expect(noteCard(page, LONG_A1)).toHaveCount(1);

  await search.fill("第二章");
  await expect(page.locator("div.group")).toHaveCount(1);
  await expect(noteCard(page, A2)).toHaveCount(1);
  await expect(noteCard(page, LONG_A1)).toHaveCount(0);

  await search.fill(B);
  await expect(page.locator("div.group")).toHaveCount(1);
  await expect(noteCard(page, B1)).toHaveCount(1);

  await search.fill("");
  await expect(page.locator("div.group")).toHaveCount(3);

  // ── 按书筛选：甲部两条、乙部一条；下拉里书名与卡片上的书名同名，必须按 value 选 ──
  const novelFilter = page.locator("#notes-novel-filter");
  const aValue = await novelFilter.locator("option", { hasText: A }).getAttribute("value");
  await novelFilter.selectOption(aValue!);
  await expect(page.locator("div.group")).toHaveCount(2);
  await expect(noteCard(page, B1)).toHaveCount(0);
  await novelFilter.selectOption("all");

  // ── 来源筛选：三条都是用户笔记；AI 空要说出“没有匹配”，不是白屏 ──
  const sourceFilter = page.locator("#notes-source-filter");
  await sourceFilter.selectOption("ai");
  await expect(page.locator("div.group")).toHaveCount(0);
  await expect(page.getByText("没有匹配的笔记", { exact: true })).toBeVisible();
  await sourceFilter.selectOption("user");
  await expect(page.locator("div.group")).toHaveCount(3);
  await sourceFilter.selectOption("all");

  // ── 展开/收起：长笔记默认收两行，点开要真换成“收起” ──
  const longCard = noteCard(page, LONG_A1);
  await longCard.getByRole("button", { name: /展开/ }).click();
  await expect(longCard.getByRole("button", { name: /收起/ })).toBeVisible();

  // ── 删除：确认框原文；删完刷新仍不在（真正落到 IndexedDB，不是只从 state 摘掉） ──
  let seen = "";
  page.once("dialog", (d) => { seen = d.message(); void d.accept(); });
  await longCard.getByRole("button", { name: /删除笔记/ }).click();
  expect(seen, "删除确认框不许静默").toBe("确定删除这条笔记？");
  await expect(noteCard(page, LONG_A1)).toHaveCount(0);
  await expect(page.getByText("(2)", { exact: true })).toBeVisible();

  await page.reload();
  await openGlobalNotes(page);
  await expect(page.getByText("(2)", { exact: true })).toBeVisible();
  await expect(noteCard(page, LONG_A1)).toHaveCount(0);
  await expect(noteCard(page, A2)).toHaveCount(1);

  // ── 清空之后是“暂无笔记”，不是“没有匹配的笔记” ──
  for (const text of [A2, B1]) {
    page.once("dialog", (d) => void d.accept());
    const card: Locator = noteCard(page, text);
    await card.getByRole("button", { name: /删除笔记/ }).click();
    await expect(card).toHaveCount(0);
  }
  await expect(page.getByText("暂无笔记", { exact: true })).toBeVisible();
});
