/**
 * `server/routes/novels.js` 的路由级判据（真 Express + 真 SQLite）。
 * 这一只文件原先在覆盖 allowlist 里只靠探针/e2e；这里把鉴权门、404、fill-once 指纹、
 * 上传/加入/退出的主路径与错误分支逐条打出来。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";

process.env.NOVEL_READER_DB_PATH = ":memory:";

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const { default: novelsRouter } = await import("../../../server/routes/novels.js");

const realFetch = (globalThis as unknown as { __nodeFetch: typeof fetch }).__nodeFetch;
let server: import("node:http").Server;
let base = "";
const TOKEN = handler.createSession("alice");

function seedNovel(id = "n1", hash: string | null = "a".repeat(64)) {
  db.insertNovel({
    id, title: "路由测试那本", author: "作者", fileName: "a.txt", fileFormat: "txt",
    totalChars: 10, chapterCount: 2, contentHash: hash, createdAt: 1, updatedAt: 1,
  });
  db.insertChapters([
    { id: `${id}-ch0`, novelId: id, index: 0, title: "第一章", content: "正文一", startOffset: 0, endOffset: 3 },
    { id: `${id}-ch1`, novelId: id, index: 1, title: "第二章", content: "正文二", startOffset: 3, endOffset: 6 },
  ]);
}

async function api(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.token !== null) headers.Authorization = `Bearer ${init.token ?? TOKEN}`;
  const res = await realFetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* 原文 */ }
  return { status: res.status, json, text };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use("/api/novels", novelsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  handler.removeSession(TOKEN);
});

beforeEach(() => {
  db.db.exec(
    "DELETE FROM user_novels; DELETE FROM chapters; DELETE FROM novels; DELETE FROM users;",
  );
  db.createUser("alice");
});

describe("清单、元数据与章节", () => {
  it("无 token 只回书库清单；带 token 才带 joined", async () => {
    seedNovel();
    const anon = await api("/api/novels", { token: null });
    expect(anon.status).toBe(200);
    expect((anon.json as Array<Record<string, unknown>>)[0]).not.toHaveProperty("joined");

    db.joinNovel("alice", "n1");
    const mine = await api("/api/novels");
    expect(mine.status).toBe(200);
    expect((mine.json as Array<Record<string, unknown>>)[0]).toMatchObject({ id: "n1", joined: true });
  });

  it("元数据 404；章节 401/404/成功；单章索引越界 404", async () => {
    seedNovel();
    expect((await api("/api/novels/nope", { token: null })).status).toBe(404);
    const meta = await api("/api/novels/n1", { token: null });
    expect(meta.status).toBe(200);
    expect((meta.json as { chapters: unknown[] }).chapters).toHaveLength(2);

    expect((await api("/api/novels/n1/chapters", { token: null })).status).toBe(401);
    expect((await api("/api/novels/nope/chapters")).status).toBe(404);
    const all = await api("/api/novels/n1/chapters");
    expect(all.status).toBe(200);
    expect((all.json as Array<{ content: string }>)[0].content).toBe("正文一");

    expect((await api("/api/novels/n1/chapters/0", { token: null })).status).toBe(401);
    expect((await api("/api/novels/n1/chapters/9")).status).toBe(404);
    const ch = await api("/api/novels/n1/chapters/1");
    expect(ch.status).toBe(200);
    expect(ch.json).toMatchObject({ title: "第二章", content: "正文二" });
  });
});

describe("上传、补指纹、加入与退出", () => {
  it("上传：401／缺字段 400／成功落库；脏指纹落 NULL 且回 hashDropped", async () => {
    expect((await api("/api/novels", { method: "POST", body: {}, token: null })).status).toBe(401);
    expect((await api("/api/novels", { method: "POST", body: {} })).status).toBe(400);

    const ok = await api("/api/novels", {
      method: "POST",
      body: {
        novel: { id: "up1", title: "上传那本", contentHash: "b".repeat(64) },
        chapters: [{ index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, novelId: "up1" });
    expect(db.getNovel("up1")).toMatchObject({ title: "上传那本", contentHash: "b".repeat(64) });
    expect(db.getAllChapters("up1")).toHaveLength(1);

    const dirty = await api("/api/novels", {
      method: "POST",
      body: {
        novel: { id: "up2", title: "脏指纹", contentHash: "BAD" },
        chapters: [{ index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
      },
    });
    expect(dirty.json).toMatchObject({ ok: true, novelId: "up2", hashDropped: true });
    expect(db.getNovel("up2").contentHash).toBeFalsy();
  });

  it("补指纹：401／坏形状 400／未知 404／fill-once 第二次 changed=false", async () => {
    seedNovel("n1", null);
    expect((await api("/api/novels/n1/hash", { method: "PATCH", body: {}, token: null })).status).toBe(401);
    expect((await api("/api/novels/n1/hash", { method: "PATCH", body: { contentHash: "bad" } })).status).toBe(400);
    expect((await api("/api/novels/nope/hash", { method: "PATCH", body: { contentHash: "c".repeat(64) } })).status).toBe(404);
    expect((await api("/api/novels/n1/hash", { method: "PATCH", body: { contentHash: "c".repeat(64) } })).json).toMatchObject({ ok: true, changed: true });
    expect((await api("/api/novels/n1/hash", { method: "PATCH", body: { contentHash: "d".repeat(64) } })).json).toMatchObject({ ok: true, changed: false });
    expect(db.getNovel("n1").contentHash).toBe("c".repeat(64));
  });

  it("加入／退出：鉴权门、未知 id 404、成功与幂等", async () => {
    seedNovel("n1");
    expect((await api("/api/novels/n1/join", { method: "POST", token: null })).status).toBe(401);
    expect((await api("/api/novels/nope/join", { method: "POST" })).status).toBe(404);
    expect((await api("/api/novels/n1/join", { method: "POST" })).json).toEqual({ ok: true });
    expect(db.listNovelsWithUserStatus("alice").find((n: { id: string }) => n.id === "n1")).toMatchObject({ joined: true });
    expect((await api("/api/novels/n1/join", { method: "POST" })).json).toEqual({ ok: true });

    expect((await api("/api/novels/n1/leave", { method: "POST", token: null })).status).toBe(401);
    expect((await api("/api/novels/n1/leave", { method: "POST" })).json).toEqual({ ok: true });
    expect(db.listNovelsWithUserStatus("alice").find((n: { id: string }) => n.id === "n1")).toMatchObject({ joined: false });
  });

  // 第八轮 P1：账号级删除（leave）必须留墓碑——否则设备 B 本机还有副本且未 retired 时，
  // 见 joined=false 即自动 join，H9 再把四表推回，A 那次「对整个账号生效」的删除被撤销。
  it("leave 留墓碑：另一台的自动 join 被拒（410），显式 rejoin 才回来", async () => {
    seedNovel("n1");
    await api("/api/novels/n1/join", { method: "POST" });
    await api("/api/novels/n1/leave", { method: "POST" });

    const blocked = await api("/api/novels/n1/join", { method: "POST" });
    expect(blocked.status, "账号级删除不许被本机还有副本的另一台自动 join 撤销").toBe(410);
    expect(db.listNovelsWithUserStatus("alice").find((n: { id: string }) => n.id === "n1")).toMatchObject({ joined: false });

    // 显式 rejoin（导入/书库手动加入那两条腿才带）摘掉墓碑
    const rejoined = await api("/api/novels/n1/join", { method: "POST", body: { rejoin: true } });
    expect(rejoined.status).toBe(200);
    expect(db.listNovelsWithUserStatus("alice").find((n: { id: string }) => n.id === "n1")).toMatchObject({ joined: true });
    // 摘掉墓碑之后恢复普通 join 幂等
    expect((await api("/api/novels/n1/join", { method: "POST" })).json).toEqual({ ok: true });
  });
});
