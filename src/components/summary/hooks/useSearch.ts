/**
 * useSearch hook - 语义搜索逻辑
 * 从 SummaryPanel.tsx 中提取
 */

import { useState, useCallback, useRef } from "react";
import { buildIndex, retrieveRelevantWithDetails, checkAndDownloadIfReady } from "@/rag/index";
import { isEmbeddingEngine } from "@/rag/engines";
import { useRAGStore } from "@/stores/rag-store";
import { loadNovel } from "@/db/repositories";

interface UseSearchOptions {
  /** 小说 ID */
  novelId: string;
  /** 章节列表 */
  chapters: { id: string; title: string; content: string }[];
}

interface SearchResult {
  content: string;
  score: number;
}

interface UseSearchReturn {
  /** 搜索查询 */
  searchQuery: string;
  /** 设置搜索查询 */
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  /** 搜索结果 */
  searchResults: SearchResult[];
  /** 使用的搜索引擎 */
  searchEngine: string;
  /** 是否正在搜索 */
  searchLoading: boolean;
  /** 搜索错误 */
  searchError: string | null;
  /** 执行搜索 */
  handleSearch: () => Promise<void>;
  /** 清除搜索结果 */
  clearSearch: () => void;
}

export function useSearch({
  novelId,
  chapters,
}: UseSearchOptions): UseSearchReturn {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchEngine, setSearchEngine] = useState<string>("none");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const engine = useRAGStore((s) => s.engine);
  const abortRef = useRef<AbortController | null>(null);

  // 执行搜索（取消上一次未完成的搜索）
  const handleSearch = useCallback(async () => {
    if (!searchQuery.trim()) return;
    // 取消上一次搜索
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setSearchLoading(true);
    setSearchError(null);

    try {
      let searchEngine = engine;
      if (isEmbeddingEngine(searchEngine)) {
        try {
          await buildIndex(novelId, chapters, searchEngine, undefined, { cacheOnly: true });
        } catch {
          // R6C-2：本机没索引先问云端有没有这本书的向量（"件三"）。那一路原先挂在
          // retrieveRelevantWithDetails 的 `!entry` 分支上，而所有调用方检索前都先建好了
          // entry ⇒ 生产上不可达。这里接进真实链路：云端有（engine "cloud"）就直接用；
          // 也没有/失败才落 TF-IDF。abort 要如实返回，不许把"取消了"当"云端也没有"。
          try {
            const fromCloud = await retrieveRelevantWithDetails(novelId, searchQuery.trim(), 10, searchEngine, {
              signal: controller.signal,
            });
            if (fromCloud.engine === "cloud") {
              if (controller.signal.aborted) return;
              setSearchResults(fromCloud.results);
              setSearchEngine(fromCloud.engine);
              return;
            }
          } catch {
            if (controller.signal.aborted) return;
            // 云端那一路也失败：问服务器有没有现成索引（R6C-3）
          }
          // R6C-3：本机没索引、云端也没有 ⇒ 最后问一次服务器有没有**已构建好**的索引；
          // 有就下载装填、检索仍走嵌入引擎。只下载、不触发构建——搜索那一下不该
          // 背起一次分钟级的服务器构建（那是面板「立即构建」的活）。
          try {
            const downloaded = await checkAndDownloadIfReady(novelId, searchEngine);
            if (downloaded) {
              await buildIndex(novelId, chapters, searchEngine, undefined, { cacheOnly: true });
            } else {
              searchEngine = "tfidf";
            }
          } catch {
            searchEngine = "tfidf";
          }
        }
      }

      if (searchEngine === "tfidf") {
        let buildChapters = chapters;
        const hasEmptyContent = chapters.some(ch => !ch.content);
        if (hasEmptyContent) {
          const fullNovel = await loadNovel(novelId, undefined, true);
          if (fullNovel) buildChapters = fullNovel.chapters;
        }
        await buildIndex(novelId, buildChapters, "tfidf");
      }

      if (controller.signal.aborted) return; // 已被新搜索取消
      // 取消信号一路带进检索：只丢结果不停工，等于白烧一次查询编码
      const detail = await retrieveRelevantWithDetails(novelId, searchQuery.trim(), 10, searchEngine, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return; // 结果已过期
      setSearchResults(detail.results);
      setSearchEngine(detail.engine);
    } catch (e) {
      if (controller.signal.aborted) return; // 取消的搜索不显示错误
      setSearchError(e instanceof Error ? e.message : "搜索失败");
    } finally {
      if (!controller.signal.aborted) setSearchLoading(false);
    }
  }, [searchQuery, novelId, chapters, engine]);

  // 清空不只是抹干界面：在飞的那一趟必须一起掐掉，否则它回来会把上一本的结果铺上去
  const clearSearch = useCallback(() => {
    abortRef.current?.abort();
    setSearchQuery("");
    setSearchResults([]);
    setSearchEngine("none");
    setSearchError(null);
    // 被掐掉那趟的 finally 只关"没被取消的"转圈，这一笔得替它做
    setSearchLoading(false);
  }, []);

  return {
    searchQuery,
    setSearchQuery,
    searchResults,
    searchEngine,
    searchLoading,
    searchError,
    handleSearch,
    clearSearch,
  };
}
