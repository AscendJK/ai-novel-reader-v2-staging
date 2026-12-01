import { create } from "zustand";
import { ENGINES, type EngineId } from "@/rag/engines";
// 第七轮 P3 键账本族：口味五枚走 prefs 的按人机制（readPref 自带裸键懒迁）
import { readPref, writePref } from "@/lib/prefs";
import { invalidateQaContext } from "@/rag/qa-context-cache";

// Migration: old short engine IDs → new full Xenova paths
// 2026-12-01：默认引擎从 bge-small（512 维）升到 bge-base（768 维）。老用户存着的
// `Xenova/bge-small-zh-v1.5` **已退役**（服务端白名单不再收它，发过去会 400），
// 所以旧值一并迁到新引擎——否则升级后第一次点「构建」直接失败。
const ENGINE_ID_MIGRATION: Record<string, string> = {
  "bge-small-zh": "Xenova/bge-base-zh-v1.5",
  "Xenova/bge-small-zh-v1.5": "Xenova/bge-base-zh-v1.5",
  "bge-base-zh": "Xenova/bge-base-zh-v1.5",
  "gte-small": "Xenova/gte-small",
};

/** 默认引擎：与 `src/rag/engines.ts` / `server/lib/engine-config.js` 同一只 */
const DEFAULT_RAG_ENGINE: EngineId = "Xenova/bge-base-zh-v1.5";

function loadPref(): EngineId {
  try {
    const stored = readPref("novel-reader-rag-engine");
    if (stored && stored.length > 0) {
      // Migrate old short keys to new full paths
      const migrated = ENGINE_ID_MIGRATION[stored] || stored;
      if (migrated !== stored) {
        writePref("novel-reader-rag-engine", migrated);
      }
      // 兜底：落盘的值万一不在当前白名单里（退役引擎、手改过、未来再换引擎），
      // 一律回落到默认引擎——否则这一发会带着服务端不认的 id 去建库，直接 400。
      if (migrated in ENGINES) return migrated;
    }
  } catch { /* ignore */ }
  return DEFAULT_RAG_ENGINE;
}

function loadSavedModels(): { key: string; name: string; size: string }[] {
  try {
    const stored = readPref("novel-reader-rag-custom-models");
    return stored ? JSON.parse(stored) : [];
  } catch { return []; }
}

function saveModels(models: { key: string; name: string; size: string }[]) {
  try {
    writePref("novel-reader-rag-custom-models", JSON.stringify(models));
  } catch { /* ignore */ }
}

function loadCacheSize(): number {
  try {
    const v = parseInt(readPref("novel-reader-rag-cache-mb") || "", 10);
    return (v >= 100 && v <= 500) ? v : 100;
  } catch { return 100; }
}

export interface TopKTier { maxChunks: number; topK: number; }

const DEFAULT_TOPK_TIERS: TopKTier[] = [
  { maxChunks: 200, topK: 15 },
  { maxChunks: 1000, topK: 30 },
  { maxChunks: 5000, topK: 50 },
  { maxChunks: Infinity, topK: 80 },
];
const DEFAULT_TOPK = 30;

function loadTopKConfig(): { default: number; tiers: TopKTier[] } {
  try {
    const stored = readPref("novel-reader-topk-config");
    if (stored) {
      const parsed = JSON.parse(stored);
      if (typeof parsed.default === "number" && Array.isArray(parsed.tiers)) {
        const tiers = parsed.tiers.map((t: TopKTier) => ({
          ...t,
          maxChunks: t.maxChunks === 0 ? Infinity : t.maxChunks,
        }));
        tiers.sort((a: TopKTier, b: TopKTier) => a.maxChunks - b.maxChunks);
        return { default: parsed.default, tiers };
      }
    }
  } catch { /* ignore */ }
  return { default: DEFAULT_TOPK, tiers: DEFAULT_TOPK_TIERS };
}

function saveTopKConfig(config: { default: number; tiers: TopKTier[] }) {
  try {
    const serializable = {
      ...config,
      tiers: config.tiers.map((t) => ({ ...t, maxChunks: t.maxChunks === Infinity ? 0 : t.maxChunks })),
    };
    writePref("novel-reader-topk-config", JSON.stringify(serializable));
  } catch { /* ignore */ }
}

// ── Downloaded models tracking ──

function loadDownloadedModels(): Set<string> {
  try {
    const stored = readPref("novel-reader-downloaded-models");
    return stored ? new Set(JSON.parse(stored)) : new Set();
  } catch { return new Set(); }
}

function saveDownloadedModels(models: Set<string>) {
  try { writePref("novel-reader-downloaded-models", JSON.stringify([...models])); } catch { /* ignore */ }
}

// ── State interface ──

interface RAGState {
  engine: EngineId;
  savedCustomModels: { key: string; name: string; size: string }[];
  downloadedModels: Set<string>;  // models downloaded and cached in browser
  currentDownload: string | null; // modelKey currently being downloaded, null if idle
  downloadProgress: string;       // progress text e.g. "tokenizer 0.5/2.1MB (24%)"
  cacheSizeMB: number;
  ragCacheSizeBytes: number;
  cachedKeys: Set<string>;
  lruKeys: Set<string>;
  indexLoadingKeys: Set<string>;
  topKDefault: number;
  topKTiers: TopKTier[];
  setEngine: (e: EngineId, name?: string, size?: string) => void;
  setSavedCustomModels: (models: { key: string; name: string; size: string }[]) => void;
  removeSavedModel: (key: string) => void;
  setCacheSizeMB: (size: number) => void;
  updateRagCacheSize: (bytes: number) => void;
  addCachedKey: (key: string) => void;
  removeCachedKey: (key: string) => void;
  hasCachedKey: (key: string) => boolean;
  addLruKey: (key: string) => void;
  removeLruKey: (key: string) => void;
  addIndexLoadingKey: (key: string) => void;
  removeIndexLoadingKey: (key: string) => void;
  setCurrentDownload: (modelKey: string | null) => void;
  setDownloadProgress: (progress: string) => void;
  addDownloadedModel: (modelKey: string) => void;
  removeDownloadedModel: (modelKey: string) => void;
  isModelDownloaded: (modelKey: string) => boolean;
  setTopKDefault: (val: number) => void;
  setTopKTiers: (tiers: TopKTier[]) => void;
  resetTopKConfig: () => void;
  getTopK: (chunkCount: number) => number;
}

const _topKConfig = loadTopKConfig();

/**
 * 第八轮 P2：登录后 RAG 口味重读。engine/savedCustomModels/downloadedModels/cacheSize
 * 四格在模块加载时按"当时的身份"读了一次——登出重登（本页不 reload）后仍挂着上一套
 * （症状：engine 回裸键默认，tfidf 被别的引擎顶掉）。换身份处与 rehydrateTTSPrefs
 * 同一批调用。
 */
export function rehydrateRAGPrefs(): void {
  useRAGStore.setState({
    engine: loadPref(),
    savedCustomModels: loadSavedModels(),
    downloadedModels: loadDownloadedModels(),
    cacheSizeMB: loadCacheSize(),
  });
}

export const useRAGStore = create<RAGState>((set, get) => ({
  engine: loadPref(),
  savedCustomModels: loadSavedModels(),
  downloadedModels: loadDownloadedModels(),
  currentDownload: null,
  downloadProgress: "",
  cacheSizeMB: loadCacheSize(),
  ragCacheSizeBytes: 0,
  cachedKeys: new Set<string>(),
  lruKeys: new Set<string>(),
  indexLoadingKeys: new Set<string>(),
  topKDefault: _topKConfig.default,
  topKTiers: _topKConfig.tiers,

  setEngine: (engine, name, size) => {
    // 第七轮 P3：换引擎失效问答上下文缓存——旧形状只 clearCache 清，引擎切了缓存里的
    // 检索正文还是旧引擎切的段（同话题追问最多 3 问都在用旧引擎的段落）
    try { invalidateQaContext(); } catch { /* ignore */ }
    try { writePref("novel-reader-rag-engine", engine); } catch { /* ignore */ }
    if (name && engine.includes("/")) {
      const models = get().savedCustomModels;
      if (!models.some((m) => m.key === engine)) {
        const updated = [...models, { key: engine, name, size: size || "?" }];
        saveModels(updated);
        set({ engine, savedCustomModels: updated });
        return;
      }
    }
    set({ engine });
  },

  setSavedCustomModels: (models) => {
    saveModels(models);
    set({ savedCustomModels: models });
  },

  removeSavedModel: (key) => {
    const updated = get().savedCustomModels.filter((m) => m.key !== key);
    saveModels(updated);
    set({ savedCustomModels: updated });
  },

  setCacheSizeMB: (size) => {
    const clamped = Math.max(100, Math.min(500, size));
    try { writePref("novel-reader-rag-cache-mb", String(clamped)); } catch { /* ignore */ }
    set({ cacheSizeMB: clamped });
  },

  updateRagCacheSize: (bytes) => set({ ragCacheSizeBytes: bytes }),

  addCachedKey: (key) => {
    const current = get().cachedKeys;
    if (current.has(key)) return; // Already exists, skip
    const next = new Set(current);
    next.add(key);
    set({ cachedKeys: next });
  },

  removeCachedKey: (key) => {
    const current = get().cachedKeys;
    if (!current.has(key)) return; // Already absent, skip
    const next = new Set(current);
    next.delete(key);
    set({ cachedKeys: next });
  },

  hasCachedKey: (key) => get().cachedKeys.has(key),

  addLruKey: (key) => {
    const current = get().lruKeys;
    if (current.has(key)) return;
    const next = new Set(current);
    next.add(key);
    set({ lruKeys: next });
  },

  removeLruKey: (key) => {
    const current = get().lruKeys;
    if (!current.has(key)) return;
    const next = new Set(current);
    next.delete(key);
    set({ lruKeys: next });
  },

  addIndexLoadingKey: (key) => {
    const current = get().indexLoadingKeys;
    if (current.has(key)) return;
    const next = new Set(current);
    next.add(key);
    set({ indexLoadingKeys: next });
  },

  removeIndexLoadingKey: (key) => {
    const current = get().indexLoadingKeys;
    if (!current.has(key)) return;
    const next = new Set(current);
    next.delete(key);
    set({ indexLoadingKeys: next });
  },

  setCurrentDownload: (modelKey) => set({ currentDownload: modelKey }),
  setDownloadProgress: (progress) => set({ downloadProgress: progress }),

  addDownloadedModel: (modelKey) => {
    const current = get().downloadedModels;
    if (current.has(modelKey)) return;
    const next = new Set(current);
    next.add(modelKey);
    saveDownloadedModels(next);
    set({ downloadedModels: next });
  },

  removeDownloadedModel: (modelKey) => {
    const current = get().downloadedModels;
    if (!current.has(modelKey)) return;
    const next = new Set(current);
    next.delete(modelKey);
    saveDownloadedModels(next);
    set({ downloadedModels: next });
  },

  isModelDownloaded: (modelKey) => get().downloadedModels.has(modelKey),

  setTopKDefault: (val) => {
    const clamped = Math.max(1, Math.min(200, Math.round(val)));
    const config = { default: clamped, tiers: get().topKTiers };
    saveTopKConfig(config);
    set({ topKDefault: clamped });
  },

  setTopKTiers: (tiers) => {
    const config = { default: get().topKDefault, tiers };
    saveTopKConfig(config);
    set({ topKTiers: tiers });
  },

  resetTopKConfig: () => {
    saveTopKConfig({ default: DEFAULT_TOPK, tiers: DEFAULT_TOPK_TIERS });
    set({ topKDefault: DEFAULT_TOPK, topKTiers: DEFAULT_TOPK_TIERS });
  },

  getTopK: (chunkCount) => {
    const { topKTiers, topKDefault } = get();
    for (const tier of topKTiers) {
      if (chunkCount <= tier.maxChunks) return tier.topK;
    }
    return topKDefault;
  },
}));
