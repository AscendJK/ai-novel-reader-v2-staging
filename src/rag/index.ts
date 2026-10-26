import { Retriever, type Chunk } from "./retriever";
import { EmbeddingRetriever, onLRUEvict, lruAdd, lruDelete, type EmbeddingProgress } from "./embedding-retriever";
import type { EngineId } from "./engines";
import { isEmbeddingEngine } from "./engines";
import { ragLog } from "@/lib/logger";
import { sharedDB as db, getUserDB } from "@/db/database";
import { loadChapters } from "@/db/repositories";
import { useRAGStore } from "@/stores/rag-store";
import { updateRagCacheSize, updateAccessTime, onCacheEviction, enforceIndexedDBQuota } from "./rag-cache-utils";
import { normalizeChunks } from "./chunk-utils";
import { invalidateQaContext } from "./qa-context-cache";
import { withQuotaRetry } from "@/lib/quota-guard";
import { loadCloudConfig, loadCloudSession } from "@/cloud/auth";
import { cloudVectorEngineOf, hasEmbedProvider, searchCloudVectors } from "@/cloud/rag-vectors";
import { getQueryEmbeddingViaProvider } from "./cloud-query";

export { updateRagCacheSize } from "./rag-cache-utils";
// R6C-3：活路出口——「服务器已有 ready 索引就下载」是检索回退链的一环，
// 调用方（useSearch / getRelevantText）都从这只桶里取。
export { checkAndDownloadIfReady } from "./build-index";
export { normalizeChunks } from "./chunk-utils";

/**
 * 云端检索路（件三）：本机没索引时问云端有没有这本书的向量。
 *
 * 优先级＝本机 embedding > 云端 RPC > TF-IDF；这条只在 `indexCache` 早退之前插，
 * 纯网页用户（没建过本机索引）才走得到。任何一格走不通（云关着／没登录／没配置
 * 编码服务／云端没这本书的向量）都**静默回 null**——由调用方退回原有的空结果，
 * 红不冒头：RAG 检索少了云端那一路不比今天更坏。
 *
 * 查询向量由 embedProvider 出（付费服务器／本地模型）；`hasEmbedProvider()` 为假时
 * 一发请求都不发——「不多发一发」是这一格的判据。
 */
async function searchViaCloud(
  novelId: string,
  query: string,
  topK?: number,
  opts?: { signal?: AbortSignal; engineId?: string }
): Promise<{ text: string; results: { content: string; score: number }[]; engine: string } | null> {
  if (!hasEmbedProvider()) return null;
  try {
    const cfg = await loadCloudConfig();
    if (cfg?.enabled !== true) return null;
    const session = await loadCloudSession();
    if (!session) return null;
    // 书的身份＝字节指纹（与 cloud_data.key 同一套）；本机这本没指纹＝它没上过云，云端不可能有它的向量
    const meta = await getUserDB().novels.get(novelId);
    if (!meta?.contentHash) return null;
    // 每引擎一张表（乙方案）：按当前引擎路由；白名单外的引擎在云端没有表，直接当"没有"降级
    const eng = cloudVectorEngineOf(opts?.engineId ?? useRAGStore.getState().engine);
    if (!eng) return null;
    const qVec = await getQueryEmbeddingViaProvider(query, opts?.signal);
    if (!qVec) return null;
    if (qVec.length !== eng.dim) return null;   // 编码腿给的维度与引擎映射不符＝配置错乱，静默降级
    const matches = await searchCloudVectors(cfg, session, qVec, meta.contentHash, eng.engine, topK ?? 8, { signal: opts?.signal });
    if (matches.length === 0) return null;
    // 相似度换算：余弦距离 [0..2] → 上屏口径沿用的 score（1 - distance，越大越像）
    const results = matches.map((m) => ({ content: m.chunkText, score: 1 - m.distance }));
    return {
      engine: "cloud",
      text: results.map((r) => `[相关度: ${r.score.toFixed(3)}] ${r.content}`).join("\n\n---\n\n"),
      results,
    };
  } catch (e) {
    ragLog(`云端检索不可用, 按无向量处理: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

interface IndexEntry {
  novelId: string;
  engine: EngineId;
  retriever: Retriever;
  embedding?: EmbeddingRetriever;
  chunkCount: number;
  buildTime?: number;
}

// Key: "${novelId}-${engine}" — supports multiple engines per novel
const indexCache = new Map<string, IndexEntry>();
const buildingNow = new Set<string>();
const clearingKeys = new Set<string>(); // clearCache 进行中的 key，防止 buildIndex 加载到旧缓存

// LRU eviction only clears memory. IndexedDB is managed by its own quota.
onLRUEvict((evictedKey) => {
  const entry = indexCache.get(evictedKey);
  if (entry) {
    entry.embedding?.dispose();
    indexCache.delete(evictedKey);
  }
  useRAGStore.getState().removeLruKey(evictedKey);
  ragLog(`内存 LRU 淘汰: ${evictedKey}`);
});

// ragCache IndexedDB 淘汰时，同步清理内存 indexCache 和 chunksMemCache
onCacheEviction((evicted) => {
  for (const e of evicted) {
    const entry = indexCache.get(e.id);
    if (entry) {
      entry.embedding?.dispose();
      indexCache.delete(e.id);
      useRAGStore.getState().removeLruKey(e.id);
    }
    // 第七轮 P2：嵌入检索层的模块 LRU 也持着同一份向量引用——漏了它，
    // IDB 行淘汰后 LRU_CACHE 里留孤儿，「清除所有缓存」清不掉（上限内可滞留很久）
    lruDelete(e.id);
    chunksMemCache.delete(e.id);
  }
});

export type { EmbeddingRetriever, EmbeddingProgress };

export async function buildIndex(
  novelId: string,
  chapters: { title: string; content: string }[],
  engine: EngineId = "tfidf",
  onProgress?: (msg: string) => void,
  options?: { cacheOnly?: boolean },
  /** 章节总数（TF-IDF 流式构建时传入，避免预加载全书） */
  chapterCount?: number
): Promise<Retriever | EmbeddingRetriever> {
  const cacheKey = `${novelId}-${engine}`;

  // 1. 检查内存缓存
  const existing = indexCache.get(cacheKey);
  if (existing) {
    if (isEmbeddingEngine(engine)) {
      if (existing.embedding) return existing.embedding;
      console.warn(`[rag] embedding cache miss for ${cacheKey}, falling back to TF-IDF`);
    } else {
      return existing.retriever;
    }
  }

  // 2. 检查 IndexedDB 缓存（clearCache 进行中的 key 跳过）
  if (isEmbeddingEngine(engine) && !clearingKeys.has(cacheKey)) {
    try {
      const cached = await db.ragCache.get(cacheKey);
      if (cached && cached.vectorsBuffer && cached.dim > 0 && cached.chunks?.length > 0) {
        // 验证数据完整性
        const expectedBytes = cached.chunkCount * cached.dim * 4;
        if (cached.vectorsBuffer.byteLength !== expectedBytes) {
          ragLog(`缓存数据损坏: 期望 ${expectedBytes} 字节, 实际 ${cached.vectorsBuffer.byteLength} 字节`);
          await db.ragCache.delete(cacheKey);
          throw new Error("缓存数据损坏，已清除");
        }

        const chunks = normalizeChunks(cached.chunks);
        const caller = new Error().stack?.split('\n').slice(1, 4).map(s => s.trim()).join(' <- ') || 'unknown';
        ragLog(`从缓存加载索引: ${chunks.length}片段 · ${cached.dim}维 (调用者: ${caller})`);

        // 零拷贝创建 EmbeddingRetriever
        const emb = EmbeddingRetriever.fromArrayBuffer(cached.vectorsBuffer, chunks, cached.dim, engine);

        useRAGStore.getState().addCachedKey(cacheKey);
        useRAGStore.getState().addLruKey(cacheKey);
        lruAdd(cacheKey, emb.vectors, chunks, cached.dim);
        updateAccessTime(novelId, engine);
        const entry: IndexEntry = { novelId, engine, retriever: new Retriever(chunks), embedding: emb, chunkCount: chunks.length, buildTime: 0 };
        indexCache.set(cacheKey, entry);
        return emb;
      }
    } catch (e) { ragLog(`缓存加载异常: ${e}`); }
  }

  // TF-IDF 缓存检查（与嵌入引擎共用 ragCache 表，跳过正在清除的 key）
  if (engine === "tfidf" && !clearingKeys.has(cacheKey)) {
    try {
      const cached = await db.ragCache.get(cacheKey);
      if (cached && cached.vectorsBuffer && cached.dim > 0 && cached.chunks?.length > 0 && cached.extraData) {
        const chunks = normalizeChunks(cached.chunks);
        const retriever = Retriever.fromCache(chunks, cached.vectorsBuffer, cached.extraData);
        ragLog(`TF-IDF 从缓存加载: ${chunks.length}片段`);
        useRAGStore.getState().addCachedKey(cacheKey);
        useRAGStore.getState().addLruKey(cacheKey);
        // 登记 LRU：TF-IDF entry 只进 indexCache 的话没有任何淘汰路径引用它，
        // 多书检索时内存单调增长。尺寸按真实驻留计（Float64 文档向量 dim×8B/条），
        // 不传 buffer（避免额外滞留一份 vectorsBuffer）
        lruAdd(cacheKey, [], chunks, cached.dim, chunks.length * cached.dim * 8);
        updateAccessTime(novelId, "tfidf");
        const entry: IndexEntry = { novelId, engine, retriever, chunkCount: chunks.length, buildTime: 0 };
        indexCache.set(cacheKey, entry);
        return retriever;
      }
    } catch (e) { ragLog(`TF-IDF 缓存加载异常: ${e}`); }
  }

  // cacheOnly: only read from cache, don't trigger a build
  if (options?.cacheOnly) throw new Error("索引未缓存，需要先构建");

  // Lock: prevent concurrent builds for the same key
  if (buildingNow.has(cacheKey)) {
    ragLog(`索引正在构建中, 跳过重复请求`);
    // R6C-5：这条会漏到搜索框错误条上——中文说清"稍后再试"，别把开发话术上屏
    throw new Error("索引正在构建中，请稍候再试一次");
  }
  buildingNow.add(cacheKey);

  try {
    const chunkSize = 500;
    const overlap = 100;
    const chunks: Chunk[] = [];
    const t0 = Date.now();

    // 分块：支持两种模式
    // 1. 章节已加载（chapters 有内容）→ 直接分块
    // 2. 流式模式（chapterCount 有值，chapters 为空）→ 逐批从 IndexedDB 加载
    if (chapters.length > 0) {
      onProgress?.("正在分割文本...");
      for (let ci = 0; ci < chapters.length; ci++) {
        const ch = chapters[ci];
        let start = 0;
        const { content } = ch;
        while (start < content.length) {
          const end = Math.min(start + chunkSize, content.length);
          const text = content.slice(start, end).trim();
          if (text) {
            chunks.push({ id: `${novelId}-${chunks.length}`, content: `[${ch.title}] ${text}`, chapterIndex: ci });
          }
          start += chunkSize - overlap;
        }
      }
    } else if (chapterCount && chapterCount > 0) {
      // 流式构建：逐批从 IndexedDB 加载章节，分块后释放
      const BATCH = 50;
      for (let start = 0; start < chapterCount; start += BATCH) {
        const batch = await loadChapters(novelId, start, BATCH);
        for (let ci = 0; ci < batch.length; ci++) {
          const ch = batch[ci];
          let pos = 0;
          const { content } = ch;
          while (pos < content.length) {
            const end = Math.min(pos + chunkSize, content.length);
            const text = content.slice(pos, end).trim();
            if (text) {
              chunks.push({ id: `${novelId}-${chunks.length}`, content: `[${ch.title}] ${text}`, chapterIndex: ch.index });
            }
            pos += chunkSize - overlap;
          }
        }
        onProgress?.(`正在分块 ${Math.min(start + BATCH, chapterCount)}/${chapterCount} 章...`);
        // 让出事件循环，保持 UI 响应
        if (start + BATCH < chapterCount) await new Promise(ok => setTimeout(ok, 0));
      }
    }

    ragLog(`开始构建索引: ${chunks.length}片段 · 引擎: ${engine}`);

    if (isEmbeddingEngine(engine)) {
      onProgress?.("正在加载嵌入模型...");
      ragLog(`加载嵌入模型: ${engine}...`);
      const emb = new EmbeddingRetriever(engine);
      await emb.init(novelId, chunks, (p: EmbeddingProgress) => {
        if (p.phase === "encoding" && p.current != null && p.total != null) {
          onProgress?.(`正在编码文本 (${p.current}/${p.total})...`);
        } else if (p.phase === "done") {
          onProgress?.("编码完成");
        }
      });
      ragLog(`编码完成: ${chunks.length}片段 · ${(Date.now() - t0) / 1000}s`);

      // init 可能静默失败（服务器不可达/索引未就绪时早退，向量为空）：
      // 空对象也是 truthy，一旦写入 indexCache，本会话内所有后续调用都会
      // 命中它且永不重试，检索静默退化为空结果。
      // 仅在确有输入时才判定失败（空书构建本就没有向量）
      if (chunks.length > 0 && emb.vectors.length === 0) {
        throw new Error("嵌入索引初始化失败（未获得向量），请稍后重试");
      }

      const entry: IndexEntry = { novelId, engine, retriever: new Retriever(chunks), embedding: emb, chunkCount: chunks.length, buildTime: Date.now() - t0 };
      indexCache.set(cacheKey, entry);
      return emb;
    } else {
      onProgress?.("正在构建 TF-IDF 索引...");
      const buildStart = Date.now(); // 向量构建单独计时，不含分块时间
      const retriever = await Retriever.buildAsync(chunks, (phase, cur, total) => {
        const pct = Math.round((cur / total) * 100);
        const elapsed = (Date.now() - buildStart) / 1000;
        const estimated = cur > 0 ? Math.ceil(elapsed / cur * (total - cur)) : 0;
        const timeStr = estimated > 0 ? `（约 ${estimated} 秒）` : "";
        onProgress?.(`${phase} ${pct}%${timeStr}`);
      });
      ragLog(`TF-IDF 索引就绪: ${chunks.length}片段 · ${(Date.now() - t0)}ms`);

      // 持久化到 ragCache（下次直接加载，无需重新构建）
      // 配额不足时自动降级清理并重试
      const { vectorsBuffer, extraData } = retriever.toCache();
      await withQuotaRetry(async () => {
        await db.ragCache.put({
          id: cacheKey, novelId, engine: "tfidf",
          vectorsBuffer, chunks, dim: 128, chunkCount: chunks.length,
          extraData, createdAt: Date.now(), lastAccessed: Date.now(), accessCount: 1,
        });
      });
      useRAGStore.getState().addCachedKey(cacheKey);
      useRAGStore.getState().addLruKey(cacheKey);
      // 登记 LRU（同上：按 Float64 文档向量真实驻留计尺寸）
      lruAdd(cacheKey, [], chunks, 128, chunks.length * 128 * 8);
      ragLog(`TF-IDF 已缓存: ${chunks.length}片段`);
      // 清理超限缓存（保护刚写入的这本，见 R-26）
      await enforceIndexedDBQuota([novelId]);

      const entry: IndexEntry = { novelId, engine, retriever, chunkCount: chunks.length, buildTime: Date.now() - t0 };
      indexCache.set(cacheKey, entry);
      return retriever;
    }
  } finally {
    buildingNow.delete(cacheKey);
  }
}

export function getRetriever(novelId: string, engine: string): Retriever | undefined {
  return indexCache.get(`${novelId}-${engine}`)?.retriever;
}

export function getEmbeddingMeta(novelId: string, engine: string) {
  const e = indexCache.get(`${novelId}-${engine}`);
  if (!e?.embedding) return null;
  return { chunkCount: e.embedding.chunkCount, dim: e.embedding.vectorDim, buildTime: e.buildTime };
}

export { getEmbeddingMeta as getBGEMeta };

export async function clearCache(novelId?: string, engine?: string) {
  // 清掉检索材料的那一只手，必须把"追问装配好的那段检索正文"一起清掉（R3-15）：那叠文字是
  // 从即将作废的索引里捞出来的，留着它，同话题的下一问就会引用到旧切法／旧内容的章节段。
  // 三个分支（单引擎／整本／全站）都在这一句里覆盖：给了 novelId 只清那一本，没给就是全站清。
  invalidateQaContext(novelId);
  const store = useRAGStore.getState();
  if (novelId && engine) {
    // Clear specific novel+engine
    const key = `${novelId}-${engine}`;
    const entry = indexCache.get(key);
    if (entry) {
      entry.embedding?.dispose();
      lruDelete(key);
      indexCache.delete(key);
    }
    chunksMemCache.delete(key);
    clearingKeys.add(key);
    try {
      await db.ragCache.delete(key);
    } catch (e) {
      console.warn("[rag] delete cache failed:", e);
    } finally {
      clearingKeys.delete(key);
      updateRagCacheSize();
    }
    store.removeCachedKey(key);
    store.removeLruKey(key);
  } else if (novelId) {
    // Clear all engines for a novel
    // 第七轮 P2：键清单不能只看 indexCache——新开会话（内存空、cachedKeys 已由挂载种子
    // 填好）时重导换编码，这里清掉 IDB 全部行却一个 cachedKey 都不摘：书架「已缓存」
    // 徽章说假话，还把自动下载腿挡在假键上。键集＝内存里那本 ∪ IDB 里那本。
    const keysToDelete = new Set<string>();
    for (const [key, entry] of indexCache) {
      if (entry.novelId === novelId) keysToDelete.add(key);
    }
    try {
      for (const key of await db.ragCache.where("novelId").equals(novelId).primaryKeys()) {
        keysToDelete.add(String(key));
      }
    } catch (e) {
      console.warn("[rag] 读 IDB 键集失败，按内存清单清:", e);
    }
    // 标记正在清除，防止 buildIndex 加载到旧数据
    for (const key of keysToDelete) clearingKeys.add(key);
    for (const key of keysToDelete) {
      const entry = indexCache.get(key);
      entry?.embedding?.dispose();
      lruDelete(key);
      indexCache.delete(key);
      chunksMemCache.delete(key);
      store.removeCachedKey(key);
      store.removeLruKey(key);
    }
    try {
      await db.ragCache.where("novelId").equals(novelId).delete();
    } catch (e) {
      console.warn("[rag] delete novel cache failed:", e);
    } finally {
      for (const key of keysToDelete) clearingKeys.delete(key);
      updateRagCacheSize();
    }
  } else {
    // Clear everything
    const allKeys = [...indexCache.keys()];
    for (const key of allKeys) clearingKeys.add(key);
    for (const [key, entry] of indexCache) {
      entry.embedding?.dispose();
      lruDelete(key);
      store.removeCachedKey(key);
      store.removeLruKey(key);
    }
    indexCache.clear();
    chunksMemCache.clear();
    try {
      await db.ragCache.clear();
    } catch (e) {
      console.warn("[rag] clear cache failed:", e);
    } finally {
      for (const key of allKeys) clearingKeys.delete(key);
      store.updateRagCacheSize(0);
    }
  }
}

// chunks 内存缓存：避免每次搜索都从 IndexedDB 读取全部 chunks
// LRU 淘汰：最多缓存 20 个小说的 chunks
const MAX_CHUNKS_CACHE = 20;
const chunksMemCache = new Map<string, Map<string, Chunk>>();

function touchChunksCache(key: string) {
  // Move to end (most recently used) by re-inserting
  const val = chunksMemCache.get(key);
  if (val) {
    chunksMemCache.delete(key);
    chunksMemCache.set(key, val);
  }
  // Evict oldest entries if over limit
  while (chunksMemCache.size > MAX_CHUNKS_CACHE) {
    const oldest = chunksMemCache.keys().next().value;
    if (oldest) chunksMemCache.delete(oldest);
  }
}

/** 从 IndexedDB ragCache 按需加载 chunks（带内存缓存） */
async function loadChunksFromCache(novelId: string, engine: string): Promise<Map<string, Chunk>> {
  const cacheKey = `${novelId}-${engine}`;
  const cached = chunksMemCache.get(cacheKey);
  if (cached) {
    touchChunksCache(cacheKey);
    return cached;
  }

  const record = await db.ragCache.get(cacheKey);
  const chunks = record ? normalizeChunks(record.chunks) : [];
  const chunkMap = new Map(chunks.map(c => [c.id, c]));
  chunksMemCache.set(cacheKey, chunkMap);
  touchChunksCache(cacheKey);
  return chunkMap;
}

export async function retrieveRelevant(
  novelId: string,
  query: string,
  topK?: number,
  engine?: string,
  opts?: { signal?: AbortSignal }
): Promise<string> {
  const effectiveEngine = engine || useRAGStore.getState().engine;
  const entry = indexCache.get(`${novelId}-${effectiveEngine}`);
  if (!entry) return "";

  const k = topK ?? useRAGStore.getState().getTopK(entry.chunkCount);

  if (isEmbeddingEngine(entry.engine) && entry.embedding) {
    const results = await entry.embedding.search(query, k, opts);
    if (results.length > 0) {
      return results.map((r) => `[相关度: ${r.score.toFixed(3)}] ${r.chunk.content}`).join("\n\n---\n\n");
    }
    // Embedding search returned empty — fall back to TF-IDF
    ragLog("向量检索为空, 降级为 TF-IDF");
  }

  await entry.retriever.buildDocsIfNeeded();
  const results = entry.retriever.search(query, k);
  // 优先用 retriever 自身持有的 chunks（与 search 返回的 id 同源）；IDB chunkMap
  // 的 id 体系可能不同（本地构建 vs 服务端下载），仅作兜底
  const parts = results
    .map((r) => entry.retriever.getChunkById(r.id)?.content || "")
    .filter(Boolean);
  if (parts.length === 0) {
    const chunkMap = await loadChunksFromCache(novelId, effectiveEngine);
    parts.push(...results.map((r) => chunkMap.get(r.id)?.content || "").filter(Boolean));
  }
  return parts.join("\n\n---\n\n");
}

export async function retrieveRelevantWithDetails(
  novelId: string,
  query: string,
  topK?: number,
  engine?: string,
  opts?: { signal?: AbortSignal }
): Promise<{ text: string; results: { content: string; score: number }[]; engine: string }> {
  const effectiveEngine = engine || useRAGStore.getState().engine;
  const entry = indexCache.get(`${novelId}-${effectiveEngine}`);
  if (!entry) {
    // 云端那一路（件三）：本机索引没条目时先问云端有没有这本书的向量。
    // 必须在这个早退**之前**插——否则纯网页用户（从没建过本机索引）永远走不到云端。
    const fromCloud = await searchViaCloud(novelId, query, topK, { ...opts, engineId: effectiveEngine });
    if (fromCloud) return fromCloud;
    return { text: "", results: [], engine: "none" };
  }

  const k = topK ?? useRAGStore.getState().getTopK(entry.chunkCount);

  if (isEmbeddingEngine(entry.engine) && entry.embedding) {
    const results = await entry.embedding.search(query, k, opts);
    if (results.length > 0) {
      return {
        engine: entry.engine,
        text: results.map((r) => `[相关度: ${r.score.toFixed(3)}] ${r.chunk.content}`).join("\n\n---\n\n"),
        results: results.map((r) => ({ content: r.chunk.content, score: r.score })),
      };
    }
    // Embedding search returned empty (server offline for encoding) — fall back to TF-IDF
    ragLog("向量检索为空, 降级为 TF-IDF");
  }

  await entry.retriever.buildDocsIfNeeded();
  const results = entry.retriever.search(query, k);
  // 同 retrieveRelevant：优先 retriever 同源 chunks，IDB chunkMap 仅兜底
  let mapped = results
    .map((r) => {
      const chunk = entry.retriever.getChunkById(r.id);
      return chunk ? { content: chunk.content, score: r.score } : null;
    })
    .filter(Boolean) as { content: string; score: number }[];
  if (mapped.length === 0) {
    const chunkMap = await loadChunksFromCache(novelId, effectiveEngine);
    mapped = results
      .map((r) => {
        const chunk = chunkMap.get(r.id);
        return chunk ? { content: chunk.content, score: r.score } : null;
      })
      .filter(Boolean) as { content: string; score: number }[];
  }
  return {
    engine: "tfidf",
    text: mapped.map((r) => `[TF-IDF] ${r.content}`).join("\n\n---\n\n"),
    results: mapped,
  };
}

/**
 * Retrieve relevant text filtered by chapter range (0-based inclusive).
 * Chunks without chapterIndex are included (backward compatibility).
 */
export async function retrieveRelevantForRange(
  novelId: string,
  query: string,
  fromChapter: number,
  toChapter: number,
  topK?: number,
  engine?: string,
  opts?: { signal?: AbortSignal }
): Promise<{ text: string; results: { content: string; score: number }[]; engine: string }> {
  const effectiveEngine = engine || useRAGStore.getState().engine;
  const entry = indexCache.get(`${novelId}-${effectiveEngine}`);
  if (!entry) return { text: "", results: [], engine: "none" };

  const k = topK ?? useRAGStore.getState().getTopK(entry.chunkCount);
  // 索引里存在章节索引时，缺失 chapterIndex 的 chunk 必须排除：旧实现把它们
  // 一律算作"在范围内"，于是"只检索第 N–M 章"会静默返回全书内容并被写成
  // 该范围的总结（round 2 R-32/R-33）。整份索引都没有章节索引时（老数据）
  // 才放弃过滤，但要留下日志。
  const rangeCapable = (entry.embedding?.supportsChapterRange() ?? false)
    || entry.retriever.supportsChapterRange();
  if (!rangeCapable) {
    ragLog(`范围检索降级为全书检索：${novelId.slice(0, 8)} 的索引不含 chapterIndex（旧数据），建议重新构建`);
  }
  const inRange = (ci?: number) =>
    !rangeCapable || (typeof ci === "number" && ci >= fromChapter && ci <= toChapter);

  if (isEmbeddingEngine(entry.engine) && entry.embedding) {
    const allResults = await entry.embedding.search(query, k * 3, opts); // fetch extra to compensate for filtering
    const results = allResults.filter((r) => inRange(r.chunk.chapterIndex)).slice(0, k);
    if (results.length > 0) {
      return {
        engine: entry.engine,
        text: results.map((r) => `[相关度: ${r.score.toFixed(3)}] ${r.chunk.content}`).join("\n\n---\n\n"),
        results: results.map((r) => ({ content: r.chunk.content, score: r.score })),
      };
    }
    ragLog("向量检索为空, 降级为 TF-IDF");
  }

  await entry.retriever.buildDocsIfNeeded();
  const allResults = entry.retriever.search(query, k * 3);
  // 同 retrieveRelevant：优先 retriever 同源 chunks，IDB chunkMap 仅兜底
  const resolveChunk = (id: string): Chunk | undefined => {
    const own = entry.retriever.getChunkById(id);
    if (own) return own;
    return chunksFallbackMap?.get(id);
  };
  let chunksFallbackMap: Map<string, Chunk> | null = null;
  let mapped = allResults
    .map((r) => {
      const chunk = resolveChunk(r.id);
      if (!chunk || !inRange(chunk.chapterIndex)) return null;
      return { content: chunk.content, score: r.score };
    })
    .filter(Boolean) as { content: string; score: number }[];
  if (mapped.length === 0) {
    chunksFallbackMap = await loadChunksFromCache(novelId, effectiveEngine);
    mapped = allResults
      .map((r) => {
        const chunk = resolveChunk(r.id);
        if (!chunk || !inRange(chunk.chapterIndex)) return null;
        return { content: chunk.content, score: r.score };
      })
      .filter(Boolean) as { content: string; score: number }[];
  }
  return {
    engine: "tfidf",
    text: mapped.slice(0, k).map((r) => `[TF-IDF] ${r.content}`).join("\n\n---\n\n"),
    results: mapped.slice(0, k),
  };
}
