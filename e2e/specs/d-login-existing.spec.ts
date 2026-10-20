import { test, expect } from "@playwright/test";
import { stubBackend, idleTtsStatus, type StubTable } from "../fixtures/backend";
import { openApp, sel } from "../pages/app";
import { shelfCard } from "../pages/shelf";

/**
 * D 组：**老用户登录**。
 *
 * 现有登录用例全是 `__new__`（创建新用户）。这条走下拉里的老名字：
 *  - UI 必须认得出这是本机用过的用户（`novel-reader-local-users`），下拉里给出这一项；
 *  - `handleLogin` 第一发必须是 `mode:"join"`，不许先 create 再靠 409 回退；
 *  - 服务端名单里那本书要真的搬回书架。
 */
const USER = "e2e-returning-user";
const RUN = String(Date.now()).slice(-6);
const TITLE = `老用户那本-${RUN}`;
const SRV_ID = `srv-returning-${RUN}`;
const HASH = "ab".repeat(32);

const CHAPTERS = [
  { id: `${SRV_ID}-ch0`, novelId: SRV_ID, index: 0, title: "第一章 回", content: "老用户回来时，书架上的书要先从服务端点名，再决定搬哪一本。".repeat(2), startOffset: 0, endOffset: 58 },
  { id: `${SRV_ID}-ch1`, novelId: SRV_ID, index: 1, title: "第二章 搬", content: "搬下来的那一本必须带着章节，不然打开就是空壳。".repeat(2), startOffset: 58, endOffset: 110 },
  { id: `${SRV_ID}-ch2`, novelId: SRV_ID, index: 2, title: "第三章 落", content: "落到本机之后，它得和新建用户那本长得一样。".repeat(2), startOffset: 110, endOffset: 156 },
];

function table(): StubTable {
  return {
    ...idleTtsStatus,
    "GET /api/rag/statuses/all": { body: {} },
    [`GET /api/sync/check-user/${USER}`]: { body: { exists: true, online: false, deviceCount: 0, lastSeen: null } },
    "POST /api/sync/register": {
      body: { isNew: false, clientId: "returning-client", token: "returning-token", activeCount: 1, data: { lastSyncAt: Date.now() } },
    },
    "POST /api/sync/push": {
      body: { ok: true, merged: false, watermark: "returning-wm", data: {}, skipped: { badPayload: 0, total: 0, ids: [] } },
    },
    "POST /api/sync/heartbeat": { body: { activeCount: 1 } },
    "POST /api/sync/disconnect": { body: { ok: true } },
    "GET /api/novels": {
      body: [{
        id: SRV_ID, title: TITLE, author: "", fileName: `${TITLE}.txt`, fileFormat: "txt",
        totalChars: CHAPTERS.reduce((n, c) => n + c.content.length, 0), chapterCount: CHAPTERS.length,
        contentHash: HASH, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, joined: true,
      }],
    },
    [`GET /api/novels/${SRV_ID}/chapters`]: { body: CHAPTERS },
  };
}

test("D1 老用户从下拉登录：只发 join、服务端那本真的搬回书架", async ({ page }) => {
  const backend = await stubBackend(page, table());
  // 本机"用过"这个名字：AppLayout 初值从这只键读
  await page.addInitScript((u) => {
    localStorage.setItem("novel-reader-local-users", JSON.stringify([u]));
  }, USER);

  await openApp(page);
  await expect(sel.loginGate(page)).toBeVisible();
  // 下拉里必须有老名字，否则这条测的就不是"老用户"那条路
  await expect(page.locator("#user-select option", { hasText: USER })).toHaveCount(1);

  await page.selectOption("#user-select", USER);
  await page.getByTestId("login-submit").click();

  await expect(sel.loginGate(page)).toHaveCount(0, { timeout: 30_000 });
  await expect(shelfCard(page, TITLE), "服务端名单里那本没搬回书架").toBeVisible({ timeout: 20_000 });

  const regs = backend.seen().filter((s) => s.method === "POST" && s.path === "/api/sync/register");
  expect(regs, "第一发就该是 join，不该先 create 再等 409").toHaveLength(1);
  expect(regs[0].body, "老用户登录必须带 mode:'join'").toContain('"mode":"join"');
  expect(await page.evaluate(() => localStorage.getItem("sync-username"))).toBe(USER);
});
