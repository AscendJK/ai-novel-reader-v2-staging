/**
 * D 组：**第二 context 跨设备删除**（真后端、真库、两个独立 BrowserContext）。
 *
 * 现有 R-B4 是同一个 context 的两个标签页——它删完另一页消失，BroadcastChannel
 * 也能解释。这条要的是：B 是另一台设备（独立 IndexedDB/localStorage），删掉一条
 * 笔记后，A 重新登录时必须**从服务端收到墓碑**，而不是把旧笔记继续留在本机。
 *
 * 这一条同时给 A1 的全量墓碑修复兜底：登录流程会把水位清 0，走 since=0 的全量；
 * 若全量仍过滤 `deleted`，A 本机那条笔记会一直躺在面板里（这条就红）。
 */
import { test, expect, type Page } from "@playwright/test";
import { sel } from "../pages/app";
import { txtFile, importFiles, shelfCard, openBook } from "../pages/shelf";
import { panel } from "../pages/panel";
import { openSummaryPanel } from "../pages/settings";
import { RUN, realNovel, signIn } from "./fixtures";

const USER = `r组跨设备-${RUN}`;
const BOOK = `跨设备删除的书-${RUN}`;
const NOTE = `跨设备删除的笔记-${RUN}`;

async function openNotes(page: Page): Promise<void> {
  await openBook(page, BOOK);
  // 右栏默认收着（ReadingPanel 那枚「展开 AI 分析面板」）；不先展开，tab 永远等不到
  await openSummaryPanel(page);
  await panel.tab(page, "笔记").click();
  await expect(panel.root(page).locator("#note-input")).toBeVisible();
}

async function loginExisting(page: Page): Promise<void> {
  await expect(sel.loginGate(page)).toBeVisible({ timeout: 30_000 });
  await page.selectOption("#user-select", USER);
  await page.getByTestId("login-submit").click();
  await expect(sel.loginGate(page)).toHaveCount(0, { timeout: 30_000 });
}

test("D3 设备 B 删掉笔记 ⇒ 设备 A 重新登录后收到墓碑，旧笔记不再出现", async ({ browser, baseURL }) => {
  const origin = baseURL!;
  const ctxA = await browser.newContext();
  const pageA = await ctxA.newPage();
  // signIn 装的那只 dialog 监听会一直留在这页上：A 回来登录时的合并 prompt 也会被它接掉
  await signIn(pageA, origin, USER);
  await importFiles(pageA, [txtFile(`${BOOK}.txt`, realNovel(BOOK))]);
  await expect(shelfCard(pageA, BOOK)).toBeVisible({ timeout: 30_000 });

  // A 写一条笔记，并等它真的推上服务端（pushNow 是立刻发，不等 30 秒周期）
  await openNotes(pageA);
  const pushNote = pageA.waitForResponse(
    (r) => r.url().endsWith("/api/sync/push") && (r.request().postData() ?? "").includes(NOTE),
    { timeout: 30_000 },
  );
  await panel.root(pageA).locator("#note-input").fill(NOTE);
  await panel.button(pageA, "保存笔记").click();
  await pushNote;

  // B：独立 context，登录同一个老用户（服务端 join 成功），把笔记搬下来
  const ctxB = await browser.newContext();
  const pageB = await ctxB.newPage();
  try {
    await signIn(pageB, origin, USER);
    await expect(shelfCard(pageB, BOOK), "B 登录后没把服务器那本搬下来").toBeVisible({ timeout: 30_000 });
    await openNotes(pageB);
    await expect(panel.root(pageB).getByText(NOTE), "B 没从服务器拉到 A 写的那条笔记").toBeVisible({ timeout: 20_000 });

    const pushDelete = pageB.waitForResponse(
      (r) => r.url().endsWith("/api/sync/push"),
      { timeout: 30_000 },
    );
    await panel.root(pageB).getByRole("button", { name: new RegExp(`^删除笔记 ${NOTE.slice(0, 10)}`) }).click();
    const deletedPush = await pushDelete;
    // 本机墓碑用的是删除时刻（毫秒戳），不是布尔 1；只判"notes 里有一条带非零 deleted"
    const body = deletedPush.request().postData() ?? "";
    const parsed = JSON.parse(body) as { changes?: { notes?: Array<{ deleted?: number }> } };
    expect(
      parsed.changes?.notes?.some((n) => typeof n.deleted === "number" && n.deleted > 0),
      "删除必须作为墓碑推上去（notes 里一条 deleted 非零），不是只删本机",
    ).toBe(true);
    await expect(panel.root(pageB).getByText(NOTE)).toHaveCount(0);

    // A 模拟"另一台设备回来"：清掉会话（保留 IndexedDB 里那本与那条笔记）再登录
    await pageA.evaluate(() => {
      localStorage.removeItem("sync-username");
      localStorage.removeItem("sync-token");
      localStorage.removeItem("sync-clientId");
    });
    await pageA.reload();
    await loginExisting(pageA);
    await openNotes(pageA);

    await expect(
      panel.root(pageA).getByText(NOTE),
      "全量登录没收到墓碑：设备 B 删掉的笔记在设备 A 还活着（A1 那个 bug 的形状）",
    ).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await ctxB.close();
    await ctxA.close();
  }
});
