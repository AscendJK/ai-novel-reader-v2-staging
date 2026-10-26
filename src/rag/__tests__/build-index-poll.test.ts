/**
 * 第七轮 P2：构建轮询链的三发（trigger/status/download）此前全部无超时，且
 * setInterval 的异步体重叠——上一发没落定、下一个 tick 照发。服务器 accept 后
 * 不回包（进程僵死/半开连接）时：每 3 秒一发新的悬挂 fetch，10 分钟窗口最多
 * 约 200 条悬挂请求占满浏览器对同一后端的连接池（心跳/同步全排不上队），且
 * failCount 只在 reject 时增长——纯挂起期间判死不触发。
 *
 * 判据：①上一发没落定就不许发第二发（单飞）；②三发都带显式超时（timeoutMs
 * 进 apiFetch 的参数表，lib 据它装 AbortSignal）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ apiFetch }));
vi.mock("@/db/database", () => ({ sharedDB: { ragCache: { put: vi.fn(), get: vi.fn() } }, getUserDB: () => ({}) }));
vi.mock("../rag-cache-utils", () => ({ onCacheEviction: vi.fn(() => () => {}), isCacheReady: vi.fn(async () => false) }));
vi.mock("@/lib/quota-guard", () => ({ withQuotaRetry: vi.fn(async (fn: () => unknown) => fn()) }));
vi.mock("@/stores/rag-store", () => ({
  useRAGStore: { getState: () => ({ cachedKeys: new Set<string>(), addCachedKey: () => {}, removeCachedKey: () => {}, addLruKey: () => {}, removeLruKey: () => {} }), setState: () => {} },
}));

import { buildAndPollRAGIndex } from "../build-index";

beforeEach(() => {
  apiFetch.mockReset();
});

describe("构建轮询的单飞与超时（P2）", () => {
  it("上一发 status 没落定 ⇒ 下一跳不发新的（悬挂请求不许叠）", async () => {
    vi.useFakeTimers();
    let release!: (v: unknown) => void;
    const hang = new Promise((r) => { release = r; });
    let callCount = 0;
    apiFetch.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) return { ok: true, status: 200, json: async () => ({ status: "queued", queuePosition: 1 }) } as never; // trigger 落定
      return hang as never; // 此后的 status 全部悬挂
    });

    const run = buildAndPollRAGIndex({ novelId: "n1", engine: "Xenova/bge-small-zh-v1.5" }).catch((e) => e);
    // triggerBuild 那一发也吃同一只桩：先放行它，进入轮询
    await vi.advanceTimersByTimeAsync(50); // trigger 落定、轮询已挂上
    apiFetch.mockClear();

    // 两个轮询 tick：tick1 出一发即挂住，tick2/3 必须被单飞闸拦住 ⇒ 清零后恰 1 发
    await vi.advanceTimersByTimeAsync(6_500);
    expect(apiFetch, "悬挂未落定期间不许叠发（单飞闸）").toHaveBeenCalledTimes(1);

    // 收尾：把悬挂那发放行为 error、后续 tick 也快速失败，让共享构建落地——
    // activeBuilds 里留一只永不 settle 的任务会毒死本文件下一只用例（实测踩过）
    apiFetch.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) } as never));
    release({ ok: false, status: 500, json: async () => ({}) });
    await vi.advanceTimersByTimeAsync(31_000); // 10 连败 ⇒ doBuild reject，activeBuilds 清掉
    vi.useRealTimers();
    await run;
  }, 20000);

  it("三发都带显式超时（无 timeoutMs 的 fetch 在 lib 层没有任何 AbortSignal）", async () => {
    vi.useFakeTimers();
    apiFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ status: "building", current: 1, total: 2 }) } as never));
    const run = buildAndPollRAGIndex({ novelId: "n1", engine: "Xenova/bge-small-zh-v1.5" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);

    const calls = apiFetch.mock.calls as unknown as Array<[string, { timeoutMs?: number } | undefined]>;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, init] of calls) {
      expect(init?.timeoutMs, "轮询链每一发都必须带 timeoutMs（否则半开连接悬挂到天荒地老）").toBeGreaterThan(0);
    }
    vi.useRealTimers();
  }, 20000);
});
