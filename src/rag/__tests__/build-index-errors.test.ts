/**
 * `buildAndPollRAGIndex` 的失败与取消半边（正常路径与共享取消已有判据）：
 *  - 触发那发就失败（引擎不在服务端白名单 / 排队满 / HTTP 错）⇒ 把后端原话带上；
 *  - 触发时已经 ready ⇒ 直接下载，不再轮询；
 *  - 轮询连续失败到上限 ⇒ 报「无法连接服务器」，不是永远转圈；
 *  - 用户取消 ⇒ 报「操作已取消」，不是等到超时。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  put: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({ apiFetch: m.apiFetch }));
vi.mock("@/db/database", () => ({ sharedDB: { ragCache: { put: m.put } } }));
vi.mock("@/rag/rag-cache-utils", () => ({ enforceIndexedDBQuota: vi.fn(async () => undefined) }));
vi.mock("@/lib/quota-guard", () => ({
  withQuotaRetry: (op: () => Promise<unknown>) => op(),
  isQuotaError: () => false,
}));
vi.mock("@/stores/rag-store", () => ({
  useRAGStore: { getState: () => ({ addCachedKey: vi.fn() }) },
}));

import { buildAndPollRAGIndex } from "../build-index";

const ENGINE = "Xenova/bge-small-zh-v1.5";
let seq = 0;
const novelId = () => `poll-n${++seq}`;

function indexBinary(chunkCount = 1, dim = 4): ArrayBuffer {
  const chunksBytes = new TextEncoder().encode(JSON.stringify([{ id: "c0", content: "正文", chapterIndex: 0 }]));
  const buf = new ArrayBuffer(12 + chunksBytes.length + chunkCount * dim * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, chunksBytes.length, true);
  dv.setUint32(4, dim, true);
  dv.setUint32(8, chunkCount, true);
  new Uint8Array(buf, 12, chunksBytes.length).set(chunksBytes);
  return buf;
}

const json = (body: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => body } as never);

beforeEach(() => {
  m.apiFetch.mockReset();
  m.put.mockReset().mockResolvedValue(undefined);
});

describe("触发构建就失败", () => {
  it("服务端拒绝引擎 ⇒ 报「是哪只、能换哪几只」，不进入轮询", async () => {
    m.apiFetch.mockResolvedValue(json({
      error: "不支持的嵌入引擎", engine: "bad-engine", allowed: ["tfidf", "Xenova/gte-small"],
    }, false, 400));

    await expect(buildAndPollRAGIndex({ novelId: novelId(), engine: ENGINE }))
      .rejects.toThrow("不支持的嵌入引擎：bad-engine。可选：tfidf、Xenova/gte-small");
    expect(m.apiFetch).toHaveBeenCalledTimes(1);
  });

  it("排队满（busy）⇒ 原话带出", async () => {
    m.apiFetch.mockResolvedValue(json({ status: "busy" }));
    await expect(buildAndPollRAGIndex({ novelId: novelId(), engine: ENGINE }))
      .rejects.toThrow("服务器繁忙，当前排队已满");
  });

  it("触发时已经 ready ⇒ 直接下载，状态接口一发不打", async () => {
    const N = novelId();
    m.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/build")) return json({ status: "ready" });
      if (url.includes("/index")) return { ok: true, status: 200, arrayBuffer: async () => indexBinary() } as never;
      throw new Error(`不该打的状态接口: ${url}`);
    });

    const out = await buildAndPollRAGIndex({ novelId: N, engine: ENGINE });
    expect(out).toMatchObject({ chunkCount: 1, dim: 4 });
    expect(m.put).toHaveBeenCalledTimes(1);
    expect(m.apiFetch.mock.calls.filter(([u]) => String(u).includes("/status"))).toHaveLength(0);
  });
});

describe("轮询与取消", () => {
  it("状态接口连续失败到上限 ⇒ 报无法连接服务器，不是永远转圈", async () => {
    const N = novelId();
    m.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/build")) return json({ status: "building" });
      throw new Error("network down");
    });

    await expect(buildAndPollRAGIndex({
      novelId: N, engine: ENGINE, pollInterval: 5, maxFailCount: 2,
    })).rejects.toThrow("无法连接服务器");

    expect(m.apiFetch.mock.calls.filter(([u]) => String(u).includes("/status")), "上限是 2 就只打两发").toHaveLength(2);
  }, 20000);

  it("用户取消 ⇒ 报操作已取消，及时收手", async () => {
    const N = novelId();
    m.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/build")) return json({ status: "building" });
      return json({ status: "building" });
    });
    const ac = new AbortController();
    const p = buildAndPollRAGIndex({
      novelId: N, engine: ENGINE, pollInterval: 1000, signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();

    await expect(p).rejects.toThrow("操作已取消");
  }, 20000);

  it("构建状态回 error ⇒ 把服务端原因原样带出", async () => {
    const N = novelId();
    m.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/build")) return json({ status: "building" });
      return json({ status: "error", error: "模型下载失败" });
    });

    await expect(buildAndPollRAGIndex({
      novelId: N, engine: ENGINE, pollInterval: 5,
    })).rejects.toThrow("模型下载失败");
  }, 20000);
});
