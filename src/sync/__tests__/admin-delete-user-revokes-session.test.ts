/**
 * A3：admin 删用户必须连内存会话一起撤。
 *
 * 只删库行时，`sessions`/`knownDevices` 还在内存里：旧 token 最长还能活 24h；
 * 而 `active_device` 随 user_settings 删除后，`isActive` 会回退到 knownDevices
 * 并继续放行——等于"删了个寂寞"。这条判据走真实 admin 路由，不绕过接线。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.NOVEL_READER_DB_PATH = ":memory:";
const tokenFile = path.join(os.tmpdir(), `anr-admin-revoke-${process.pid}-${Date.now()}.token`);
process.env.NOVEL_READER_ADMIN_TOKEN_FILE = tokenFile;

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const { mountAdminRoutes } = await import("../../../server/admin.js");
const adminToken = fs.readFileSync(tokenFile, "utf-8").trim();
// 全局 setup 把 fetch 换成"未 mock 就抛"的桩；这条判据要打真 socket
const realFetch = (globalThis as unknown as { __nodeFetch: typeof fetch }).__nodeFetch;

let server: import("node:http").Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  mountAdminRoutes(app);
  // 第八轮：交互点判据（删号×在线设备）要打 /api/sync/register 的 join 404 臂
  // @ts-expect-error - 后端 JS 模块无类型声明（同文件头三只 import 的同一先例）
  const { default: syncRouter } = await import("../../../server/routes/sync.js");
  app.use("/api/sync", syncRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tokenFile, { force: true });
});

describe("A3｜admin 删用户撤销会话", () => {
  it("删完旧 token 立即失效、设备名单清空；旁观者不受影响", async () => {
    const stamp = Date.now();
    const victim = `victim-${stamp}`;
    const bystander = `bystander-${stamp}`;
    db.createUser(victim);
    db.createUser(bystander);
    const victimToken = handler.createSession(victim);
    const bystanderToken = handler.createSession(bystander);
    handler.register(victim, "dev-victim", victimToken);
    handler.register(bystander, "dev-bystander", bystanderToken);
    expect(handler.validateSession(victimToken)).toBe(victim);

    const res = await realFetch(`${base}/api/admin/users/${victim}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });

    expect(res.status).toBe(200);
    expect(handler.validateSession(victimToken), "删号后旧 token 仍在用＝会话没撤").toBeNull();
    expect(handler.getUserDevices(victim), "设备名单也得清，否则 isActive 回退后还放行").toEqual([]);
    // 对照臂：只撤被删的那个人
    expect(handler.validateSession(bystanderToken)).toBe(bystander);
    expect(handler.getUserDevices(bystander)).toContain("dev-bystander");
  });

  it("重复删除/删不存在的人不抛 500", async () => {
    const res = await realFetch(`${base}/api/admin/users/no-such-user-${Date.now()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
  });

  // 第八轮交互点：删号×在线设备——服务端这半边（配合客户端 P1#3 的「自愈只 join」）：
  // 删号后 join 必须 404（客户端据此登出），不存在"join 不 404 / create 能重建"的缝。
  it("删号后 join 404（在线设备自愈路径拿不到重建的缝）", async () => {
    const stamp = Date.now();
    const victim = `rejoin-${stamp}`;
    db.createUser(victim);
    const t = handler.createSession(victim);
    handler.register(victim, "dev-1", t);

    await realFetch(`${base}/api/admin/users/${victim}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${adminToken}` },
    });

    const join = await realFetch(`${base}/api/sync/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: victim, mode: "join", clientId: "dev-1" }),
    });
    expect(join.status, "join 404＝客户端自愈路径登出，账号无从重建").toBe(404);
    expect(db.userExists(victim), "users 行必须仍是删干净的状态").toBe(false);
  });
});
