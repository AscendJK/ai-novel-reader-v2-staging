/**
 * server/middleware/auth.js（覆盖率基线 0% → 补测）：
 * 后端全部受保护路由共用的那道闸——requireAuth / optionalAuth / getSessionUsername /
 * authNovel（deprecated）。钉的是会话在/不在/Bearer 形状不对这三形的分支行为。
 */
import { describe, it, expect } from "vitest";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const auth = await import("../../../server/middleware/auth.js");

function makeRes() {
  const res = {
    statusCode: 0,
    body: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  return res;
}

describe("getSessionUsername", () => {
  it("无 Authorization 头 ⇒ null", () => {
    expect(auth.getSessionUsername({ headers: {} })).toBeNull();
  });

  it("Bearer 但 token 不在会话里 ⇒ null", () => {
    expect(auth.getSessionUsername({ headers: { authorization: "Bearer no-such-token" } })).toBeNull();
  });

  it("非 Bearer 形状（Basic）⇒ null", () => {
    expect(auth.getSessionUsername({ headers: { authorization: "Basic dXNlcg==" } })).toBeNull();
  });

  it("有效会话 token ⇒ 返回用户名", () => {
    const username = `auth-u-${Date.now()}`;
    const token = handler.createSession(username);
    expect(auth.getSessionUsername({ headers: { authorization: `Bearer ${token}` } })).toBe(username);
  });
});

describe("requireAuth", () => {
  it("没登录 ⇒ 401 + 「需要登录」，next 不被调", () => {
    const res = makeRes();
    let nexted = false;
    auth.requireAuth({ headers: {} }, res, () => { nexted = true; });
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: "需要登录" });
    expect(nexted).toBe(false);
  });

  it("已登录 ⇒ req.username 挂上、next 被调", () => {
    const username = `auth-v-${Date.now()}`;
    const token = handler.createSession(username);
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = makeRes();
    let nexted = false;
    auth.requireAuth(req, res, () => { nexted = true; });
    expect(nexted).toBe(true);
    expect((req as { username?: string }).username).toBe(username);
  });
});

describe("optionalAuth", () => {
  it("没登录 ⇒ next 照走、username 为 undefined（不拒）", () => {
    const req = { headers: {} };
    let nexted = false;
    auth.optionalAuth(req, makeRes(), () => { nexted = true; });
    expect(nexted).toBe(true);
    expect((req as { username?: string }).username).toBeUndefined();
  });

  it("已登录 ⇒ username 挂上", () => {
    const username = `auth-o-${Date.now()}`;
    const token = handler.createSession(username);
    const req = { headers: { authorization: `Bearer ${token}` } };
    let nexted = false;
    auth.optionalAuth(req, makeRes(), () => { nexted = true; });
    expect(nexted).toBe(true);
    expect((req as { username?: string }).username).toBe(username);
  });
});

describe("authNovel（deprecated 兼容形）", () => {
  it("没登录 ⇒ 401 且返回 false、_username 不挂", () => {
    const res = makeRes();
    const req = { headers: {} };
    expect(auth.authNovel(req, res)).toBe(false);
    expect(res.statusCode).toBe(401);
    expect((req as { _username?: string })._username).toBeUndefined();
  });

  it("已登录 ⇒ 返回 true、_username 挂上", () => {
    const username = `auth-n-${Date.now()}`;
    const token = handler.createSession(username);
    const req = { headers: { authorization: `Bearer ${token}` } };
    expect(auth.authNovel(req, makeRes())).toBe(true);
    expect((req as { _username?: string })._username).toBe(username);
  });
});
