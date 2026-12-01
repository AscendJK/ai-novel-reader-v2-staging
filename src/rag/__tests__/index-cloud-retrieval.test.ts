/**
 * 纯网页用户那条云端检索路（`searchViaCloud`）的守卫链。
 *
 * 这条路的设计是**任何一格走不通都静默回 null**：云关着、没登录、这本书没指纹、
 * 引擎没对应表、编码服务没给向量、维度不符、云端零命中、请求抛错——都不许把
 * 异常抛给检索链。正因为失败不冒头，只能靠"该发几发、不该发几发"来钉：
 * 每一格都判「下一层读点有没有被碰到」，防的是把闸写反之后静默多打公网。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  hasEmbedProvider: vi.fn(),
  searchCloudVectors: vi.fn(),
  loadCloudConfig: vi.fn(),
  loadCloudSession: vi.fn(),
  getQueryEmbeddingViaProvider: vi.fn(),
  novelGet: vi.fn(),
}));

vi.mock("@/cloud/rag-vectors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/rag-vectors")>();
  return {
    ...actual,
    hasEmbedProvider: m.hasEmbedProvider,
    searchCloudVectors: m.searchCloudVectors,
  };
});
vi.mock("@/cloud/auth", () => ({
  loadCloudConfig: m.loadCloudConfig,
  loadCloudSession: m.loadCloudSession,
}));
vi.mock("@/rag/cloud-query", () => ({
  getQueryEmbeddingViaProvider: m.getQueryEmbeddingViaProvider,
}));
vi.mock("@/db/database", () => ({
  sharedDB: {},
  getUserDB: () => ({ novels: { get: m.novelGet } }),
}));
vi.mock("@/db/repositories", () => ({ loadChapters: vi.fn() }));

import { retrieveRelevantWithDetails } from "../index";

const ENGINE = "Xenova/bge-base-zh-v1.5";
const DIM = 768;
const CFG = { enabled: true, baseUrl: "https://cloud.example.test", publishableKey: "pk" };
const SESSION = { accessToken: "token", refreshToken: "r", userSub: "user-1", expiresAt: Date.now() + 3600_000 };
const HASH = "a".repeat(64);

const call = (novelId: string, topK?: number, engine = ENGINE, opts?: { signal?: AbortSignal }) =>
  retrieveRelevantWithDetails(novelId, "主角去了哪里", topK, engine, opts);

beforeEach(() => {
  vi.clearAllMocks();
  m.hasEmbedProvider.mockReturnValue(true);
  m.loadCloudConfig.mockResolvedValue(CFG);
  m.loadCloudSession.mockResolvedValue(SESSION);
  m.novelGet.mockResolvedValue({ id: "novel", contentHash: HASH });
  m.getQueryEmbeddingViaProvider.mockResolvedValue(new Array(DIM).fill(0.01));
  m.searchCloudVectors.mockResolvedValue([
    { chunkIndex: 1, chunkText: "甲片段", chapterIndex: 0, distance: 0.25 },
    { chunkIndex: 2, chunkText: "乙片段", chapterIndex: 1, distance: 0.5 },
  ]);
});

describe("searchViaCloud 的守卫链（该发几发）", () => {
  it("没有编码 provider ⇒ 连云的配置都不读，直接回 none", async () => {
    m.hasEmbedProvider.mockReturnValue(false);

    const out = await call("cloud-guard-1");
    expect(out.engine).toBe("none");
    expect(m.loadCloudConfig).not.toHaveBeenCalled();
    expect(m.getQueryEmbeddingViaProvider).not.toHaveBeenCalled();
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("云开关关着 ⇒ 不读会话、不读这本书、不编码、不检索", async () => {
    m.loadCloudConfig.mockResolvedValue({ ...CFG, enabled: false });

    const out = await call("cloud-guard-2");
    expect(out.engine).toBe("none");
    expect(m.loadCloudSession).not.toHaveBeenCalled();
    expect(m.novelGet).not.toHaveBeenCalled();
    expect(m.getQueryEmbeddingViaProvider).not.toHaveBeenCalled();
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("没登录（无会话）⇒ 不读这本书、不编码、不检索", async () => {
    m.loadCloudSession.mockResolvedValue(null);

    const out = await call("cloud-guard-3");
    expect(out.engine).toBe("none");
    expect(m.novelGet).not.toHaveBeenCalled();
    expect(m.getQueryEmbeddingViaProvider).not.toHaveBeenCalled();
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("这本书没有字节指纹 ⇒ 云端不可能有它的向量，编码与检索都不发", async () => {
    m.novelGet.mockResolvedValue({ id: "novel" });

    const out = await call("cloud-guard-4");
    expect(out.engine).toBe("none");
    expect(m.getQueryEmbeddingViaProvider).not.toHaveBeenCalled();
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("当前引擎在云端没有表（白名单外）⇒ 不编码、不检索", async () => {
    const out = await call("cloud-guard-5", undefined, "tfidf");
    expect(out.engine).toBe("none");
    expect(m.getQueryEmbeddingViaProvider).not.toHaveBeenCalled();
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("编码服务没给出查询向量 ⇒ 不检索", async () => {
    m.getQueryEmbeddingViaProvider.mockResolvedValue(null);

    const out = await call("cloud-guard-6");
    expect(out.engine).toBe("none");
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("查询向量维度与引擎映射不符 ⇒ 不检索（不同模型的向量点积没有意义）", async () => {
    m.getQueryEmbeddingViaProvider.mockResolvedValue([0.1, 0.2, 0.3]);

    const out = await call("cloud-guard-7");
    expect(out.engine).toBe("none");
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });

  it("云端零命中 ⇒ 回 none，不拿空数组冒充可用结果", async () => {
    m.searchCloudVectors.mockResolvedValue([]);

    const out = await call("cloud-guard-8");
    expect(out).toEqual({ text: "", results: [], engine: "none" });
  });

  it("读配置抛异常 ⇒ 静默降级，不把异常抛给检索链", async () => {
    m.loadCloudConfig.mockRejectedValue(new Error("network down"));

    await expect(call("cloud-guard-9")).resolves.toEqual({ text: "", results: [], engine: "none" });
    expect(m.searchCloudVectors).not.toHaveBeenCalled();
  });
});

describe("searchViaCloud 成功那一格（换算与参数）", () => {
  it("命中：engine=cloud，score=1-distance，上屏文本带相关度与片段正文", async () => {
    const out = await call("cloud-ok-1", 3);

    expect(out.engine).toBe("cloud");
    expect(out.results).toEqual([
      { content: "甲片段", score: 1 - 0.25 },
      { content: "乙片段", score: 1 - 0.5 },
    ]);
    expect(out.text).toContain("[相关度: 0.750] 甲片段");
    expect(out.text).toContain("[相关度: 0.500] 乙片段");
    expect(out.text).toContain("\n\n---\n\n");
  });

  it("把 topK、字节指纹、引擎短名与取消信号原样交给检索那半", async () => {
    const ac = new AbortController();
    await call("cloud-ok-2", 4, ENGINE, { signal: ac.signal });

    expect(m.searchCloudVectors).toHaveBeenCalledTimes(1);
    const [cfg, session, qVec, hash, engine, topK, deps] = m.searchCloudVectors.mock.calls[0];
    expect(cfg).toBe(CFG);
    expect(session).toBe(SESSION);
    expect(qVec).toHaveLength(DIM);
    expect(hash).toBe(HASH);
    expect(engine).toBe("bge768");
    expect(topK).toBe(4);
    expect(deps.signal).toBe(ac.signal);
  });
});
