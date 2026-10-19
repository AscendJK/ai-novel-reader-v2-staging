/**
 * server/routes/proxy.js 的 /chat 处理函数补测（覆盖率 20.7% → 补请求闸与错误路径）。
 * 真起 Express app（supertest 式直挂），上游用 vi.stubGlobal 的假 fetch——
 * 网络那一发不出真网，闸与转达逻辑是真跑的。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import http from "node:http";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const proxyMod = await import("../../../server/routes/proxy.js");
// @ts-expect-error - 同上
const handler = await import("../../../server/sync-handler.js");

function makeApp() {
  const app = express();
  app.use(express.json({ limit: "64mb" }));
  // Express 5 的 req.ip 是 getter 不能赋值；监听在 127.0.0.1 上 req.ip 本来就是回环（判私网成立）
  app.use("/api/proxy", (proxyMod as { default: express.Router }).default);
  return app;
}

async function listen(app: express.Express): Promise<{ base: string; close: () => void }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((ok) => server.once("listening", ok));
  const addr = server.address() as { port: number };
  return { base: `http://127.0.0.1:${addr.port}`, close: () => server.close() };
}

async function post(app: express.Express, payload: object, token?: string) {
  const { base, close } = await listen(app);
  try {
    // 不能用 globalThis.fetch：它被 vi.stubGlobal 桩了（那是给被测代码的），测试自己
    // 打本地端口得走 http.request 这条没被桩的路
    const url = new URL(`${base}/api/proxy/chat`);
    const body = JSON.stringify(payload);
    const res = await new Promise<{ status: number; headers: Record<string, string>; text: string }>((resolve, reject) => {
      const req = http.request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v.join(",") : String(v ?? "");
          resolve({ status: res.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString("utf8") });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
    let parsed: unknown = res.text;
    try { parsed = JSON.parse(res.text); } catch { /* SSE/原文 */ }
    return { status: res.status, body: parsed, headers: res.headers, text: res.text };
  } finally {
    close();
  }
}

const UPSTREAM_OK = { ok: true, status: 200, headers: new Map([["content-type", "application/json"]]), text: async () => JSON.stringify({ reply: "hi" }) };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => UPSTREAM_OK as unknown as Response));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("POST /api/proxy/chat 的闸", () => {
  it("没登录 ⇒ 401 带 X-Proxy-Auth: required（与厂商 401 可区分），上游一发不发", async () => {
    const app = makeApp();
    const r = await post(app, { url: "https://api.example.com/v1/chat" });
    expect(r.status).toBe(401);
    expect(r.headers["x-proxy-auth"]).toBe("required");
    expect((r.body as {error?: string}).error).toBe("需要登录");
    expect(vi.mocked(globalThis.fetch as never as { mock: { calls: unknown[][] } }).mock.calls).toHaveLength(0);
  });

  it("缺 url ⇒ 400", async () => {
    const app = makeApp();
    const username = `px-${Date.now()}`;
    const token = handler.createSession(username);
    const r = await post(app, { headers: {} }, token);
    expect(r.status).toBe(400);
    expect((r.body as {error?: string}).error).toBe("url required");
  });

  it("非 HTTP/HTTPS 的 url（ftp:）⇒ 400", async () => {
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-a`);
    const r = await post(app, { url: "ftp://x.example.com", headers: {} }, token);
    expect(r.status).toBe(400);
    expect((r.body as {error?: string}).error).toBe("only HTTP/HTTPS URLs allowed");
  });

  it("外部地址走 http:// ⇒ 400（明文只许内网）", async () => {
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-b`);
    const r = await post(app, { url: "http://api.openai.com/v1/chat", headers: {} }, token);
    expect(r.status).toBe(400);
    expect((r.body as {error?: string}).error).toBe("外部地址必须使用 HTTPS");
    expect(vi.mocked(globalThis.fetch as never as { mock: { calls: unknown[][] } }).mock.calls).toHaveLength(0);
  });

  it("外网域名解析到私网 IP ⇒ DNS 重绑定拒绝，不发上游", async () => {
    const dns = await import("node:dns");
    // lookup 的成功形状是 { address, family }（解构取 address）——mock 成数组会让解构得
    // undefined 走"不是私网"放行（第一版就是这么红的）
    const lookupSpy = vi.spyOn(dns.promises, "lookup").mockResolvedValue({ address: "10.1.2.3", family: 4 } as never);
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-c`);
    const r = await post(app, { url: "https://evil.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(400);
    expect((r.body as {error?: string}).error).toBe("DNS 解析到私有地址，请求被拒绝");
    expect(vi.mocked(globalThis.fetch as never as { mock: { calls: unknown[][] } }).mock.calls).toHaveLength(0);
    lookupSpy.mockRestore();
  });

  it("头白名单：Authorization 大写 A 进、别的头（Cookie/X-Debug）被丢；键归一小写", async () => {
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-d`);
    await post(app, {
      url: "https://api.openai.com/v1/chat",
      headers: { Authorization: "Bearer sk-test", "X-Debug": "1", Cookie: "session=x", "Content-Type": "application/json" },
      body: { q: 1 },
    }, token);
    const calls = (vi.mocked(globalThis.fetch as never as { mock: { calls: unknown[][] } }).mock.calls) as unknown as Array<[string, RequestInit]>;
    expect(calls).toHaveLength(1);
    const sent = calls[0][1].headers as Record<string, string>;
    expect(sent["authorization"]).toBe("Bearer sk-test");
    expect(sent["x-debug"]).toBeUndefined();
    expect(sent["cookie"]).toBeUndefined();
    expect(Object.keys(sent).filter((k) => k.toLowerCase() === "content-type")).toHaveLength(1);
  });

  it("上游 !ok ⇒ 原样转达 status＋body，不吞成 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false, status: 429, statusText: "Too Many Requests",
      headers: new Map([["retry-after", "30"]]),
      text: async () => JSON.stringify({ error: "rate limited" }),
    }) as unknown as Response));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-e`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(429);
    expect((r.body as {error?: string}).error).toContain("429");
    expect((r.body as {details?: string}).details).toContain("rate limited");
  });

  it("上游回非 JSON ⇒ 500 带 raw 前缀（不静默）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true, status: 200, headers: new Map([["content-type", "text/plain"]]),
      text: async () => "<html>gateway error</html>",
    }) as unknown as Response));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-f`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(500);
    expect((r.body as {error?: string}).error).toBe("API 返回了无效的 JSON");
    expect((r.body as {raw?: string}).raw).toContain("gateway error");
  });

  it("上游 SSE ⇒ 原样透传（content-type 带 charset=utf-8）", async () => {
    const chunks = [new TextEncoder().encode("data: {\"a\":1}\n\n"), new TextEncoder().encode("data: [DONE]\n\n")];
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true, status: 200,
      headers: new Map([["content-type", "text/event-stream"]]),
      body: (async function* () { for (const c of chunks) yield c; })(),
    }) as unknown as Response));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-g`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {}, body: { stream: true } }, token);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("charset=utf-8");
    expect(r.text).toContain("data: [DONE]");
  });

  it("上游 fetch 抛错 ⇒ 500「代理请求失败」", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-h`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(500);
    expect((r.body as {error?: string}).error).toBe("代理请求失败");
  });

  it("超时（TimeoutError）⇒ 504 那句话", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const e = new Error("The operation was aborted due to timeout");
      (e as never as { name: string }).name = "TimeoutError";
      throw e;
    }));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-i`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(504);
    expect((r.body as {error?: string}).error).toContain("超时");
  });

  it("重定向被禁（redirect: error 抛）⇒ 400 那句话", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("fetch failed with redirect"); }));
    const app = makeApp();
    const token = handler.createSession(`px-${Date.now()}-j`);
    const r = await post(app, { url: "https://api.example.com/v1", headers: {} }, token);
    expect(r.status).toBe(400);
    expect((r.body as {error?: string}).error).toContain("重定向");
  });
});
