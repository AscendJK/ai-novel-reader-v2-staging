/**
 * 纯网页用户的编码服务装配与查询链：
 *  - `installServerEmbedProvider`：没配服务器就什么都不装；配了就同时装进
 *    「云端向量层」和「查询向量那半」两处（少装一处＝检索链路半边亮半边哑）；
 *  - `getQueryEmbeddingViaProvider`：取消、provider 抛错、空向量都静默回 null，
 *    正常时只取第一条。
 * 这条链此前只测过「没有 provider 早退」，真正的装配与调用一次都没跑过。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  serverUrl: "https://backend.test" as string,
  engine: "Xenova/bge-small-zh-v1.5" as string,
}));

vi.mock("@/lib/api-client", () => ({ getEffectiveServerUrl: () => m.serverUrl }));
vi.mock("@/stores/rag-store", () => ({
  useRAGStore: { getState: () => ({ engine: m.engine }) },
}));

import { installServerEmbedProvider } from "../encode-client";
import { getQueryEmbeddingViaProvider, setCloudQueryProvider } from "../cloud-query";
import { hasEmbedProvider, noEmbedProvider } from "@/cloud/rag-vectors";

beforeEach(() => {
  m.serverUrl = "https://backend.test";
  m.engine = "Xenova/bge-small-zh-v1.5";
  localStorage.clear();
  // 从「未安装」的等价状态起手（noEmbedProvider 与「没有 provider」在查询链上同一结果）
  setCloudQueryProvider(noEmbedProvider);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("installServerEmbedProvider", () => {
  it("没配服务器地址 ⇒ 不装，hasEmbedProvider 保持假", async () => {
    m.serverUrl = "";
    expect(await installServerEmbedProvider()).toBe(false);
    expect(hasEmbedProvider()).toBe(false);
  });

  it("配了服务器 ⇒ 两端都装；查询走 /api/rag/encode 并取回向量", async () => {
    const vector = new Array(512).fill(0.25);
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ vectors: [vector] }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await installServerEmbedProvider()).toBe(true);
    expect(hasEmbedProvider(), "云端向量层那半也要装上").toBe(true);

    const out = await getQueryEmbeddingViaProvider("主角是谁");
    expect(out).toEqual(vector);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://backend.test/api/rag/encode");
    expect(JSON.parse(String(init.body))).toEqual({
      engine: "Xenova/bge-small-zh-v1.5",
      texts: ["主角是谁"],
    });
  });

  it("当前引擎不在云端白名单 ⇒ provider 抛错，查询链静默回 null", async () => {
    m.engine = "tfidf";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await installServerEmbedProvider();

    await expect(getQueryEmbeddingViaProvider("问题")).resolves.toBeNull();
    expect(fetchMock, "白名单外连编码请求都不许发").not.toHaveBeenCalled();
  });
});

describe("getQueryEmbeddingViaProvider 的守卫", () => {
  it("查询已取消 ⇒ 不调用 provider", async () => {
    const provider = vi.fn(async () => [[1, 2, 3]]);
    setCloudQueryProvider(provider);
    const ac = new AbortController();
    ac.abort();

    await expect(getQueryEmbeddingViaProvider("q", ac.signal)).resolves.toBeNull();
    expect(provider).not.toHaveBeenCalled();
  });

  it("provider 抛错 ⇒ 回 null，不把异常抛给检索链", async () => {
    setCloudQueryProvider(async () => { throw new Error("offline"); });
    await expect(getQueryEmbeddingViaProvider("q")).resolves.toBeNull();
  });

  it("provider 回空数组 / 第一条为空 ⇒ 回 null", async () => {
    setCloudQueryProvider(async () => []);
    await expect(getQueryEmbeddingViaProvider("q")).resolves.toBeNull();
    setCloudQueryProvider(async () => [[]]);
    await expect(getQueryEmbeddingViaProvider("q")).resolves.toBeNull();
  });

  it("正常只取第一条向量", async () => {
    setCloudQueryProvider(async () => [[0.1, 0.2], [9, 9]]);
    await expect(getQueryEmbeddingViaProvider("q")).resolves.toEqual([0.1, 0.2]);
  });
});
