/**
 * `server/admin.js` 的运营面判据。
 *
 * 这一只文件原先只有 26.8% 语句／8.5% 分支：除了删用户那一发，其余路由
 * （盘点、小说、设置、镜像、备份、token）没有任何单测。这里用真 express + 真 SQLite
 * 文件库 + 临时数据目录逐条打 HTTP，**不碰**仓库里的 server/data。
 *
 * 明确不测：`restoreBackup` 的成功路径——它会在 500ms 后 `process.exit(0)`，
 * 在测试进程里跑等于把 Vitest worker 杀掉；恢复成功那一格由 server-restore 子进程台架覆盖。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-admin-routes-"));
process.env.NOVEL_READER_DATA_DIR = dataDir;
process.env.NOVEL_READER_DB_PATH = path.join(dataDir, "novels.db");
process.env.NOVEL_READER_ADMIN_TOKEN_FILE = path.join(dataDir, ".admin_token");

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const { mountAdminRoutes } = await import("../../../server/admin.js");

const adminToken = fs.readFileSync(path.join(dataDir, ".admin_token"), "utf-8").trim();
const realFetch = (globalThis as unknown as { __nodeFetch: typeof fetch }).__nodeFetch;
const backupDir = path.join(dataDir, "backups");

let server: import("node:http").Server;
let base = "";
let backupConfigChanged = 0;

type Reply = { status: number; json: unknown };
async function call(
  p: string,
  init: { method?: string; body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.token !== null) headers.Authorization = `Bearer ${init.token ?? adminToken}`;
  const res = await realFetch(`${base}${p}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 就保留原文，判红时看得见 */
  }
  return { status: res.status, json };
}

function seedNovel(id: string, contentHash: string | null) {
  db.insertNovel({
    id,
    title: `书 ${id}`,
    author: "作者",
    fileName: `${id}.txt`,
    fileFormat: "txt",
    totalChars: 100,
    chapterCount: 2,
    contentHash,
    createdAt: 1,
    updatedAt: 10,
  });
  db.insertChapters([
    { id: `${id}-c0`, novelId: id, index: 0, title: "第一章", content: "正文一", startOffset: 0, endOffset: 3 },
    { id: `${id}-c1`, novelId: id, index: 1, title: "第二章", content: "正文二", startOffset: 3, endOffset: 6 },
  ]);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  mountAdminRoutes(app, { onBackupConfigChanged: () => { backupConfigChanged += 1; } });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.db.close();
  } catch {
    /* 已关 */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  db.db.exec(
    "DELETE FROM rag_indices; DELETE FROM chapters; DELETE FROM user_novels; DELETE FROM reading_progress;" +
      " DELETE FROM summaries; DELETE FROM notes; DELETE FROM maps; DELETE FROM graphs; DELETE FROM user_settings;" +
      " DELETE FROM novels; DELETE FROM users;",
  );
  fs.rmSync(backupDir, { recursive: true, force: true });
  for (const f of ["rag-config.json", "backup-config.json"]) {
    fs.rmSync(path.join(dataDir, f), { force: true });
  }
  backupConfigChanged = 0;
});

describe("鉴权与盘点", () => {
  it("没有 token／错 token／非 Bearer 一律 403，一个字节的运营数据都不回", async () => {
    expect(await call("/api/admin/stats", { token: null })).toMatchObject({ status: 403 });
    expect(await call("/api/admin/stats", { token: "wrong" })).toMatchObject({
      status: 403,
      json: { error: "无效 token" },
    });
    expect((await call("/api/admin/stats", { token: null, headers: { Authorization: "Basic abc" } })).status).toBe(403);
  });

  it("高危运营端点逐路由都要 403：无 token 与错 token 都不许进处理器", async () => {
    const routes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/api/admin/users" },
      { method: "DELETE", path: "/api/admin/users/ghost" },
      { method: "GET", path: "/api/admin/novels" },
      { method: "GET", path: "/api/admin/novels/stats" },
      { method: "DELETE", path: "/api/admin/novels/n1" },
      { method: "DELETE", path: "/api/admin/novels/n1/rag/Xenova%2Fbge-small-zh-v1.5" },
      { method: "GET", path: "/api/admin/settings" },
      { method: "PUT", path: "/api/admin/settings/timeout", body: { perChunkMs: 100 } },
      { method: "GET", path: "/api/admin/settings/mirror" },
      { method: "PUT", path: "/api/admin/settings/mirror", body: { mirrorHost: "https://huggingface.co/" } },
      { method: "GET", path: "/api/admin/backups" },
      { method: "GET", path: "/api/admin/backups/config" },
      { method: "PUT", path: "/api/admin/backups/config", body: { maxCount: 3 } },
      { method: "POST", path: "/api/admin/backups/create" },
      { method: "POST", path: "/api/admin/backups/x.db/restore" },
      { method: "DELETE", path: "/api/admin/backups/x.db" },
      { method: "POST", path: "/api/admin/backups/clean" },
      { method: "GET", path: "/api/admin/token" },
    ];
    for (const r of routes) {
      const no = await call(r.path, { method: r.method, body: r.body, token: null });
      expect(no.status, `${r.method} ${r.path} 无 token`).toBe(403);
      const bad = await call(r.path, { method: r.method, body: r.body, token: "wrong" });
      expect(bad.status, `${r.method} ${r.path} 错 token`).toBe(403);
    }
  });

  it("stats 数的是当前这只库；users 带在线状态与设备名单", async () => {
    db.createUser("adm-a");
    db.createUser("adm-b");
    const tok = handler.createSession("adm-a");
    handler.register("adm-a", "device-a", tok);

    const stats = await call("/api/admin/stats");
    expect(stats).toMatchObject({ status: 200 });
    expect(stats.json).toMatchObject({ userCount: 2, novelCount: 0, summaryCount: 0, mapCount: 0, graphCount: 0 });
    expect((stats.json as { dbSize: number }).dbSize).toBeGreaterThan(0);

    const users = await call("/api/admin/users");
    expect(users).toMatchObject({ status: 200 });
    const a = (users.json as Array<Record<string, unknown>>).find((u) => u.username === "adm-a");
    expect(a).toMatchObject({ online: true });
    expect(a?.devices).toContain("device-a");
    const b = (users.json as Array<Record<string, unknown>>).find((u) => u.username === "adm-b");
    expect(b).toMatchObject({ online: false, devices: [] });
  });
});

describe("小说与索引", () => {
  it("列表带 joinCount / ragIndices；盘点能数出几本没指纹；删索引与删书都真的落库", async () => {
    seedNovel("n1", "a".repeat(64));
    seedNovel("n2", null);
    db.db.prepare("INSERT INTO user_novels (username, novel_id, added_at) VALUES ('u1', 'n1', 1)").run();
    db.db
      .prepare("INSERT INTO rag_indices (novel_id, engine, status, chunk_count, dim) VALUES ('n1', 'Xenova/bge-small-zh-v1.5', 'ready', 7, 512)")
      .run();

    const list = await call("/api/admin/novels");
    expect(list.status).toBe(200);
    const rows = list.json as Array<Record<string, unknown>>;
    const n1 = rows.find((r) => r.id === "n1");
    expect(n1).toMatchObject({ title: "书 n1", joinCount: 1, contentHash: "a".repeat(64) });
    expect((n1?.ragIndices as Array<Record<string, unknown>>)[0]).toMatchObject({
      engine: "Xenova/bge-small-zh-v1.5",
      status: "ready",
      chunkCount: 7,
      dim: 512,
    });

    const stats = await call("/api/admin/novels/stats");
    expect(stats.json).toEqual({ total: 2, noHash: 1 });

    const delIndex = await call("/api/admin/novels/n1/rag/Xenova%2Fbge-small-zh-v1.5", { method: "DELETE" });
    expect(delIndex).toEqual({ status: 200, json: { ok: true } });
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM rag_indices WHERE novel_id='n1'").get()).toEqual({ n: 0 });

    const delNovel = await call("/api/admin/novels/n1", { method: "DELETE" });
    expect(delNovel).toEqual({ status: 200, json: { ok: true } });
    expect(db.getNovel("n1")).toBeFalsy();
    expect(db.getNovel("n2")).toBeTruthy();
  });
});

describe("设置与镜像", () => {
  it("timeout 缺参数 400、合法值被夹紧；镜像只认两只白名单，坏配置回默认", async () => {
    const missing = await call("/api/admin/settings/timeout", { method: "PUT", body: {} });
    expect(missing).toMatchObject({ status: 400 });
    const clamped = await call("/api/admin/settings/timeout", { method: "PUT", body: { perChunkMs: 1 } });
    expect(clamped).toEqual({ status: 200, json: { ok: true, perChunkMs: 50 } });
    expect(await call("/api/admin/settings")).toMatchObject({ status: 200 });

    const def = await call("/api/admin/settings/mirror");
    expect(def.json).toMatchObject({
      mirrorHost: "https://hf-mirror.com/",
      options: { huggingface: "https://huggingface.co/", "hf-mirror": "https://hf-mirror.com/" },
    });

    const bad = await call("/api/admin/settings/mirror", { method: "PUT", body: { mirrorHost: "https://evil.example/" } });
    expect(bad).toMatchObject({ status: 400 });
    const ok = await call("/api/admin/settings/mirror", {
      method: "PUT",
      body: { mirrorHost: "https://huggingface.co/" },
    });
    expect(ok).toMatchObject({ status: 200 });
    expect((await call("/api/admin/settings/mirror")).json).toMatchObject({ mirrorHost: "https://huggingface.co/" });

    fs.writeFileSync(path.join(dataDir, "rag-config.json"), "{not json", "utf-8");
    expect((await call("/api/admin/settings/mirror")).json).toMatchObject({ mirrorHost: "https://hf-mirror.com/" });
  });
});

describe("备份与 token", () => {
  it("配置读写夹紧并触发重排定时器；创建/列表/删除/清理都落盘", async () => {
    expect(await call("/api/admin/backups/config")).toMatchObject({
      status: 200,
      json: { maxCount: 5, retainDays: 7, intervalHours: 24 },
    });
    const saved = await call("/api/admin/backups/config", {
      method: "PUT",
      body: { maxCount: 999, retainDays: 0, intervalHours: 0 },
    });
    expect(saved).toMatchObject({ status: 200, json: { ok: true, config: { maxCount: 50, retainDays: 7, intervalHours: 24 } } });
    expect(backupConfigChanged).toBe(1);

    expect(await call("/api/admin/backups")).toMatchObject({ status: 200, json: { backups: [], totalSize: 0 } });
    const created = await call("/api/admin/backups/create", { method: "POST" });
    expect(created.status).toBe(200);
    const backupPath = (created.json as { backupPath: string }).backupPath;
    const filename = path.basename(backupPath);
    expect(fs.existsSync(backupPath)).toBe(true);

    const listed = await call("/api/admin/backups");
    expect((listed.json as { backups: Array<{ filename: string }> }).backups.map((b) => b.filename)).toContain(filename);
    expect((await call(`/api/admin/backups/${encodeURIComponent(filename)}`, { method: "DELETE" })).status).toBe(200);
    expect(fs.existsSync(backupPath)).toBe(false);

    fs.writeFileSync(path.join(backupDir, "manual.db"), "not a db", "utf-8");
    expect((await call("/api/admin/backups/clean", { method: "POST" })).status).toBe(200);

    expect((await call("/api/admin/backups/bad.txt", { method: "DELETE" })).status).toBe(400);
    expect((await call("/api/admin/backups/nope.db", { method: "DELETE" })).status).toBe(400);
    expect((await call("/api/admin/backups/bad.txt/restore", { method: "POST" })).status).toBe(400);
    expect((await call("/api/admin/backups/nope.db/restore", { method: "POST" })).status).toBe(400);
  });

  it("token 端点把当前这把原样交回（管理页刷新用）", async () => {
    const r = await call("/api/admin/token");
    expect(r).toEqual({ status: 200, json: { token: adminToken } });
  });
});
