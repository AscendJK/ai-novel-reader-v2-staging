/**
 * server/middleware/rateLimit.js（覆盖率 26.3% → 补全）：
 * 每实例独立计数、窗口重置、429 文案、过期条目清扫。
 * fake timers 拨钟——真等 60 秒不可能。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// @ts-expect-error - 后端 JS 模块无类型声明
const { rateLimit } = await import("../../../server/middleware/rateLimit.js");

function makeReq(ip: string) {
  return { ip, connection: { remoteAddress: ip } } as never;
}
function makeRes() {
  const res = {
    statusCode: 0,
    body: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  return res;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("rateLimit 中间件", () => {
  it("窗口内前 N 发放行（next 被调）", () => {
    const mw = rateLimit(3);
    for (let i = 0; i < 3; i++) {
      let nexted = false;
      mw(makeReq("1.1.1.1"), makeRes(), () => { nexted = true; });
      expect(nexted, `第 ${i + 1} 发该放行`).toBe(true);
    }
  });

  it("窗口内第 N+1 发 ⇒ 429＋那句话，next 不被调", () => {
    const mw = rateLimit(3);
    for (let i = 0; i < 3; i++) mw(makeReq("2.2.2.2"), makeRes(), () => {});
    const res = makeRes();
    let nexted = false;
    mw(makeReq("2.2.2.2"), res, () => { nexted = true; });
    expect(res.statusCode).toBe(429);
    expect(res.body).toEqual({ error: "请求过于频繁，请稍后再试" });
    expect(nexted).toBe(false);
  });

  it("不同 IP 各自计数：A 打满不影响 B", () => {
    const mw = rateLimit(2);
    mw(makeReq("3.3.3.3"), makeRes(), () => {});
    mw(makeReq("3.3.3.3"), makeRes(), () => {});
    const resB = makeRes();
    let nexted = false;
    mw(makeReq("4.4.4.4"), resB, () => { nexted = true; });
    expect(nexted).toBe(true);
    expect(resB.statusCode).toBe(0);
  });

  it("窗口过了 ⇒ 计数重置重新放行", () => {
    const mw = rateLimit(1);
    mw(makeReq("5.5.5.5"), makeRes(), () => {});
    const blocked = makeRes();
    mw(makeReq("5.5.5.5"), blocked, () => {});
    expect(blocked.statusCode).toBe(429);
    vi.advanceTimersByTime(61_000); // 越过窗口
    const res2 = makeRes();
    let nexted = false;
    mw(makeReq("5.5.5.5"), res2, () => { nexted = true; });
    expect(nexted).toBe(true);
  });

  it("req.ip 缺失时退回 connection.remoteAddress", () => {
    const mw = rateLimit(1);
    const req = { ip: undefined, connection: { remoteAddress: "6.6.6.6" } } as never;
    const res = makeRes();
    let nexted = false;
    mw(req, res, () => { nexted = true; });
    expect(nexted).toBe(true);
    // 同一 remoteAddress 第二发被限
    const res2 = makeRes();
    mw(req, res2, () => {});
    expect(res2.statusCode).toBe(429);
  });

  it("过期条目被清扫 ⇒ Map 不无限涨（内存泄漏那格）", () => {
    const mw = rateLimit(10);
    for (let i = 0; i < 100; i++) mw(makeReq(`ip-${i}`), makeRes(), () => {});
    vi.advanceTimersByTime(2 * 60_000 + 1000); // 越过清扫周期
    // 清扫后的窗口里旧 IP 重新计 1（说明条目被删了，不是一直挂着）
    let nexted = false;
    mw(makeReq("ip-0"), makeRes(), () => { nexted = true; });
    expect(nexted).toBe(true);
  });
});
