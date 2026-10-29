/**
 * `server/routes/sync.js`、`version.js` 与两个 barrel 的路由级判据。
 * 真 Express + 真内存 SQLite；把注册/心跳/push 的鉴权与几种红（kicked、session_expired）
 * 主路径、以及版本端点逐条打出来。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import fs from "node:fs";
import path from "node:path";

process.env.NOVEL_READER_DB_PATH = ":memory:";

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const { default: syncRouter } = await import("../../../server/routes/sync.js");
// @ts-expect-error - 同上
const { default: versionRouter } = await import("../../../server/routes/version.js");
// @ts-expect-error - 同上
const middleware = await import("../../../server/middleware/index.js");

const realFetch = (globalThis as unknown as { __nodeFetch: typeof fetch }).__nodeFetch;
let server: import("node:http").Server;
let base = "";

async function api(p: string, init: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = init.body === undefined ? {} : { "Content-Type": "application/json" };
  const res = await realFetch(`${base}${p}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* 原文 */ }
  return { status: res.status, json };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use("/api/sync", syncRouter);
  versionRouter(app);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.db.exec(
    "DELETE FROM user_novels; DELETE FROM reading_progress; DELETE FROM summaries; DELETE FROM notes;" +
      " DELETE FROM maps; DELETE FROM graphs; DELETE FROM user_settings; DELETE FROM users;",
  );
});

describe("check-user 与 register", () => {
  it("check-user：短名 400；存在/在线/设备数；未知 exists=false", async () => {
    expect((await api("/api/sync/check-user/a")).status).toBe(400);
    const name = `alice-${Date.now()}`;
    const reg = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d1" } });
    expect(reg.status).toBe(200);
    const check = await api(`/api/sync/check-user/${encodeURIComponent(name)}`);
    expect(check.status).toBe(200);
    expect(check.json).toMatchObject({ exists: true, online: true, deviceCount: 1 });
    expect(await api("/api/sync/check-user/no-such-user")).toMatchObject({ status: 200, json: { exists: false } });
  });

  it("register：缺名/短名/控制字符/模式冲突/成功创建与加入", async () => {
    expect((await api("/api/sync/register", { method: "POST", body: {} })).status).toBe(400);
    expect((await api("/api/sync/register", { method: "POST", body: { username: "a" } })).status).toBe(400);
    expect((await api("/api/sync/register", { method: "POST", body: { username: "a\u0001b" } })).status).toBe(400);
    const name = `bob-${Date.now()}`;
    expect((await api("/api/sync/register", { method: "POST", body: { username: name, mode: "join", clientId: "d1" } })).status).toBe(404);
    const created = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d1" } });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ isNew: true, activeCount: 1 });
    expect((created.json as { token: string }).token).toBeTruthy();
    expect((await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d2" } })).status).toBe(409);
    const joined = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "join", clientId: "d2" } });
    expect(joined.status).toBe(200);
    expect(joined.json).toMatchObject({ isNew: false });
  });
});

describe("heartbeat 的三种红与正常", () => {
  it("缺字段 400；被顶替 403 kicked；未知设备缺 token 401；未知设备带有效 token 200", async () => {
    expect((await api("/api/sync/heartbeat", { method: "POST", body: {} })).status).toBe(400);
    const name = `hb-${Date.now()}`;
    const t1 = handler.createSession(name);
    handler.register(name, "d1", t1);
    const t2 = handler.createSession(name);
    handler.register(name, "d2", t2); // 顶掉 d1
    const kicked = await api("/api/sync/heartbeat", { method: "POST", body: { username: name, clientId: "d1", token: t1 } });
    expect(kicked).toMatchObject({ status: 403, json: { kicked: true } });

    expect(
      (await api("/api/sync/heartbeat", { method: "POST", body: { username: name, clientId: "unknown" } })).status,
    ).toBe(401);
    const tokened = await api("/api/sync/heartbeat", {
      method: "POST",
      body: { username: name, clientId: "unknown", token: t2 },
    });
    expect(tokened).toMatchObject({ status: 200, json: { activeCount: 1 } });
  });

  it("有效设备心跳 200；session_expired 由被清掉的 token 触发", async () => {
    const name = `hb2-${Date.now()}`;
    const t = handler.createSession(name);
    handler.register(name, "d1", t);
    expect(
      (await api("/api/sync/heartbeat", { method: "POST", body: { username: name, clientId: "d1", token: t } })).status,
    ).toBe(200);
    handler.removeSession(t);
    const expired = await api("/api/sync/heartbeat", { method: "POST", body: { username: name, clientId: "d1", token: t } });
    // 过期必须走那一支明确的 401＋session_expired：客户端靠这两个字决定"无感重注册"，
    // 200 会让它以为还活着；别的 401 文案会被当成"被踢"而登出（前端两条路分得开）。
    expect(expired.status).toBe(401);
    expect(expired.json).toMatchObject({ error: "session_expired" });
  });
});

describe("push、disconnect、版本与 barrel", () => {
  it("push：缺字段/缺 token/错 token/用户不匹配/kicked；无 changes 回 data", async () => {
    const name = `push-${Date.now()}`;
    const t = handler.createSession(name);
    handler.register(name, "d1", t);
    expect((await api("/api/sync/push", { method: "POST", body: {} })).status).toBe(400);
    expect((await api("/api/sync/push", { method: "POST", body: { username: name, clientId: "d1" } })).status).toBe(401);
    expect((await api("/api/sync/push", { method: "POST", body: { username: name, clientId: "d1", token: "bad" } })).status).toBe(401);
    expect((await api("/api/sync/push", { method: "POST", body: { username: "other", clientId: "d1", token: t } })).status).toBe(403);
    // 不走第二次 register（它会把 t 这个会话删掉，红会变成 401）；直接模拟"活跃设备已被换掉"
    db.setSetting(name, "active_device", "d2");
    expect((await api("/api/sync/push", { method: "POST", body: { username: name, clientId: "d1", token: t } })).status).toBe(403);

    handler.register(name, "d3", t);
    const ok = await api("/api/sync/push", { method: "POST", body: { username: name, clientId: "d3", token: t, lastSyncTime: 0 } });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ merged: false });
    expect((ok.json as { data: unknown }).data).toBeTruthy();
  });

  // 第八轮 P1#5：认亲（同字节书被另一台以不同 id 上传，本机改挂 serverId）后，同一条
  // 摘要/笔记带着新 novelId 推上来——服务端 ON CONFLICT(id) 不回写 novel_id 的话，
  // 行永远挂在旧 id（可能已删）名下，别的设备按新书拉永远拉不到，行在库但不可见。
  it("认亲后同一条摘要改挂新书 ⇒ 服务端行的 novel_id 跟着回写", async () => {
    const name = `rekey-${Date.now()}`;
    db.insertNovel({ id: "rekey-a", title: "旧上传", author: "", fileName: "a.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1 });
    db.insertNovel({ id: "rekey-b", title: "新认亲", author: "", fileName: "a.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 2 });
    const reg = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d1" } });
    const t = (reg.json as { token: string }).token;
    const base = { id: "s-rekey-1", chapterId: "ch-1", chapterTitle: "第一章", content: "正文", tokensUsed: 1, createdAt: 1, type: "chapter", deleted: 0 };
    const push = (novelId: string, updatedAt: number) => api("/api/sync/push", {
      method: "POST",
      body: { username: name, clientId: "d1", token: t, lastSyncTime: 0, changes: { summaries: [{ ...base, novelId, updatedAt }] } },
    });

    await push("rekey-a", 100);
    expect(db.db.prepare("SELECT novel_id FROM summaries WHERE id='s-rekey-1'").get().novel_id).toBe("rekey-a");

    await push("rekey-b", 200);
    const row = db.db.prepare("SELECT novel_id, updated_at FROM summaries WHERE id='s-rekey-1'").get();
    expect(row.novel_id, "认亲后的编辑必须把服务端行搬到新书上").toBe("rekey-b");
    expect(row.updated_at).toBe(200);
  });

  // 第八轮 P2：lastOpened 无 LWW——旧设备每轮推整张 lastOpened、服务端无条件覆盖，
  // 全设备的「最近打开」被拉回旧值。取 max：更新的照收，更旧的不许盖回。
  it("lastOpened 取 max：更旧的下发不许把行拉回去，更新的照收", async () => {
    const name = `lo-${Date.now()}`;
    db.insertNovel({ id: "lo-n1", title: "排序那本", author: "", fileName: "a.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: 1, updatedAt: 1 });
    const reg = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d1" } });
    const t = (reg.json as { token: string }).token;
    db.saveProgress(name, "lo-n1", "ch-1", 0, Date.now());
    const before = (db.db.prepare("SELECT last_opened FROM reading_progress WHERE username=? AND novel_id=?").get(name, "lo-n1") as { last_opened: number }).last_opened;
    const push = (openedAt: number) => api("/api/sync/push", { method: "POST", body: { username: name, clientId: "d1", token: t, lastSyncTime: 0, changes: { progress: { lastOpened: { "lo-n1": openedAt } } } } });

    await push(before - 60_000);
    const afterOld = (db.db.prepare("SELECT last_opened FROM reading_progress WHERE username=? AND novel_id=?").get(name, "lo-n1") as { last_opened: number }).last_opened;
    expect(afterOld, "旧设备每轮把它拉回旧值＝全设备「最近打开」排序回退").toBe(before);

    await push(before + 60_000);
    const afterNew = (db.db.prepare("SELECT last_opened FROM reading_progress WHERE username=? AND novel_id=?").get(name, "lo-n1") as { last_opened: number }).last_opened;
    expect(afterNew, "更新的值照收（不许 max 变成只写不进）").toBe(before + 60_000);
  });

  it("对照臂：认亲后的笔记同样回写 novel_id；旧时间戳不许盖回", async () => {
    const name = `rekey-note-${Date.now()}`;
    db.insertNovel({ id: "rekey-na", title: "旧上传", author: "", fileName: "a.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1 });
    db.insertNovel({ id: "rekey-nb", title: "新认亲", author: "", fileName: "a.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 2 });
    const reg = await api("/api/sync/register", { method: "POST", body: { username: name, mode: "create", clientId: "d1" } });
    const t = (reg.json as { token: string }).token;
    const base = { id: "n-rekey-1", chapterId: "ch-1", chapterTitle: "第一章", content: "笔记", source: "manual", sourceLabel: "手动", createdAt: 1, deleted: 0 };
    const push = (novelId: string, updatedAt: number) => api("/api/sync/push", {
      method: "POST",
      body: { username: name, clientId: "d1", token: t, lastSyncTime: 0, changes: { notes: [{ ...base, novelId, updatedAt }] } },
    });

    await push("rekey-na", 100);
    await push("rekey-nb", 200);
    const row = db.db.prepare("SELECT novel_id, updated_at FROM notes WHERE id='n-rekey-1'").get();
    expect(row.novel_id).toBe("rekey-nb");
    expect(row.updated_at).toBe(200);
    // LWW：更旧的编辑不许把行搬回去
    await push("rekey-na", 50);
    expect(db.db.prepare("SELECT novel_id FROM notes WHERE id='n-rekey-1'").get().novel_id, "旧时间戳不许盖回").toBe("rekey-nb");
  });

  it("disconnect：缺字段 400／坏 token 401／成功 200；status 200", async () => {
    const name = `dc-${Date.now()}`;
    const t = handler.createSession(name);
    handler.register(name, "d1", t);
    expect((await api("/api/sync/disconnect", { method: "POST", body: {} })).status).toBe(400);
    expect((await api("/api/sync/disconnect", { method: "POST", body: { username: name, clientId: "d1", token: "bad" } })).status).toBe(401);
    expect((await api("/api/sync/disconnect", { method: "POST", body: { username: name, clientId: "d1", token: t } })).status).toBe(200);
    expect(handler.validateSession(t)).toBeNull();
    expect((await api("/api/sync/status")).json).toEqual({ ok: true });
  });

  it("version 端点回 package.json 的版本；middleware barrel 的导出齐全", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8"));
    expect(await api("/api/version")).toMatchObject({ status: 200, json: { version: pkg.version } });
    expect(typeof middleware.requireAuth).toBe("function");
    expect(typeof middleware.optionalAuth).toBe("function");
    expect(typeof middleware.authNovel).toBe("function");
    expect(typeof middleware.rateLimit).toBe("function");
  });
});
