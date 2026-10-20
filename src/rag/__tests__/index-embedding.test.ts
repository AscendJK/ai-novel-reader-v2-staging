/**
 * `buildIndex` 的**嵌入引擎**那一档（BGE/GTE 用户的主路）。
 *
 * TF-IDF 主路已有判据，但嵌入档的三格一直 0 命中：
 *  - IDB 缓存命中（零重建）与字节数损坏（删缓存重建）；
 *  - 初始化拿不到向量时**必须抛**，不许把空对象塞进内存缓存（塞进去本会话永远重试不到）；
 *  - 内存 LRU / IDB 淘汰回调要把 entry 和 embedding 一起摘掉（只删键不 dispose ＝泄漏）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    initVectors: 1,
    initCalls: 0,
    fromBufferCalls: [] as unknown[][],
    searchResults: [] as { chunk: { content: string; chapterIndex?: number }; score: number }[],
    supportsRange: false,
    searchCalls: 0,
    lruEvictCb: null as ((key: string) => void) | null,
    idbEvictCb: null as ((entries: { id: string }[]) => void) | null,
  };
  const spies = {
    dispose: vi.fn(),
    lruAdd: vi.fn(),
    lruDelete: vi.fn(),
    access: vi.fn(),
    updateSize: vi.fn(),
    quota: vi.fn(),
  };
  class MockEmbeddingRetriever {
    vectors: Float32Array[] = [];
    chunks: unknown[] = [];
    dim = 4;
    engine: string;
    constructor(engine: string) { this.engine = engine; }
    get chunkCount() { return this.chunks.length; }
    get vectorDim() { return this.dim; }
    async init(_novelId: string, chunks: unknown[], onProgress?: (p: unknown) => void) {
      state.initCalls += 1;
      this.chunks = chunks;
      this.dim = 4;
      this.vectors = Array.from({ length: state.initVectors }, () => new Float32Array(4));
      onProgress?.({ phase: "done" });
    }
    async search() { state.searchCalls += 1; return state.searchResults; }
    supportsChapterRange() { return state.supportsRange; }
    dispose() { spies.dispose(); }
    static fromArrayBuffer(buffer: ArrayBuffer, chunks: unknown[], dim: number, engine: string) {
      state.fromBufferCalls.push([buffer, chunks, dim, engine]);
      const r = new MockEmbeddingRetriever(engine);
      r.chunks = chunks;
      r.dim = dim;
      r.vectors = chunks.map(() => new Float32Array(dim));
      return r;
    }
  }
  return { state, spies, MockEmbeddingRetriever };
});

const m = vi.hoisted(() => ({
  ragGet: vi.fn(),
  ragDelete: vi.fn(),
  ragPut: vi.fn(),
}));

vi.mock("../embedding-retriever", () => ({
  EmbeddingRetriever: h.MockEmbeddingRetriever,
  onLRUEvict: (cb: (key: string) => void) => { h.state.lruEvictCb = cb; return () => {}; },
  lruAdd: h.spies.lruAdd,
  lruDelete: h.spies.lruDelete,
}));
vi.mock("../rag-cache-utils", () => ({
  updateRagCacheSize: h.spies.updateSize,
  updateAccessTime: h.spies.access,
  onCacheEviction: (cb: (entries: { id: string }[]) => void) => { h.state.idbEvictCb = cb; },
  enforceIndexedDBQuota: h.spies.quota,
}));
vi.mock("@/db/database", () => ({
  sharedDB: { ragCache: { get: m.ragGet, delete: m.ragDelete, put: m.ragPut, clear: vi.fn() } },
  getUserDB: () => ({ novels: { get: vi.fn() } }),
}));
vi.mock("@/db/repositories", () => ({ loadChapters: vi.fn(async () => []) }));
vi.mock("@/lib/quota-guard", () => ({
  withQuotaRetry: (op: () => Promise<unknown>) => op(),
  isQuotaError: () => false,
}));
vi.mock("../qa-context-cache", () => ({ invalidateQaContext: vi.fn() }));

import { buildIndex, getRetriever, getEmbeddingMeta, retrieveRelevant, retrieveRelevantWithDetails, retrieveRelevantForRange } from "../index";

const ENGINE = "Xenova/bge-small-zh-v1.5";
const CHAPTERS = [{ title: "第1章", content: "这是第一章的正文，用来构建嵌入索引。" }];
let seq = 0;
const novelId = () => `emb-n${++seq}`;

beforeEach(() => {
  vi.clearAllMocks();
  h.state.initVectors = 1;
  h.state.initCalls = 0;
  h.state.fromBufferCalls = [];
  h.state.searchResults = [];
  h.state.supportsRange = false;
  h.state.searchCalls = 0;
  m.ragGet.mockResolvedValue(undefined);
  m.ragDelete.mockResolvedValue(undefined);
  m.ragPut.mockResolvedValue(undefined);
});

describe("嵌入索引：构建与失败闸", () => {
  it("构建成功 ⇒ 返回 retriever，元数据按实例报（chunkCount/dim/buildTime）", async () => {
    const N = novelId();
    const r = await buildIndex(N, CHAPTERS, ENGINE);

    expect(r).toBeInstanceOf(h.MockEmbeddingRetriever);
    expect(h.state.initCalls).toBe(1);
    expect(getRetriever(N, ENGINE), "内存里要有这一条").toBeTruthy();
    expect(await buildIndex(N, CHAPTERS, ENGINE), "第二次必须命中同一实例").toBe(r);
    const meta = getEmbeddingMeta(N, ENGINE);
    expect(meta?.chunkCount).toBe(1);
    expect(meta?.dim).toBe(4);
    expect(meta?.buildTime).toEqual(expect.any(Number));
  });

  it("非空书却拿到零向量 ⇒ 必须抛，且不许把空实例缓存下来（下一趟要能重试）", async () => {
    h.state.initVectors = 0;
    const N = novelId();

    await expect(buildIndex(N, CHAPTERS, ENGINE)).rejects.toThrow("嵌入索引初始化失败");
    expect(getRetriever(N, ENGINE)).toBeUndefined();

    h.state.initVectors = 1;
    await buildIndex(N, CHAPTERS, ENGINE);
    expect(h.state.initCalls, "第一次失败不能被当成缓存命中").toBe(2);
  });
});

describe("嵌入索引：IDB 缓存", () => {
  it("缓存命中 ⇒ fromArrayBuffer 零拷贝装载，不再 init，登记缓存/访问时间", async () => {
    const N = novelId();
    const chunks = [
      { id: "c0", content: "第一段", chapterIndex: 0 },
      { id: "c1", content: "第二段", chapterIndex: 1 },
    ];
    m.ragGet.mockResolvedValue({
      id: `${N}-${ENGINE}`, novelId: N, engine: ENGINE,
      vectorsBuffer: new ArrayBuffer(2 * 4 * 4), dim: 4, chunkCount: 2, chunks,
      createdAt: 1, lastAccessed: 1, accessCount: 1,
    });

    const r = await buildIndex(N, CHAPTERS, ENGINE);

    expect(h.state.fromBufferCalls).toHaveLength(1);
    expect(h.state.fromBufferCalls[0][2]).toBe(4);
    expect(h.state.fromBufferCalls[0][3]).toBe(ENGINE);
    expect(h.state.initCalls, "缓存命中不许再初始化模型").toBe(0);
    expect(getRetriever(N, ENGINE)).toBeTruthy();
    expect(await buildIndex(N, CHAPTERS, ENGINE)).toBe(r);
    expect(h.spies.lruAdd).toHaveBeenCalled();
    expect(h.spies.access).toHaveBeenCalledWith(N, ENGINE);
  });

  it("缓存字节数对不上 ⇒ 删掉那条再构建（坏数据不许当命中）", async () => {
    const N = novelId();
    m.ragGet.mockResolvedValue({
      id: `${N}-${ENGINE}`, novelId: N, engine: ENGINE,
      vectorsBuffer: new ArrayBuffer(8), // 声明 2×4 维，应 32 字节
      dim: 4, chunkCount: 2,
      chunks: [{ id: "c0", content: "第一段" }, { id: "c1", content: "第二段" }],
      createdAt: 1, lastAccessed: 1, accessCount: 1,
    });

    const r = await buildIndex(N, CHAPTERS, ENGINE);

    expect(m.ragDelete).toHaveBeenCalledWith(`${N}-${ENGINE}`);
    expect(h.state.fromBufferCalls).toHaveLength(0);
    expect(h.state.initCalls).toBe(1);
    expect(r).toBeInstanceOf(h.MockEmbeddingRetriever);
  });
});

describe("嵌入检索的降级与范围", () => {
  it("embedding 命中 ⇒ engine=嵌入引擎，结果映射 content/score", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    h.state.searchResults = [{ chunk: { content: "命中片段", chapterIndex: 0 }, score: 0.9 }];

    const out = await retrieveRelevantWithDetails(N, "第一章正文", 3, ENGINE);

    expect(out.engine).toBe(ENGINE);
    expect(out.results).toEqual([{ content: "命中片段", score: 0.9 }]);
    expect(out.text).toContain("[相关度: 0.900] 命中片段");
  });

  it("embedding 零命中 ⇒ 降级 TF-IDF，不拿空结果交差", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    h.state.searchResults = [];

    const out = await retrieveRelevantWithDetails(N, "第一章正文", 3, ENGINE);
    expect(out.engine, "向量检索为空必须降级，不是引擎报 embedding").toBe("tfidf");
    expect(out.text).toContain("[TF-IDF]");
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("retrieveRelevant 同一条降级链：返回 TF-IDF 正文", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    h.state.searchResults = [];

    const text = await retrieveRelevant(N, "第一章正文", 3, ENGINE);
    expect(text).toContain("第一章");
    expect(text.length).toBeGreaterThan(0);
  });

  it("范围检索只留范围内的 embedding 命中", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    h.state.searchResults = [
      { chunk: { content: "第0章命中", chapterIndex: 0 }, score: 0.8 },
      { chunk: { content: "第5章命中", chapterIndex: 5 }, score: 0.9 },
    ];

    const out = await retrieveRelevantForRange(N, "正文", 0, 0, 3, ENGINE);

    expect(out.engine).toBe(ENGINE);
    expect(out.results.map((r) => r.content), "范围外那一块不许混进来").toEqual(["第0章命中"]);
  });
});

describe("嵌入索引：淘汰回调", () => {
  it("内存 LRU 淘汰 ⇒ dispose 并摘出内存缓存", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    expect(getRetriever(N, ENGINE)).toBeTruthy();
    expect(h.state.lruEvictCb).toBeTruthy();

    h.state.lruEvictCb!(`${N}-${ENGINE}`);

    expect(h.spies.dispose).toHaveBeenCalled();
    expect(getRetriever(N, ENGINE), "淘汰后还留一份＝内存只增不减").toBeUndefined();
  });

  it("IDB 淘汰 ⇒ 同样 dispose 并摘出内存缓存", async () => {
    const N = novelId();
    await buildIndex(N, CHAPTERS, ENGINE);
    expect(getRetriever(N, ENGINE)).toBeTruthy();
    expect(h.state.idbEvictCb).toBeTruthy();

    h.state.idbEvictCb!([{ id: `${N}-${ENGINE}` }]);

    expect(h.spies.dispose).toHaveBeenCalled();
    expect(getRetriever(N, ENGINE)).toBeUndefined();
  });
});
