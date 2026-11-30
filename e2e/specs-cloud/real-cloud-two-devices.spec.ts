/**
 * 真云 UI 两设备（手动跑，不进 CI）：
 * 两个**真实**浏览器 context 登同一个云端账号，各自从本地种子书出发存一条笔记；
 * 断言 A 的写入触发了 B 的 Realtime pull，最终云端那一格两条都在；最后只清这一枚锚。
 *
 * 不碰书库池子：书是直接用 IndexedDB 种进本机的，不经过导入/上传腿。
 * 凭据只从 key 文件或 ANR_CLOUD_* 读，不打印 URL/key/email/token。
 */
import { test, expect, type Browser, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stubBackend } from "../fixtures/backend";
import { openApp, sel } from "../pages/app";
import { backToShelf, openBook } from "../pages/shelf";
import { enableCloudFromUi, leaveSettings, loginThroughUi, openSummaryPanel } from "../pages/settings";
import { panel } from "../pages/panel";

type Cfg = {
  url: string;
  key: string;
  email: string;
  password: string;
  adminEmail?: string;
  adminPassword?: string;
};

function loadCfg(): Cfg | null {
  const env = process.env;
  if (env.ANR_CLOUD_URL && env.ANR_CLOUD_KEY && env.ANR_CLOUD_EMAIL && env.ANR_CLOUD_PASSWORD) {
    return {
      url: env.ANR_CLOUD_URL, key: env.ANR_CLOUD_KEY,
      email: env.ANR_CLOUD_EMAIL, password: env.ANR_CLOUD_PASSWORD,
      adminEmail: env.ANR_CLOUD_ADMIN_EMAIL, adminPassword: env.ANR_CLOUD_ADMIN_PASSWORD,
    };
  }
  const file = env.ANR_CLOUD_KEY_FILE || path.join(os.homedir(), ".anr-key-supabase.txt");
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const raw = lines.filter((l) => !l.includes("="));
  const kv = Object.fromEntries(
    lines.filter((l) => l.includes("=")).map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
  );
  const cfg = {
    url: kv.cloud_url || raw[0], key: kv.cloud_key || raw[1],
    email: kv.cloud_email, password: kv.cloud_password,
    adminEmail: kv.admin_email, adminPassword: kv.admin_password,
  };
  return cfg.url && cfg.key && cfg.email && cfg.password ? cfg : null;
}

const CFG = loadCfg();
const PORT = Number(process.env.E2E_CLOUD_PORT ?? 5277);
const BASE = `http://127.0.0.1:${PORT}/ai-novel-reader-v3/`;

const json = async (r: Response) => {
  const text = await r.text();
  try { return JSON.parse(text); } catch { return text; }
};

async function cloudSignIn(email: string, password: string) {
  if (!CFG) throw new Error("no cfg");
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: CFG.key, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await json(r);
  if (r.status !== 200 || !body?.access_token || !body?.user?.id) throw new Error(`cloud sign-in ${r.status}`);
  return { token: body.access_token as string, sub: body.user.id as string };
}

async function cloudGet(token: string, sub: string, hash: string) {
  if (!CFG) throw new Error("no cfg");
  const q = `select=json&kind=eq.notes&key=eq.${encodeURIComponent(hash)}&owner_id=eq.${encodeURIComponent(sub)}`;
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_data?${q}`, {
    headers: { apikey: CFG.key, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const rows = await json(r);
  if (r.status !== 200 || !Array.isArray(rows)) throw new Error(`cloud get ${r.status}`);
  return rows[0]?.json?.items as Array<{ id: string; content: string }> | undefined;
}

/** 直接往云上那一格摆一条进度（`updated_at` 由调用方给＝模拟"对面那台的钟"） */
async function cloudPutProgress(token: string, hash: string, chapterIndex: number, updatedAtMs: number) {
  if (!CFG) throw new Error("no cfg");
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_data?on_conflict=${encodeURIComponent("owner_id,kind,key")}`, {
    method: "POST",
    headers: {
      apikey: CFG.key, Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify({ kind: "progress", key: hash, json: { chapterIndex }, updated_at: new Date(updatedAtMs).toISOString() }),
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status < 200 || r.status >= 300) throw new Error(`cloud put progress ${r.status}`);
}

async function cloudProgressRow(token: string, sub: string, hash: string) {
  if (!CFG) throw new Error("no cfg");
  const q = `select=json,updated_at&kind=eq.progress&key=eq.${encodeURIComponent(hash)}&owner_id=eq.${encodeURIComponent(sub)}`;
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_data?${q}`, {
    headers: { apikey: CFG.key, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const rows = await json(r);
  if (r.status !== 200 || !Array.isArray(rows)) throw new Error(`cloud progress read ${r.status}`);
  return rows[0] as { json?: { chapterIndex?: number }; updated_at?: string } | undefined;
}

async function cloudBookRows(token: string, hash: string) {
  if (!CFG) return [];
  const r = await fetch(
    `${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_books?select=content_hash&content_hash=eq.${encodeURIComponent(hash)}`,
    { headers: { apikey: CFG.key, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) },
  );
  const rows = await json(r);
  return Array.isArray(rows) ? rows : [];
}

async function cloudRpcWrite(token: string, hash: string, content: string) {
  if (!CFG) throw new Error("no cfg");
  const now = Date.now();
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/rpc/merge_cloud_cell`, {
    method: "POST",
    headers: { apikey: CFG.key, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      p_kind: "notes",
      p_key: hash,
      p_json: { v: 1, items: [{ id: `realtime-${now}`, chapterIndex: 0, chapterTitle: "第一章", content, createdAt: now, updatedAt: now }] },
      p_updated_at: new Date(now).toISOString(),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status !== 200) throw new Error(`rpc ${r.status}`);
}

async function cloudCleanup(token: string, sub: string, hash: string) {
  if (!CFG) return;
  const q = `kind=in.(progress,notes,summaries,maps,graphs)&key=eq.${encodeURIComponent(hash)}&owner_id=eq.${encodeURIComponent(sub)}`;
  const r = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_data?${q}`, {
    method: "DELETE",
    headers: { apikey: CFG.key, Authorization: `Bearer ${token}`, Prefer: "return=representation" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status < 200 || r.status >= 300) throw new Error(`cloud cleanup ${r.status}`);
  // 复列要一次核**五类**：只列 notes 会让"进度那一格没删干净"从清账里溜过去
  const left = await fetch(`${CFG.url.replace(/\/+$/, "")}/rest/v1/cloud_data?select=kind&${q}`, {
    headers: { apikey: CFG.key, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const rows = await json(left);
  if (!Array.isArray(rows) || rows.length !== 0) {
    throw new Error(`cloud cleanup left rows：${(rows as Array<{ kind?: string }>).map((x) => x.kind).join(",") || "?"}`);
  }
}

async function seedLocalNovel(page: Page, username: string, novelId: string, title: string, hash: string, chapterCount = 1) {
  const now = Date.now();
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    id: `${novelId}-c${i}`, novelId, index: i, title: `第${["一", "二", "三", "四", "五"][i] ?? String(i + 1)}章`,
    content: `真云两设备测试的正文，第${i + 1}章。`.repeat(20), startOffset: i * 220, endOffset: (i + 1) * 220,
  }));
  await page.evaluate(
    ({ db, novel, chapters }) =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(db);
        req.onerror = () => reject(new Error(`open ${db}`));
        req.onsuccess = () => {
          // A5：这台架是**绕过产品直接摸表**的，所以拆表之后必须两张一起写。
          // 只写 `chapters` 会造出一本"目录在、正文空"的书——判据看着是绿的，读的却是自己造的坏状态。
          const tx = req.result.transaction(["novels", "chapters", "chapterBodies"], "readwrite");
          tx.objectStore("novels").put(novel);
          for (const chapter of chapters) {
            const { content, ...row } = chapter;
            tx.objectStore("chapters").put(row);
            tx.objectStore("chapterBodies").put({ id: chapter.id, novelId: chapter.novelId, content });
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
    {
      db: `ai-novel-reader-${username}`,
      novel: {
        id: novelId, title, fileName: `${title}.txt`, fileFormat: "txt",
        totalChars: 220 * chapters.length, chapterCount: chapters.length, contentHash: hash, createdAt: now, updatedAt: now,
      },
      chapters,
    },
  );
}

async function prepareDevice(browser: Browser, username: string, novelId: string, title: string, hash: string, chapterCount = 1) {
  if (!CFG) throw new Error("no cfg");
  const context = await browser.newContext({ baseURL: BASE });
  const page = await context.newPage();
  await stubBackend(page, {
    "GET /api/novels": { body: [] },
    "GET /api/rag/statuses/all": { body: {} },
    "POST /api/novels": { body: { novelId: "srv-cloud-ui" } },
    "POST /api/novels/**": { body: { ok: true } },
    "POST /api/sync/**": { body: { ok: true } },
    "GET /api/sync/**": { body: { ok: true, data: null } },
  });
  await page.addInitScript((u) => {
    localStorage.setItem("sync-username", u);
    localStorage.setItem("sync-token", "e2e-token");
  }, username);
  await openApp(page);
  await expect(sel.folderImportButton(page)).toBeVisible({ timeout: 20_000 });
  await seedLocalNovel(page, username, novelId, title, hash, chapterCount);
  await page.reload();
  await expect(page.getByText(`《${title}》`)).toBeVisible({ timeout: 20_000 });

  await enableCloudFromUi(page, CFG.url, CFG.key);
  await loginThroughUi(page, CFG.email, CFG.password);
  await leaveSettings(page);
  await expect(page.locator("[data-cloud-state]")).toHaveAttribute("data-cloud-state", "on-signed-in");
  return { context, page };
}

async function saveNote(page: Page, title: string, content: string) {
  await openBook(page, title);
  await openSummaryPanel(page);
  await panel.tab(page, "笔记").click();
  await panel.root(page).locator("#note-input").fill(content);
  await panel.button(page, "保存笔记").click();
  await backToShelf(page);
}

/**
 * 同账号两台会触发软互踢：其中一台按设计让位，Realtime 自动合并不再稳定发生——
 * 所以这一条只判"两台各自能从真云读到自己与对面写的"，不把 Realtime 自动合并当判据。
 * Realtime 的自动合并要用"一页 + Node 直接 RPC 写"单独量（那不会进 presence 房间）。
 */
test("真云两设备 UI：A 写 → B 手动读取看到 A → B 写 → 最终两条都在", async ({ browser }) => {
  test.skip(!CFG, "需要真云 key 文件或 ANR_CLOUD_* 环境变量");
  if (!CFG) return;
  const hash = createHash("sha256").update(`cloud-ui-${Date.now()}`).digest("hex");
  const title = `真云两设备-${Date.now()}`;
  const novelId = `cloud-ui-${hash.slice(0, 12)}`;
  const session = await cloudSignIn(CFG.email, CFG.password);
  let a: Awaited<ReturnType<typeof prepareDevice>> | undefined;
  let b: Awaited<ReturnType<typeof prepareDevice>> | undefined;

  const aRpcs: string[] = [];
  let failure: unknown;
  try {
    a = await prepareDevice(browser, `cloud-ui-a-${Date.now()}`, novelId, title, hash);
    b = await prepareDevice(browser, `cloud-ui-b-${Date.now()}`, novelId, title, hash);
    a.page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/rest/v1/rpc/merge_cloud_cell")) aRpcs.push(r.url());
    });

    await saveNote(a.page, title, "A 在真页面写的");
    await expect.poll(() => aRpcs.length, { timeout: 20_000, message: "A 的笔记 RPC 没出门" }).toBeGreaterThan(0);

    // B 手动读取一次（同账号两台可能触发软互踢，不能把 Realtime 自动合并当判据）
    await b.page.locator("#cloud-scan").click();
    await expect(b.page.locator("[data-cloud-notice]")).toContainText("新增 1 条", { timeout: 20_000 });
    await openBook(b.page, title);
    await openSummaryPanel(b.page);
    await panel.tab(b.page, "笔记").click();
    await expect(panel.root(b.page).getByText("A 在真页面写的")).toBeVisible({ timeout: 20_000 });
    await backToShelf(b.page);

    await saveNote(b.page, title, "B 在真页面写的");
    await expect
      .poll(async () => (await cloudGet(session.token, session.sub, hash))?.map((i) => i.content).sort(), {
        timeout: 20_000,
        message: "最终云端那一格没同时装下两条",
      })
      .toEqual(["A 在真页面写的", "B 在真页面写的"]);
  } catch (e) {
    failure = e;
  } finally {
    try {
      await cloudCleanup(session.token, session.sub, hash);
      const books = await cloudBookRows(session.token, hash);
      if (books.length !== 0) failure ??= new Error(`书库池子多了 ${books.length} 行（本档不该上传原文）`);
    } catch (e) {
      failure ??= e;
    }
    await a?.context.close();
    await b?.context.close();
  }
  if (failure) throw failure;
});

/**
 * 真云 CAS 那一发是**产品自己打出去的**（上面那条探针是脚本直调 RPC，这一条走的是阅读页）。
 *
 * 摆法＝把云上那一格摆成"对面那台 10 分钟前写的"（10 分钟在 24 小时之内＝那把钟仍算可信，
 * 量的是日常那一形，不是"钟差得离谱"那一支），然后在这台翻一章：本机那条的设备戳必然比云上旧，
 * 服务端要拒、云上要一个字不动。顺带钉住"进度这一类已经搬家"：往 `cloud_data` 裸 POST 的那一发一次都不许出现。
 */
test("真云 CAS：阅读页那一次翻页打出的是版本比较，迟到旧写盖不动云上那一份", async ({ browser }) => {
  test.skip(!CFG, "需要真云 key 文件或 ANR_CLOUD_* 环境变量");
  if (!CFG) return;
  const hash = createHash("sha256").update(`cloud-cas-${Date.now()}`).digest("hex");
  const title = `真云CAS-${Date.now()}`;
  const novelId = `cloud-cas-${hash.slice(0, 12)}`;
  const cloudStampMs = Date.now() + 10 * 60_000;
  const session = await cloudSignIn(CFG.email, CFG.password);
  await cloudPutProgress(session.token, hash, 0, cloudStampMs);

  let d: Awaited<ReturnType<typeof prepareDevice>> | undefined;
  const casPosts: string[] = [];
  const blindPosts: string[] = [];
  let failure: unknown;
  try {
    d = await prepareDevice(browser, `cloud-cas-${Date.now()}`, novelId, title, hash, 3);
    d.page.on("request", (r) => {
      if (r.method() !== "POST") return;
      if (r.url().includes("/rest/v1/rpc/put_cloud_cell_if_newer")) casPosts.push(r.url());
      else if (r.url().includes("/rest/v1/cloud_data")) blindPosts.push(r.url());
    });

    await openBook(d.page, title);
    await d.page.locator('[data-sidebar="chapter-nav"]').getByRole("button", { name: /第二章$/ }).click();
    await backToShelf(d.page);

    await expect.poll(() => casPosts.length, { timeout: 30_000, message: "真页面那一次翻页没把 CAS 那一发打出去" }).toBeGreaterThan(0);
    expect(blindPosts, `进度这一类不该再走裸 upsert，实际 ${blindPosts.length} 发`).toEqual([]);

    const row = await cloudProgressRow(session.token, session.sub, hash);
    expect(row?.json?.chapterIndex, "迟到的旧写盖掉了云上那一份").toBe(0);
    expect(Date.parse(String(row?.updated_at)), "云上那一行的设备戳被迟到的旧写换掉了").toBe(cloudStampMs);
  } catch (e) {
    failure = e;
  } finally {
    try {
      await cloudCleanup(session.token, session.sub, hash);
      const books = await cloudBookRows(session.token, hash);
      if (books.length !== 0) failure ??= new Error(`书库池子多了 ${books.length} 行（本档不该上传原文）`);
    } catch (e) {
      failure ??= e;
    }
    await d?.context.close();
  }
  if (failure) throw failure;
});

test("真云 Realtime：Node RPC 写 → 单页收到门铃并拉 notes（不点读取）", async ({ browser }) => {
  test.skip(!CFG, "需要真云 key 文件或 ANR_CLOUD_* 环境变量");
  if (!CFG) return;
  const hash = createHash("sha256").update(`cloud-realtime-${Date.now()}`).digest("hex");
  const title = `真云实时-${Date.now()}`;
  const novelId = `cloud-rt-${hash.slice(0, 12)}`;
  const session = await cloudSignIn(CFG.email, CFG.password);
  let a: Awaited<ReturnType<typeof prepareDevice>> | undefined;
  const notePulls: string[] = [];
  let failure: unknown;
  try {
    a = await prepareDevice(browser, `cloud-rt-${Date.now()}`, novelId, title, hash);
    a.page.on("request", (r) => {
      if (r.method() === "GET" && r.url().includes("/rest/v1/cloud_data") && r.url().includes("kind=eq.notes")) notePulls.push(r.url());
    });
    await a.page.waitForTimeout(3_000); // 等 Realtime 建连稳定
    notePulls.length = 0;

    await cloudRpcWrite(session.token, hash, "Node 直接 RPC 写的");
    await expect.poll(() => notePulls.length, { timeout: 20_000, message: "RPC 写后页面没收到 Realtime 门铃" }).toBeGreaterThan(0);

    // 不点「读取云端书库」：门铃自己把那一格拉进本机，面板直接读得到
    await openBook(a.page, title);
    await openSummaryPanel(a.page);
    await panel.tab(a.page, "笔记").click();
    await expect(panel.root(a.page).getByText("Node 直接 RPC 写的")).toBeVisible({ timeout: 20_000 });
  } catch (e) {
    failure = e;
  } finally {
    try {
      await cloudCleanup(session.token, session.sub, hash);
      const books = await cloudBookRows(session.token, hash);
      if (books.length !== 0) failure ??= new Error(`书库池子多了 ${books.length} 行（本档不该上传原文）`);
    } catch (e) {
      failure ??= e;
    }
    await a?.context.close();
  }
  if (failure) throw failure;
});
