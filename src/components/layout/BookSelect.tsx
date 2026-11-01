import { useCallback, useRef, useState, useEffect, useMemo } from "react";
import { Upload, BookOpen, Cloud, FolderOpen, FileText, Search } from "lucide-react";
import { useFileParser } from "@/hooks/useFileParser";
import { useNovelStore, getLastOpenedTimes } from "@/stores/novel-store";
import { loadAllNovelMeta, deleteNovel, loadNovel, setNovelContentHash } from "@/db/repositories";
import { sharedDB, getUserDB } from "@/db/database";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatCharCount } from "@/lib/text-utils";
import { useBuildStore, type BuildStatusType } from "@/stores/build-store";
import { broadcast } from "@/lib/broadcast";
import type { BuildStatus } from "@/rag/build-index";

/** 服务器返回的构建状态（字段可选） */
interface ServerBuildStatus {
  status?: BuildStatus;
  message?: string;
  current?: number;
  total?: number;
  queuePosition?: number;
  error?: string;
  chunkCount?: number;
  dim?: number;
}
import { useRAGStore } from "@/stores/rag-store";
import { useUIStore } from "@/stores/ui-store";
import { ensureModelReady } from "@/rag/model-loader";
import { resolveModelKey } from "@/rag/engines";
import { apiFetch } from "@/lib/api-client";
import { cancelNovelTasks } from "@/lib/ai-task-queue";
import { buildAndPollRAGIndex, downloadAndCacheIndex } from "@/rag/build-index";
import { isNoAutoDownload, clearNoAutoDownload } from "@/rag/rag-no-auto-download";
import { onCacheEviction } from "@/rag/rag-cache-utils";
import { enqueuePendingLeave, clearPendingLeave, markCloudDelivered } from "@/sync/pending-leave";
import { clearRetired, markRetired } from "@/sync/retired-books";
import { reuploadNovelToServer } from "@/sync/reupload-novel";
import { clearMissingOnServer, loadMissingOnServer } from "@/sync/server-missing";
import { NovelBuildWindow } from "@/components/common/NovelBuildWindow";
import { NovelCard } from "./NovelCard";
import {
  CloudError,
  CLOUD_ERROR_TEXT,
  cloudFileFromDownload,
  fetchCloudObject,
  listCloudBooks,
  type CloudConfig,
  type CloudListRow,
} from "@/cloud/client";
import { getLiveSession, loadCloudConfig, loadCloudSession } from "@/cloud/auth";
import { cloudPendingText, flushCloudPending } from "@/cloud/write";
import { progressPullText, pullCloudProgress } from "@/cloud/progress";
import { cellPullText, pullCloudCells } from "@/cloud/cell";
import { pullCloudStacks, stackPullText } from "@/cloud/stack";
import { UNSENT_CHANGED_EVENT, flushUnsent, flushUnsentText, loadUnsent, unsentSummaryText, type UnsentEntry } from "@/cloud/unsent";
import { retreatCloudBook, retreatCloudBookText } from "@/cloud/reconcile";
import { dropCloudPending, loadCloudPending, onCloudPendingChanged, type CloudPendingItem } from "@/cloud/pending";
import { HashBackfill } from "@/components/settings/HashBackfill";
import { SoftKickBanner } from "@/components/settings/SoftKickBanner";
import { syncClient } from "@/sync/sync-client";
import type { NovelMeta } from "@/parsers/types";

/**
 * iOS 检测：iOS Safari / iOS 版 Edge 的文件选择器会严格遵循 accept 属性，
 * 导致没有关联 App 的 .txt/.epub 被置灰无法选择。
 * 因此在 iOS 上不设置 accept，让所有文件可选，选入后再由 processFiles 过滤。
 * 兼容 iPad 桌面模式（UA 不含 iPad，但为 Mac 平台标识 + 支持触摸）。
 */
const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/**
 * 哪些文件算一本小说。**唯一出处**：`processFiles` 与文件夹确认面板都读它——
 * 两处各写一遍就会漂，面板说的本数与真解析的次数就对不上（那条判据钉的就是这件事）。
 */
const isNovelFile = (f: File) => f.name.endsWith(".txt") || f.name.endsWith(".epub");

/**
 * 一次要从文件夹里导超过这么多本时，确认按钮先锁着，必须显式勾一下（制作人 2026-09-28 拍的量）。
 * 边界按"超过 50 才要勾"算：50 本不多那一次点击。
 */
const FOLDER_IMPORT_ACK_MIN = 50;

/** 服务器返回的小说数据类型 */
interface ServerNovel {
  id: string;
  title: string;
  author?: string;
  fileName: string;
  fileFormat: "txt" | "epub";
  totalChars: number;
  chapterCount: number;
  createdAt: number;
  updatedAt: number;
  joined?: boolean;
  // 服务器列表白名单本来就下发（database.js listNovels）；join 落库必须带上，
  // 否则这本书的五格在云腿全部按 no_hash 静默跳过（R6A-2）。
  contentHash?: string;
}

export function BookSelect() {
  const { parseFile, isParsing, progress, error: parseError, warning: parseWarning } = useFileParser();
  const setCurrentNovel = useNovelStore((s) => s.setCurrentNovel);
  const readingPositions = useNovelStore((s) => s.readingPositions);
  const addNovel = useNovelStore((s) => s.addNovel);
  const lastOpenedVersion = useNovelStore((s) => s.lastOpenedVersion);
  const [savedNovels, setSavedNovels] = useState<NovelMeta[]>([]);
  const [serverNovels, setServerNovels] = useState<ServerNovel[]>([]);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const buildPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [batchParsing, setBatchParsing] = useState(false);
  const [txtEncoding, setTxtEncoding] = useState("auto");
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  /**
   * 「先算后动」：`webkitdirectory` 那一支选完先只把这一批摊在界面上，确认之后才落库。
   * 只这一支有闸——多选与拖拽是用户一只只挑出来的，加闸只会让常用路径多一次点击。
   */
  const [pendingFolder, setPendingFolder] = useState<{ files: File[]; bytes: number } | null>(null);
  const [folderAck, setFolderAck] = useState(false);
  /** 取消之后的回执（"这一批我没导"也得在界面说一声，别让人以为还在跑） */
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * H7（2026-10-15 夜）：**架上有、服务器上没有**那几本的读数。检测与那个确认框在同步那一趟里
   * （`useSyncOrchestration` 的 bootTrip），这里只**读本机那份**（挂载读一次、不发请求）＋给一颗可逆入口。
   */
  const [serverMissing, setServerMissing] = useState<string[]>([]);

  /**
   * 云端书库那一档（口径 ㉒：整块可选）。这一组状态**只读本机**：
   * `cloudCfg`／`cloudSignedIn` 来自 IndexedDB，读它们不发任何请求。
   * 真正会打公网的只有 `scanCloud` 与 `handleCloudImport` 两只手，两边都在最前面查开关。
   */
  const [cloudCfg, setCloudCfg] = useState<CloudConfig | null>(null);
  const [cloudSignedIn, setCloudSignedIn] = useState(false);
  const [cloudBooks, setCloudBooks] = useState<CloudListRow[]>([]);
  const [cloudScanned, setCloudScanned] = useState(false);
  const [cloudListing, setCloudListing] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudPulling, setCloudPulling] = useState<string | null>(null);
  /** 「这一本书架上已经有了，我没重复导」——回执留在云端这一段里，别甩到页面顶上 */
  const [cloudNotice, setCloudNotice] = useState<string | null>(null);
  /**
   * 还没上云的那几本（口径 ㉖-A：失败挂着、手动补发）。这一份**只读本机**（`sharedDB.settings`
   * 的 `cloud-pending:${user}` ＋本用户库里的待传字节），挂载时读一次不发任何公网请求。
   */
  const [cloudPending, setCloudPending] = useState<CloudPendingItem[]>([]);
  const [cloudFlushing, setCloudFlushing] = useState(false);
  /**
   * E4（2026-10-15 夜「E4 走 1」）：那五格（进度／笔记／摘要／地图／图谱）的**待补推账**。
   * 与上面那一份的区别：那一份是"原文没传上去"，这一份是"原文在云上，但那几格小数据没推上去"
   * （掉线期间改的）。同一只「补发」管两本账；这一份也只读本机，挂载时读一次、不发请求。
   */
  const [cloudUnsent, setCloudUnsent] = useState<UnsentEntry[]>([]);
  /** 会话里"我是谁"（`userSub`）：共享池里要分得出「我传的」与「别人传的」（口径 ㉚㉜） */
  const [cloudMe, setCloudMe] = useState("");

  /**
   * 挂载只读本机：配置与会话都从 `sharedDB.settings` 拿，**这一趟一发请求都不许往外走**
   * （口径 ⑩／㉒，判据 §19-D-2）。所以这里用 `loadCloudSession`（纯本机）而不是
   * `getLiveSession`——后者在临近过期时会真发一发 refresh，那属于"用户点了读取"之后才该发生的事。
   */
  useEffect(() => {
    let alive = true;
    (async () => {
      if (alive) setServerMissing(loadMissingOnServer());
      const cfg = await loadCloudConfig();
      if (!alive) return;
      setCloudCfg(cfg);
      if (cfg.enabled === true) {
        const session = await loadCloudSession();
        if (alive) setCloudSignedIn(!!session);
        const pending = await loadCloudPending();
        if (alive) setCloudPending(pending);
        if (alive) setCloudUnsent(loadUnsent());
      }
    })();
    return () => { alive = false; };
  }, []);

  // 待补推账在后台（面板卸载后的防抖推）变化时，书架上那行要当场跟着变，不必等重载
  useEffect(() => {
    const onChange = () => setCloudUnsent(loadUnsent());
    window.addEventListener(UNSENT_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(UNSENT_CHANGED_EVENT, onChange);
  }, []);

  /**
   * 后台那一腿上云失败会把这本挂进待传账（㉖-A），但账变了界面不会自己知道——上架那一刻人就在
   * 这一页，`broadcast` 又收不到自己发的消息，所以这里订一句"账变了"。**只重读本机那一份，一发请求都不多发。**
   */
  useEffect(() => onCloudPendingChanged(() => {
    loadCloudPending().then(setCloudPending).catch((err) => console.warn("[cloud] 待传账重读失败:", err));
  }), []);

  // 订阅构建状态变化，触发重渲染
  const builds = useBuildStore((state) => state.builds);

  // Cleanup build polling on unmount
  useEffect(() => {
    const pollRef = buildPollRef;
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  /**
   * 书架的数据源是这个组件自己的 state（不是 novel-store 那份列表），所以"重读一次"
   * 必须落在这里，落在 store 上界面不动。
   */
  const reloadShelf = useCallback(() => {
  	    // 只有在用户登录后才加载数据
  	    if (!localStorage.getItem("sync-username")) return;
  	    loadAllNovelMeta().then((novels) => {
  	      const lastOpened = getLastOpenedTimes();
  	      novels.sort((a, b) => (lastOpened[b.id] || 0) - (lastOpened[a.id] || 0));
  	      setSavedNovels(novels);
  	    }).catch((err) => {
  	      // 读失败就留着原来那份：把书架刷成空，比停在旧列表上更糟
  	      console.error("loadAllNovelMeta failed:", err);
  	    });
  	  }, []);

  useEffect(() => { reloadShelf(); }, [reloadShelf, lastOpenedVersion]);

  // 另一个标签页导入完会喊一声 `data-changed`（`useFileParser.ts` 在 addNovel 之后发）。
  // 同一个用户的 IndexedDB 本来就是同一份库，缺的只是"这一页重读一次"——不接这一声，
  // B 页会一直停在"书架上还没有书"，用户得自己刷新。E8 钉的就是这条。
  useEffect(() => broadcast.onDataChanged(() => reloadShelf()), [reloadShelf]);

  const filteredNovels = useMemo(() => {
    if (!searchQuery.trim()) return savedNovels;
    const q = searchQuery.toLowerCase();
    return savedNovels.filter((n) =>
      n.title.toLowerCase().includes(q) ||
      (n.author?.toLowerCase().includes(q)) ||
      n.fileName.toLowerCase().includes(q)
    );
  }, [savedNovels, searchQuery]);

  const [serverScanned, setServerScanned] = useState(false);
  const [scanning, setScanning] = useState(false);
  const engine = useRAGStore((s) => s.engine);
  const cachedKeys = useRAGStore((s) => s.cachedKeys);
  const lruKeys = useRAGStore((s) => s.lruKeys);
  const offlineMode = useUIStore((s) => s.offlineMode);
  const addCachedKey = useRAGStore((s) => s.addCachedKey);
  const [, setBuildingKeys] = useState<Set<string>>(new Set());
  const [buildStatuses, setBuildStatuses] = useState<Record<string, Record<string, ServerBuildStatus>>>({});

  // Scan ragCache when novel count changes (new novel added or novel deleted)
  const prevNovelCountRef = useRef(savedNovels.length);
  useEffect(() => {
    if (savedNovels.length === prevNovelCountRef.current) return;
    prevNovelCountRef.current = savedNovels.length;
    const ids = savedNovels.map((n) => n.id);
    if (!ids.length) return;
    (async () => {
      try {
        // 用 cursor 逐条读：ragCache 每行带着 vectorsBuffer（向量字节，每本可达数 MB），
        // toArray() 会把整张表一次搬进内存——大书库导入/删除时是主线程长任务＋内存尖峰
        // （2026-10-17 性能审查甲2）。这里只统计字节数与命中键，逐条看完即弃。
        const novelIdSet = new Set(ids);
        let totalBytes = 0;
        await sharedDB.ragCache.each((entry) => {
          if (novelIdSet.has(entry.novelId) && entry.vectorsBuffer) {
            addCachedKey(entry.id);
          }
          if (entry.vectorsBuffer && entry.dim && entry.chunkCount) {
            totalBytes += entry.chunkCount * entry.dim * 4;
            if (entry.chunks && entry.chunks.length > 0) {
              totalBytes += entry.chunks.reduce((s: number, c: { content?: string }) => s + (c.content?.length || 0) * 2, 0);
            }
            if (entry.extraData) {
              totalBytes += entry.extraData.length * 2;
            }
          }
        });
        useRAGStore.getState().updateRagCacheSize(totalBytes);
      } catch { /* ignore */ }
    })();
  }, [savedNovels, addCachedKey]);

  // Poll build statuses for ALL engines (so switching engines shows correct state)
  useEffect(() => {
    const ids = savedNovels.map((n) => n.id);
    if (!ids.length) return;
    let active = true;
    const poll = async () => {
      try {
        if (!localStorage.getItem("sync-token") || useUIStore.getState().offlineMode) return;
        const resp = await apiFetch(`/api/rag/statuses/all?ids=${ids.join(",")}`);
        if (!active || !resp.ok) return;
        const statuses = await resp.json();
        setBuildStatuses(statuses);

        // 同步更新 Zustand store（用于构建状态窗口显示）
        const buildStore = useBuildStore.getState();
        // 每轮顺带清理：过期条目移出，长时间零推进的"构建中"判为僵死，
        // 否则窗口与按钮会一路锁到刷新（R-25）
        buildStore.cleanupCompleted();
        for (const [novelId, engines] of Object.entries(statuses) as [string, Record<string, ServerBuildStatus>][]) {
          for (const [engine, st] of Object.entries(engines)) {
            if (st && typeof st === "object" && st.status) {
              const existing = buildStore.getBuildStatus(novelId, engine);
              const isBuilding = st.status === "building" || st.status === "loading" || st.status === "encoding" || st.status === "queued";
              const isDone = st.status === "ready";
              const isError = st.status === "error";

              // 如果 Zustand store 中没有这个构建状态，且服务器显示正在构建中，则添加
              if (!existing && isBuilding) {
                buildStore.startBuild(novelId, engine);
                buildStore.updateProgress(novelId, engine, {
                  status: st.status as BuildStatusType,
                  message: st.message || "正在构建...",
                  current: st.current || 0,
                  total: st.total || 0,
                  queuePosition: st.queuePosition,
                });
              } else if (existing) {
                // 更新现有状态
                if (isBuilding) {
                  buildStore.updateProgress(novelId, engine, {
                    status: st.status as BuildStatusType,
                    message: st.message || "正在构建...",
                    current: st.current || 0,
                    total: st.total || 0,
                    queuePosition: st.queuePosition,
                  });
                } else if (isDone && existing.status !== "done" && existing.status !== "ready") {
                  buildStore.finishBuild(novelId, engine);
                } else if (isError && existing.status !== "error") {
                  buildStore.failBuild(novelId, engine, st.error || "构建失败");
                }
              }
            }
          }
        }

        // Clear building keys that are now ready or errored
        setBuildingKeys(prev => {
          const next = new Set(prev);
          for (const key of prev) {
            const [nid, eng] = key.split(";");
            const st = statuses[nid]?.[eng];
            if (st && (st.status === "ready" || st.status === "error")) {
              next.delete(key);
            }
          }
          return next.size === prev.size ? prev : next;
        });
      } catch { /* server unreachable */ }
    };
    poll();
    const timer = setInterval(poll, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [savedNovels]);

  // Auto-download indexes that are ready on server but missing from local cache
  const downloadingRef = useRef<Set<string>>(new Set());
  // 跟踪被淘汰的索引，防止缓存抖动（下载→淘汰→下载→淘汰...）
  const evictedKeysRef = useRef<Set<string>>(new Set());
  const prevEngineRef = useRef(engine);
  useEffect(() => {
    const unsub = onCacheEviction((evicted) => {
      for (const e of evicted) evictedKeysRef.current.add(e.id);
    });
    return unsub;
  }, []);
  // 切换引擎时清空淘汰记录（不同引擎的 key 不同，旧记录无意义）
  useEffect(() => {
    if (prevEngineRef.current !== engine) {
      prevEngineRef.current = engine;
      evictedKeysRef.current.clear();
    }
  }, [engine]);
  useEffect(() => {
    if (!savedNovels.length) return;
    for (const novel of savedNovels) {
      const cacheKey = `${novel.id}-${engine}`;
      const st = buildStatuses[novel.id]?.[engine];
      if (st?.status === "ready" && !cachedKeys.has(cacheKey) && !downloadingRef.current.has(cacheKey) && !evictedKeysRef.current.has(cacheKey)
        // 第八轮 P2 收尾：用户在设置里清过缓存的书记了名——自动下载不许悄悄下回来，
        // 解禁走显式动作（点构建／重传重导）
        && !isNoAutoDownload(novel.id)) {
        downloadingRef.current.add(cacheKey);
        (async () => {
          try {
            await downloadAndCacheIndex({ novelId: novel.id, engine });
            // 下载成功后从淘汰列表移除（说明用户主动需要）
            evictedKeysRef.current.delete(cacheKey);
          } catch { /* download failed, will retry on next effect run */ }
          finally { downloadingRef.current.delete(cacheKey); }
        })();
      }
    }
  }, [buildStatuses, cachedKeys, engine, savedNovels]);

  const handleBuild = useCallback(async (novelId: string) => {
    // Capture the engine at build start so polling stays consistent even if user switches engines
    const buildEngine = engine;
    // `startBuild` 必须在模型门**之前**：`failBuild` 只改已有条目
    // （`stores/build-store.ts:126-143` 那句 `if (existing)`），门后面才失败的话
    // 卡片上连"失败"都不会出现——这正是原来那次"点了没反应"的第二个原因。
    const buildStore = useBuildStore.getState();
    buildStore.startBuild(novelId, buildEngine);
    // 显式要这本的索引＝解禁：摘掉「清过别自动下」的记名，构建完腿把成品取回来（第八轮 P2 收尾）
    clearNoAutoDownload(novelId);

    try {
      // Ensure engine model is downloaded before building
      const modelKey = resolveModelKey(buildEngine);
      const modelReady = modelKey ? await ensureModelReady(modelKey) : true;
      if (!modelReady) {
        // 必须是"看得见的失败"。原来这里只 console.warn 然后 return：界面一动不动——
        // 不转圈、不报错、徽章还停在「未构建」，用户唯一的反馈是"再点一次还是没反应"。
        // 真后端上量到的触发路径：/api/rag/model-proxy 挂着 rateLimit(10)/分钟（rag.js:337），
        // 而浏览器开机为预取就会打它两次，几台设备同时开着时用户那次取模型会被掐成 429。
        // 交给下面既有的 catch → failBuild，卡片变成「BGE 失败」并带上原因。
        throw new Error("嵌入模型没能从服务器下载完成（后端连不上那几个下载站，或下得太慢被这道时间闸掐了；也可能刚才被限流）——稍后再点一次构建");
      }

      // 使用新的 build store
      await buildAndPollRAGIndex({
        novelId,
        engine: buildEngine,
        onProgress: (progress) => {
          buildStore.updateProgress(novelId, buildEngine, {
            status: progress.status as BuildStatusType,
            message: progress.message,
            current: progress.current || 0,
            total: progress.total || 0,
            queuePosition: progress.queuePosition,
          });
        },
      });

      // 构建成功
      buildStore.finishBuild(novelId, buildEngine);
      // 更新 buildStatuses（触发 UI 刷新）
      setBuildStatuses(prev => ({
        ...prev,
        [novelId]: { ...(prev[novelId] || {}), [buildEngine]: { status: "ready" } },
      }));

    } catch (err) {
      const message = err instanceof Error ? err.message : "构建失败";
      useBuildStore.getState().failBuild(novelId, buildEngine, message);
    }
  }, [engine, setBuildStatuses]);

  // Scan server novel library on demand
  const scanServer = useCallback(async () => {
    setScanning(true);
    try {
      // 第七轮 P3：username query 摘除——服务端身份只认 token（novels.js:20），query 是残留
      const r = await apiFetch("/api/novels");
      const list: ServerNovel[] = await r.json();
      setServerNovels(list.map((n) => ({
        id: n.id, title: n.title, author: n.author,
        fileName: n.fileName, fileFormat: n.fileFormat,
        totalChars: n.totalChars, chapterCount: n.chapterCount,
        createdAt: n.createdAt, updatedAt: n.updatedAt,
        joined: n.joined,
        contentHash: (n as { contentHash?: string }).contentHash ?? undefined,
      })));
      setServerScanned(true);
    } catch (e) {
      // R6E-1：用户点了「扫描书库」，连不上要有看得见的红字——无声返回等于"点了没反应"
      setError(`没能读到服务器书库：${e instanceof Error ? e.message : "连接失败"}（检查后端是否在跑、地址是否正确）`);
    }
    finally { setScanning(false); }
  }, []);

  // Join a server novel (download chapters + register on server)
  const handleJoinNovel = useCallback(async (novel: ServerNovel) => {
    setJoiningId(novel.id);
    setError(null);
    try {
      const chResp = await apiFetch(`/api/novels/${novel.id}/chapters`);
      if (!chResp.ok) throw new Error(`获取章节失败 (${chResp.status})`);
      const chapters = await chResp.json();
      const udb = getUserDB();
      await udb.transaction("rw", udb.novels, udb.chapters, udb.chapterBodies, async () => {
        await udb.novels.put({
          id: novel.id, title: novel.title, author: novel.author,
          fileName: novel.fileName, fileFormat: novel.fileFormat,
          totalChars: novel.totalChars,
          createdAt: novel.createdAt, updatedAt: Date.now(),
          // 指纹跟着进来（R6A-2）：旧服务器不给这一格时保持缺省，不写 null 毒行
          ...(novel.contentHash ? { contentHash: novel.contentHash } : {}),
        });
        for (const ch of chapters) {
          // A5：目录行与正文两张表，必须同一个事务里一起写（少一边＝点开是空章）
          await udb.chapters.put({
            id: ch.id, novelId: novel.id, index: ch.index,
            title: ch.title,
            startOffset: ch.startOffset ?? 0, endOffset: ch.endOffset ?? (ch.content?.length ?? 0),
          });
          await udb.chapterBodies.put({ id: ch.id, novelId: novel.id, content: ch.content ?? "" });
        }
      });
      addNovel({ ...novel, chapters, chapterCount: chapters.length });
      // 第八轮 P1：书库手动加入是用户亲手的腿，带 rejoin:true 摘账号级删除墓碑
      apiFetch(`/api/novels/${novel.id}/join`, {
        method: "POST",
        body: JSON.stringify({ rejoin: true }),
      }).catch((e) => console.warn("[BookSelect] join novel failed:", e));
      setSavedNovels((prev) => [{ ...novel, chapterCount: chapters.length }, ...prev]);
      setServerNovels((prev) => prev.map((n) => n.id === novel.id ? { ...n, joined: true } : n));
    } catch (e) {
      // R6E-1：失败必须看得见——半截 join 把按钮弹回去，屏上还得有一句红字，
      // 否则用户只知道"点了没反应"（同 handleBuild 的"看得见的失败"口径）。
      setError(`《${novel.title}》没能加入书架：${e instanceof Error ? e.message : "未知错误"}（书还在服务器书库里，可以再试一次）`);
    }
    finally { setJoiningId(null); }
  }, [addNovel]);

  /**
   * 列一次云端目录。**两道闸都在最前面**（口径 ⑩／㉒）：总开关没开就直接返回；
   * 开了但本机没有会话，也**不发那一发列目录请求**——真云上那一发是 401／400
   * （`docs/云端书库方案.md` §10.9），不发比发了再报错更对，也更省一次公网。
   */
  const scanCloud = useCallback(async () => {
    if (cloudCfg?.enabled !== true) return;
    setCloudListing(true);
    setCloudError(null);
    setCloudNotice(null);
    // 「读取云端书库」＝用户主动要一次新鲜列表，本机那一份也一起重读。
    // 卡片上「已在书架」那枚徽章（㉜：按内容哈希认）读的是 `savedNovels`，而刚导入那本的哈希是**后台**写进去的
    // （㉔-A 上架不等云端），不重读就会一直说"没在书架上"，白给一个取回出口。
    reloadShelf();
    try {
      const live = await getLiveSession(cloudCfg);
      if (!live.ok) {
        setCloudSignedIn(false);
        setCloudBooks([]);
        setCloudScanned(false);
        setCloudError(CLOUD_ERROR_TEXT[live.kind]);
        return;
      }
      setCloudSignedIn(true);
      setCloudMe(live.session.userSub);
      setCloudBooks(await listCloudBooks(cloudCfg, live.session));
      // 一期＝进度：这颗按钮顺手把云上那几格进度拿来合一次（㉞——它是"用户主动要一次新鲜"的那只手，
      // 不是每次开书架都打）。这一发红**不许**盖掉目录那一发的成功，所以它自己把失败收成 summary。
      const progress = await pullCloudProgress({}, { cfg: cloudCfg, session: live.session });
      // 二期＝笔记／摘要那一叠（㉝③ 含墓碑一起取回）。与进度同一颗按钮、同一条规矩：**红了不许把目录那一发盖掉**，
      // 所以这三只都只往 summary 里收，不往外抛。
      const cells = [
        ["notes", await pullCloudCells("notes", {}, { cfg: cloudCfg, session: live.session })],
        ["summaries", await pullCloudCells("summaries", {}, { cfg: cloudCfg, session: live.session })],
      ] as const;
      const receipt: string[] = [];
      if (progress.status === "failed") receipt.push(progressPullText(progress));
      else if (progress.status === "done" && (progress.applied + progress.unreachable + progress.absurd) > 0) receipt.push(progressPullText(progress));
      for (const [kind, s] of cells) {
        if (s.status !== "done" || s.applied + s.unmapped + s.orphan > 0) receipt.push(cellPullText(kind, s));
      }
      // 三期＝地图／图谱那一叠（口径甲：整叠换，换掉那份留在本机并喊出来）。同一条规矩：
      // 红了不许把目录那一发盖掉，所以只往 summary 里收。
      const stacks = [
        ["maps", await pullCloudStacks("maps", {}, { cfg: cloudCfg, session: live.session })],
        ["graphs", await pullCloudStacks("graphs", {}, { cfg: cloudCfg, session: live.session })],
      ] as const;
      for (const [kind, s] of stacks) {
        if (s.status !== "done" || s.added + s.replaced + s.deleted + s.unknownShape + s.orphan > 0) receipt.push(stackPullText(kind, s));
      }
      // 口味那一格**不在这里**：2026-10-15 制作人拍「乙」——口味不上云（理由与代价见 §K.6）。
      // 这一颗按钮现在是"那五格各取一回"。
      // 一句不剩地并上：这一栏只有 20 秒，说三句会盖掉前一句，所以真没动什么时一个字都不说
      if (receipt.length) setCloudNotice(receipt.join("；"));
      setCloudScanned(true);
    } catch (e) {
      const kind = e instanceof CloudError ? e.kind : "server";
      // 会话过期这一格必须停在"要重新登录"，不许静默自旋（判据 §19-D-6）
      if (kind === "not_signed_in") setCloudSignedIn(false);
      setCloudBooks([]);
      setCloudScanned(false);
      setCloudError(CLOUD_ERROR_TEXT[kind]);
    } finally {
      setCloudListing(false);
    }
  }, [cloudCfg, reloadShelf]);

  /**
   * 只重列一次云端**目录**（不碰那五格）。指认原文件之后走它：云上刚多或少了一份原文，
   * 这一段的两样读数都跟着它变——池子里那张卡（`cloudBooks`）与「本机有、云上缺这一份」那一类
   * （`cloudCatalogue`，由 `cloudBooks` 现算）。
   *
   * 三条闸都在最前面：开关没开、**没读过**（没读过就没有"新鲜不新鲜"这回事，替用户列一遍等于
   * 替他按了那颗按钮）、会话读不出来——三种都**悄悄不发**。红了也只记一句 `console.warn`：
   * 这是后台顺手重读，不许拿它盖掉用户刚刚看着的那句回执。
   */
  const refreshCloudCatalogue = useCallback(async () => {
    if (cloudCfg?.enabled !== true || !cloudScanned) return;
    try {
      const live = await getLiveSession(cloudCfg);
      if (!live.ok) return;
      setCloudBooks(await listCloudBooks(cloudCfg, live.session));
    } catch (e) {
      console.warn("[BookSelect] 指认之后重列云端目录失败:", e);
    }
  }, [cloudCfg, cloudScanned]);

  /**
   * 「指认原文件」**做成了**之后的那一声（2026-10-16 制作人：「成功后应该自动重新获取并刷新页面」）。
   * 补完那一格，这一页上有四样东西跟着变，而它们都不是那只组件的 state：
   * ①本机书架（那本的 `contentHash` 已落库 ⇒ 名单少一行、卡片跟上）；
   * ②「架上有、服务器上没有」那行 ＋「还没上云 N 本」＋「那五格待补推」两本账（都是本机读数）；
   * ③云端目录（池子里那张卡与「云上缺这一份」那一类）；
   * ④后端那条腿：**立刻来一趟**，让服务器那行缺的指纹当场补上（A5 那条自愈腿就在同步那一趟里），
   *   而不是等下一个 30 秒。离线时 `pushNow` 自己会空转，这里不必另加判断。
   */
  const refreshAfterHashAttach = useCallback(() => {
    reloadShelf();
    setServerMissing(loadMissingOnServer());
    loadCloudPending().then(setCloudPending).catch((err) => console.warn("[cloud] 待传账重读失败:", err));
    setCloudUnsent(loadUnsent());
    void refreshCloudCatalogue();
    // 后端那条腿那一趟是**顺手推一下**，不是用户按的：它自己不成功也不该在控制台甩出一条未处理的拒绝
    void syncClient.pushNow().catch(() => { /* 推不上去有它自己那条腿与回执管，这里不重复报 */ });
  }, [reloadShelf, refreshCloudCatalogue]);

  /**
   * 读腿：云端字节 → `File` → 现有 `parseFile`。**这是唯一一条入库路**，
   * 不在这里另起一套落库/建章节的手（判据 §19-D-5；`cloudFileFromDownload` 是那座桥）。
   */
  const handleCloudImport = useCallback(async (row: CloudListRow) => {
    if (cloudCfg?.enabled !== true) return;
    setCloudPulling(row.content_hash);
    setCloudError(null);
    setCloudNotice(null);
    try {
      const live = await getLiveSession(cloudCfg);
      if (!live.ok) {
        setCloudSignedIn(false);
        setCloudError(CLOUD_ERROR_TEXT[live.kind]);
        return;
      }
      // 只有**一道**闸在那一发下载前面，只按内容哈希（㉜ 第 3 步；格 3＝制作人 2026-10-10
      // 「那就做云端那道按同名猜的闸，可以真下一次 21 MB」，所以原来第②道"同名就当同一本"摘了）：
      // 丁之后书的身份＝那份字节的 sha256，**同名而内容不同就是另一本**——拿名字拦它，那本在这台机器上永远取不回来。
      // `savedNovels` 是这一页开机时读的那份，别的标签页刚取回过一本它不知道，所以没命中时要重读一次库；
      // 重读失败就按这一份判——宁可多下一遍，也不许把一本他还没有的书说成"已有"。
      // 白下一遍那一格是这一改动的固有代价，落在**升级之前那几本没记哈希的行**上：
      // 关掉它的正当路径是「没指纹那几本」那一栏＋「指认原文件」补一次哈希，不是拿名字猜。
      let shelf = savedNovels;
      if (!shelf.some((n) => n.contentHash === row.content_hash)) {
        try { shelf = await loadAllNovelMeta(); } catch (e) { console.warn("[cloud] 重读书架失败:", e); }
      }
      if (shelf.some((n) => n.contentHash === row.content_hash)) {
        setCloudNotice(`本机已经有《${row.title}》这一本（按内容认出来的），这次没再下载`);
        return;
      }
      const blob = await fetchCloudObject(cloudCfg, live.session, row.storage_path);
      // `skipCloud`：从云端下来的字节**不再往回传**——那是白上一次天，而且会把幂等问话变成每本都问
      const novel = await parseFile(cloudFileFromDownload(row, blob), { encoding: txtEncoding, skipCloud: true, expectedHash: row.content_hash });
      if (!novel) {
        // `parseFile` 没把书交回来有两种原因，判据只有一条：**现在**这本在不在书架上（不猜）。
        // 两种原因各自对应一句实话，**不许合成一句红字**（原来的写法把两件事并成"'没进书架'＋红字"，
        // 于是"另一台刚取回过"这一形被说成了失败——第二轮代码审查定案，见 §五）。
        // 这一形真会发生：两条查重路一前一后（①点击那一刻查、②`parseFile` 按指纹再查），
        // 中间隔着一次下载——下载这一趟里另一台把它取回来，①就miss、②命中。
        const now = await loadAllNovelMeta().catch(() => [] as NovelMeta[]);
        if (now.some((n) => n.contentHash === row.content_hash)) {
          setCloudNotice(`本机已经有《${row.title}》这一本（按内容认出来的），这次没再下载`);
          return;
        }
        setCloudError(`《${row.title}》没有加入书架：解析没通过（原因见上方红字）`);
        return;
      }
      // 云端那一行的哈希落到本机这一行上：不落，下一次就还是只能按名字认，上面第①道闸在这台机器上永远命中不了
      await setNovelContentHash(novel.id, row.content_hash);
      setSavedNovels((prev) => {
        const meta: NovelMeta = {
          id: novel.id, title: novel.title, author: novel.author,
          fileName: novel.fileName, fileFormat: novel.fileFormat,
          totalChars: novel.totalChars, chapterCount: novel.chapterCount,
          createdAt: novel.createdAt, updatedAt: novel.updatedAt,
          contentHash: row.content_hash,
        };
        return [meta, ...prev.filter((n) => n.id !== meta.id)];
      });
      // ㊁：这里**不再往云上摘任何东西**。『取回』只是从公共原文池把正文搬回这台，
      // 云上属于我的那五格只在**点删除那一刻**被那一台摘掉（见 `handleDelete`）。
      // 所以"误删之后取回正文，那五格永久回不来"是这一口径的固有代价——回来的是一本干净的正文。
      setCloudNotice(`已从云端导入《${novel.title}》：${novel.chapterCount} 章`);
    } catch (e) {
      setCloudError(CLOUD_ERROR_TEXT[e instanceof CloudError ? e.kind : "server"]);
    } finally {
      setCloudPulling(null);
    }
  }, [cloudCfg, parseFile, txtEncoding, savedNovels]);

  /**
   * 「补发」＝把挂着的那几本一次推上去（口径 ㉖-A 的手动那一半）。
   * 没做自动重试：那朵云的免费档「一周无访问即 paused」会把退避刷成一串没用的红。
   *
   * E4 之后这只手管**两本账**：①原文没传上去的那几本（`cloud-pending`）
   * ②那五格小数据没推上去的那几处（`cloud-unsent`，掉线期间改的进度／笔记／摘要／地图／图谱）。
   * 自动那一半只挂在开机／登录那一趟（`useSyncOrchestration` 里那一发 `flushUnsent`），
   * 这里是人手动按的那一下。
   */
  /**
   * H7 那颗「补上去」：把这几本补回服务器（书＋章节；云上那份要另走「指认原文件」）。
   * 先 `clearRetired`：用户按了这一颗＝"我改主意了，推上去"——之前【取消】留下的那笔账作废。
   */
  const reuploadMissing = useCallback(async () => {
    const ids = loadMissingOnServer();
    if (ids.length === 0) { setServerMissing([]); return; }
    let done = 0;
    for (const id of ids) {
      clearRetired(id);
      const r = await reuploadNovelToServer(id).catch(() => ({ ok: false, hashDropped: false }));
      if (r.ok) done += 1;
    }
    clearMissingOnServer();
    setServerMissing([]);
    setNotice(done > 0 ? `已将 ${done} 本重新上传到服务器` : "没有成功上传（服务器可能未连接），下次同步时会自动重试");
  }, []);

  const flushCloud = useCallback(async () => {
    if (cloudCfg?.enabled !== true) return;
    setCloudFlushing(true);
    setCloudNotice(null);
    try {
      const outcomes = await flushCloudPending();
      const done = outcomes.filter((o) => o.status === "uploaded" || o.status === "already_there").length;
      const still = outcomes.filter((o) => o.status === "queued").length;
      setCloudPending(await loadCloudPending());
      const unsent = await flushUnsent();
      const remaining = loadUnsent();
      setCloudUnsent(remaining);
      const 原文那句 = done > 0
        ? `已重新上传 ${done} 本${still > 0 ? `，还有 ${still} 本没有成功，具体原因见下方列表` : ""}`
        : `这一跑一本都没补上（还挂着 ${still} 本），逐条原因在上面`;
      setCloudNotice([flushUnsentText(unsent, remaining), 原文那句].filter(Boolean).join("；"));
    } finally {
      setCloudFlushing(false);
    }
  }, [cloudCfg]);

  /**
   * 丙：用户指认的那只文件就是锚点的来源。整只工具（名单／指认／回执）在
   * `components/settings/HashBackfill.tsx` 里——它与设置页那只「补齐指纹」是**同一只组件**，
   * 免得两份逻辑漂（第五轮块 1：补指纹这件事本身与云无关，云那几发只在开关开着时做）。
   * 这里只把它挂进云端那一段，并把它写完的那一格接回本页 state。
   */

  const processFiles = useCallback(
    async (files: File[]) => {
      const valid = files.filter(isNovelFile);
      if (valid.length === 0) {
        setError("所选文件夹中未找到 .txt 或 .epub 文件");
        return;
      }
      setError(null);

      // 这里**原先**有一道按文件名判重的闸（同名就直接跳过，回执「已跳过 N 本重复小说」），丁＋乙那一批之后摘掉了。
      // 摘的理由不是"碍事"，是它和身份口径已经自相矛盾，而且今天真会拦错东西：
      // ①书的身份＝那份字节的 sha256，名字不再参与认书，按名字拦等于用一把已经不是尺的尺；
      // ②它把**改过内容再导**（同名新版本）也一并拦死——那一发的字节不同、指纹不同、本来是新的一本书，
      //    旧闸却回一句"重复"，于是那一版永远进不来（用户视角＝"我改了txt再导，没反应"）；
      // ③真正该跳的那一形（同一份字节）由 `useFileParser` 那一侧的指纹门处理，它认两格（`id` 与老行的
      //    `contentHash`）、还给书名，比这里只会报名字的回执更准。
      // 代价点名：①同一份字节那一发现在要**先解一遍**才知道是不是重复（旧闸在解析前就省掉了），
      // ②被跳过的每一本各弹一条 toast，不再有旧那句整批汇总；
      // ③同名而内容不同的两本会**两张卡并存**（都取文件名当标题，看着就是两张一样的名字）——
      //    这是丁「改一字节＝换身份」那条他已拍过的口径的直接形状，不是这一改动新造的。
      for (const file of valid) {
        const novel = await parseFile(file, { encoding: txtEncoding });
        if (novel) {
          const meta: NovelMeta = {
            id: novel.id, title: novel.title, author: novel.author,
            fileName: novel.fileName, fileFormat: novel.fileFormat,
            totalChars: novel.totalChars, chapterCount: novel.chapterCount,
            createdAt: novel.createdAt, updatedAt: novel.updatedAt,
          };
          setSavedNovels((prev) => {
            const filtered = prev.filter((n) => n.id !== meta.id);
            return [meta, ...filtered];
          });
        }
      }
    },
    [parseFile, txtEncoding]
  );

  // Folder import: try showOpenFilePicker first (files visible + type filter), fallback to webkitdirectory
  const handleFolderPick = useCallback(async () => {
    setBatchParsing(true);
    setError(null);

    try {
      // Primary: showOpenFilePicker - shows individual files with proper type filtering
      if ("showOpenFilePicker" in window) {
        const picker = (window as unknown as {
          showOpenFilePicker: (options?: {
            multiple?: boolean;
            types?: Array<{ description?: string; accept: Record<string, string[]> }>;
          }) => Promise<Array<{ getFile: () => Promise<File> }>>;
        }).showOpenFilePicker;
        const fileHandles = await picker({
          types: [
            {
              description: "小说文件",
              accept: {
                "text/plain": [".txt"],
                "application/epub+zip": [".epub"],
              },
            },
          ],
          multiple: true,
        });

        const files: File[] = [];
        for (const handle of fileHandles) {
          try {
            files.push(await handle.getFile());
          } catch {
            // skip unreadable files
          }
        }
        await processFiles(files);
      } else {
        // Fallback: webkitdirectory on hidden input
        folderInputRef.current?.click();
      }
    } catch (err) {
      if ((err as DOMException)?.name === "AbortError") {
        // User cancelled - no error
      } else {
        setError("导入失败：" + (err instanceof Error ? err.message : "未知错误"));
      }
    } finally {
      setBatchParsing(false);
    }
  }, [processFiles]);

  /**
   * `webkitdirectory` 那条退路的落点：**只统计，不入库**。
   *
   * 为什么单单这一支要闸：它语义上只能选文件夹，返回的是该文件夹（含子目录）的**扁平全文件清单**。
   * 用户点的是"从文件夹导入"，心里的预期很可能是"里面那几本"，而旧代码拿到清单就直接逐本入库——
   * "我以为只导三本"和"整个目录树的 .txt 都上了架"之间一个字都没有。
   * 上面那条 `showOpenFilePicker` 的主路不需要闸：那是一只只多选出来的。
   */
  const handleFolderFallback = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const valid = Array.from(e.target.files ?? []).filter(isNovelFile);
      // 立刻清 value：不清的话"再选同一个文件夹"根本不再触发 change（同一只 input 的值没变）。
      // 已取出的 `File` 引用不受影响，确认时用的就是这一批。
      e.target.value = "";
      if (valid.length === 0) {
        setPendingFolder(null);
        setError("所选文件夹中未找到 .txt 或 .epub 文件");
        return;
      }
      setError(null);
      setNotice(null);
      setFolderAck(false);
      setPendingFolder({ files: valid, bytes: valid.reduce((sum, f) => sum + f.size, 0) });
    },
    []
  );

  const confirmFolderImport = useCallback(() => {
    if (!pendingFolder) return;
    const { files } = pendingFolder;
    // 面板先收走再开跑：留着那颗按钮，第二下就是把同一批再导一遍
    setPendingFolder(null);
    setFolderAck(false);
    setBatchParsing(true);
    processFiles(files).finally(() => setBatchParsing(false));
  }, [pendingFolder, processFiles]);

  const cancelFolderImport = useCallback(() => {
    setPendingFolder(null);
    setFolderAck(false);
    setNotice("已取消，一本书都没导入。");
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const files = e.dataTransfer.files;
      setBatchParsing(true);
      processFiles(Array.from(files)).finally(() => setBatchParsing(false));
    },
    [processFiles]
  );

  /**
   * R-58：提到 useCallback。原来这里是 map 里的内联 async 箭头——每次渲染都给
   * 每张 NovelCard 一个新函数身份，NovelCard 的 memo 于是永远不命中，
   * 书越多越明显（阅读进度上报一刷新整片书架重排）。
   */
  const handleOpenNovel = useCallback(async (novelId: string, chapterIndex?: number) => {
    const full = await loadNovel(novelId, chapterIndex);
    if (full) setCurrentNovel(full);
    else {
      // R6E-1：开书失败要有看得见的红字（库被并发关闭/配额写满时 loadNovel 回 null）
      const title = useNovelStore.getState().novels.find((n) => n.id === novelId)?.title ?? "这本书";
      setError(`《${title}》这本书打不开：正文读取失败（存储可能被占满，或正被另一个标签页占用），请重试一次`);
    }
  }, [setCurrentNovel]);

  const handleDelete = useCallback(async (e: React.MouseEvent, novelId: string, title: string) => {
    e.stopPropagation();
    if (!window.confirm(`从书架移除《${title}》？\n\n将删除你关于此书的所有数据：\n- AI 总结和分析\n- 人物关系图谱\n- 笔记\n- 阅读进度\n\n小说本身仍保留在服务器书库和云端共享书库中，之后能从「读取云端书库」把正文取回来。但这一步会向你的整个账号生效：服务器名单上移除这本书，云端它名下的阅读进度／笔记／摘要／地图／图谱也会同时清空——取回时得到的是干净的正文，这些数据将无法恢复（除非你的另一台设备本机还保留着它们，之后又上传到云端一次）。\n\n此操作对整个账号生效，不分设备：同一个账号在其他设备上同步到云端的数据也会一并清空，那本书从此也不会再自动出现在那些设备上（那些设备本机的副本还在，直到它们自己也删除）。`)) return;
    // ㊁ 规则①：删除那一刻，做删除动作的这一台把三处一起收——本机硬删＋后端划卡＋云上按指纹摘那五格。
    // 指纹要在**删本机之前**读（那一行删掉就读不出来了）。丁之后书的身份就是那份字节的 sha256，
    // 所以旧版那一扇门导的没记指纹的行还能从 `novelId` 兜一层；两条都不中就是空串——
    // 云上那半句这台说不出口，但不许因此挡住删除本身。
    let hash = "";
    try {
      hash = (await loadAllNovelMeta()).find((n) => n.id === novelId)?.contentHash ?? "";
    } catch (err) {
      console.warn("[BookSelect] 读不出这一本的内容指纹（不影响删除）:", err);
    }
    if (!hash && /^[0-9a-f]{64}$/.test(novelId)) hash = novelId;
    // #363 审查 R2-1：本机那份到底删掉没有**必须看返回值**——旧形状里 `deleteNovel` 把异常吞掉，
    // 于是事务失败时卡片照样消失、回执照样说"摘掉 N 格"，而库里那几行还在（刷新后又回来）。
    const localOk = await deleteNovel(novelId);
    if (!localOk) {
      setNotice(`本机这份没删掉：《${title}》还在书架上（这台机器的浏览器存储拒绝了这次写入——无痕模式或空间不足时常见）。再试一次；要是还不行，换个窗口或先清出一点空间。`);
      return;
    }
    // 本机删净了，这本书在飞的 AI 任务必须当场停（第七轮 P1#4）：批量总结只核身份
    // 不核书在不在，不停的话剩余章继续逐章落库——指向已删书的孤儿行任何 GC 都收不到，
    // 重导同文件随书复活，与上面确认框「将删除你关于此书的所有数据」的承诺相悖。
    cancelNovelTasks(novelId);
    // ⚠ 对账号说话的两件事（记账 ＋ 后端 `leave`）必须排在 `localOk` 之后（R3-7）：
    // 排在前面的旧形状里，本机这一份没删掉就直接 return，可后端名单已经划掉、待办账也留了行——
    // 用户看到"还在书架上"，实际账号级已经退了这本，下一趟同步照着账把云上那五格摘掉。中止不是中止。
    // ⚠ 这台刚退掉这本，先记一笔（R4-5）：同步那一趟的服务器名单可能是**删除前**拉的，
    // 不记这一笔它就会把这本当"本机缺的 joined 书"重新下载回来（真后端台架 R-B4 那一形）。
    // 与下面那本"还没说出口"的账同一时刻、同一处——都必须排在 `localOk` 之后。
    markRetired(novelId);
    // 两半句先记账再说（`pending-leave.ts`：说完的划掉、没说完的留着下次同步再说，两半都说完整行才消失）。
    // 云开关没开时不记云上那半句——此刻这台没有替这个账号决定「云上那五格不要了」的授权。
    enqueuePendingLeave(novelId, cloudCfg?.enabled === true ? hash : "");
    // leave 失败必须记账重试，否则服务器一直认为 joined，下次同步会把这本书
    // 连同云端摘要/笔记一起拉回来（删除复活）。先入队，成功后出队——原来只是
    // fire-and-forget 打个 warn，失败即永久失效
    apiFetch(`/api/novels/${novelId}/leave`, { method: "POST" })
      .then((resp) => {
        if (resp.ok || resp.status === 404) clearPendingLeave(novelId);
        else console.warn("[BookSelect] leave 未送达，已加入补发队列:", resp.status);
      })
      .catch((err) => {
        console.warn("[BookSelect] leave novel failed，已加入补发队列:", err);
      });
    // 云上那半句：当场打一发，**按那一枚指纹**（㊁ 不按书架——「这台没有」永远不等于「这个人不要」）。
    // `retreatCloudBook` 自己不许抛：五类各走各的，红了收进 summary。它是删除的尾巴，
    // 送不到就留在待办账上，下一次同步由 `replayRetreats` 替这台把话说完。
    if (cloudCfg?.enabled === true && hash) {
      try {
        const live = await getLiveSession(cloudCfg);
        if (live.ok) {
          const retreated = await retreatCloudBook({}, { cfg: cloudCfg, session: live.session }, hash);
          // 「说完了」的判据是 `landed`（要摘的那几格全交回来了）：`status === "done"` 里还包含
          // "云端回 2xx 却一格没交回"那一形，拿它划账会让下面那句"下次同步这台会再说一遍"成为空话（#363 审查）。
          if (retreated.landed) markCloudDelivered([novelId]);
          const text = retreatCloudBookText(retreated);
          if (text) setNotice(text);
        } else {
          setCloudSignedIn(false);
          // 确认框承诺过「云上那五样当场摘掉」；会话不可用时必须把没做到这件事说出来，
          // 不能只 console（读者关掉控制台就永远不知道云上还留着）
          setNotice("云上那一份这次没摘掉（这台没登录云端），已留在待办账上，下次同步这台会再说一遍");
          console.warn("[cloud] 退仓云上那半句没送达（会话不可用），已留在待办账:", live.kind);
        }
      } catch (err) {
        setNotice("云上那一份这次没摘掉（这一发异常），已留在待办账上，下次同步这台会再说一遍");
        console.warn("[cloud] 退仓那一发异常（不影响本机删除）:", err);
      }
    } else if (cloudCfg?.enabled === true) {
      // #363 审查（E）：上面那枚确认弹窗承诺过「云上它名下的那五样当场摘掉」，而这台**算不出这一本的指纹**
      // ⇒ 那一发打不出去（没有指纹就算不出该打哪一枚 key），也没有账可留（没有指纹就补不回来）。
      // 这种情况不许静默：用户按弹窗的承诺以为云上清干净了，其实那五格原样留着。
      setNotice("云端清理没有完成：无法识别这本书的内容标记，云端它名下的数据还保留着。如需清理请到设置的管理员区块操作。");
    }
    // ㊁：本机硬删不留任何章（`deleteNovel` 一行的这一台一行不剩）。
    // 但"还没上云"的那一本要连着待传记录与停放的原文一起清掉：本机书架都没这本了，
    // 再把它推上去是错的，而那几十 MB 的缓存留着也没人再读它。
    // ⚠ 这一步成不成都**不许动摇删除本身**：这台机器的浏览器存储被拒（无痕模式／配额满）时，
    //   最坏的实话是"云上那一栏多留一条挂着的一本"，而不是点删除没反应。
    try {
      await dropCloudPending(novelId);
      setCloudPending((prev) => prev.filter((i) => i.novelId !== novelId));
    } catch (e) {
      console.warn("[cloud] 待传账没销掉（不影响本机删除）:", e instanceof Error ? e.message : e);
    }
    // 只改本页 state 的话，另一个标签页的卡片会一直挂着，点进去读的是已经不存在的记录。
    // 导入那头是 `useFileParser.ts` 发的，删除这头得自己喊，两边才对称。
    broadcast.send("data-changed", { kind: "novel-deleted", id: novelId });
    useNovelStore.getState().removeNovel(novelId);
    setSavedNovels((prev) => prev.filter((n) => n.id !== novelId));
    setServerNovels((prev) => prev.map((n) => n.id === novelId ? { ...n, joined: false } : n));
  }, [cloudCfg]);

  const loading = isParsing || batchParsing;

  return (
    <div className="h-full overflow-auto">
      <div className="max-w-5xl mx-auto p-6 space-y-8">
        {/* Hero area */}
        <div className="text-center py-4 md:py-8">
          <BookOpen className="h-10 md:h-16 w-10 md:w-16 text-primary mx-auto mb-2 md:mb-4" />
          <h1 className="text-xl md:text-3xl font-bold mb-1 md:mb-2">AI 小说精读助手</h1>
          <p className="text-sm md:text-base text-muted-foreground max-w-md mx-auto">
            上传小说，借助 AI 进行深度阅读、章节总结和全书分析
          </p>
        </div>

        {/* Upload Zone */}
        <Card
          className={`border-2 border-dashed transition-colors cursor-pointer ${
            dragOver ? "border-primary bg-primary/5" : "border-border"
          }`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
        >
          <CardContent className="flex flex-col items-center justify-center py-10 gap-3">
            <Upload className="h-10 w-10 text-muted-foreground" />
            <div className="text-center">
              <p className="font-medium">
                {dragOver ? "释放以上传" : "点击上传或拖拽小说文件到此处"}
              </p>
              <p className="text-sm text-muted-foreground mt-1">
                {isIOS
                  ? "支持 .txt、.epub 格式。iPhone/iPad 上「从文件夹导入」只能整包上传，已隐藏；点这里选文件即可"
                  : "支持 .txt、.epub 格式，可多选文件"}
              </p>
            </div>
            <div className="flex gap-2 mt-2" onClick={(e) => e.stopPropagation()}>
              {/* Regular file input */}
              <input
                ref={fileInputRef}
                type="file"
                id="novel-file-input" name="novel-file-input"
                aria-label="选择小说文件"
                accept={isIOS ? undefined : ".txt,.epub"}
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (!files) return;
                  setBatchParsing(true);
                  processFiles(Array.from(files)).finally(() => setBatchParsing(false));
                }}
              />
              {/*
                文件夹导入整支在 iOS 上不出现。理由不是"体验差"，是它只有一种后果：
                `handleFolderPick` 先看 `showOpenFilePicker`——iOS Safari 从未实现 File System
                Access API（caniuse：Safari/iOS Safari 全版本 Not supported），于是必然落到第二支
                那个 `webkitdirectory` input；而 iOS 的 `webkitdirectory`（Safari 18.4 起才支持，
                见 WebKit "Features in Safari 18.4"）语义上**只能选文件夹**，返回的是该文件夹
                （含子目录）的扁平全文件列表，`processFiles` 会把里面每个 .txt/.epub 逐本入库。
                也就是说 iPhone 上没有"部分导入"这条走法，一按就是整包上架 —— 宁可没有入口。
                桌面不受影响（真页面实测 `showOpenFilePicker` 在，那颗按钮走的是多选文件）。
              */}
              {!isIOS && (
                <>
                  <Button variant="outline" size="sm" onClick={handleFolderPick}>
                    <FolderOpen className="h-4 w-4 mr-2" />
                    从文件夹导入
                  </Button>
                  {/* Fallback: hidden webkitdirectory input (only used if showOpenFilePicker unsupported) */}
                  <input
                    ref={folderInputRef}
                    type="file"
                    id="novel-folder-input" name="novel-folder-input"
                    aria-label="选择小说文件夹"
                    /* @ts-expect-error webkitdirectory */
                    webkitdirectory=""
                    className="hidden"
                    onChange={handleFolderFallback}
                  />
                </>
              )}
            </div>
            {/*
              「先算后动」的那一面。整块必须 stopPropagation：它挂在上传卡片**里面**，
              而那张卡片的 `onClick` 是"打开文件选择器"——不拦的话点「取消」顺手把系统选择器又开了。
              体积只写"共约 N KB"而不套 `formatBytes`：那只函数在 `@/lib/storage-stats` 里，
              顺带会把 `@/tts/tts-cache` 那一坨拖进书架这条路径。
            */}
            {pendingFolder && (
              <div className="mt-3 w-full max-w-md rounded-lg border-2 bg-background p-3 text-left" onClick={(e) => e.stopPropagation()}>
                <p className="text-sm font-medium">
                  找到 {pendingFolder.files.length} 本小说（.txt/.epub），共约 {Math.round(pendingFolder.bytes / 1024)} KB。
                </p>
                <p className="text-sm text-muted-foreground mt-1">确认后才逐本解析入库；不确认，一本都不导。</p>
                {pendingFolder.files.length > FOLDER_IMPORT_ACK_MIN && (
                  <label className="flex items-center gap-2 text-sm mt-2 cursor-pointer">
                    <input
                      name="folder-import-ack"
                      type="checkbox"
                      checked={folderAck}
                      onChange={(e) => setFolderAck(e.target.checked)}
                    />
                    这一下要导 {pendingFolder.files.length} 本，勾上才继续
                  </label>
                )}
                <div className="flex gap-2 mt-3">
                  <Button
                    size="sm"
                    disabled={pendingFolder.files.length > FOLDER_IMPORT_ACK_MIN && !folderAck}
                    onClick={confirmFolderImport}
                  >
                    确认导入 {pendingFolder.files.length} 本
                  </Button>
                  <Button size="sm" variant="outline" onClick={cancelFolderImport}>
                    取消
                  </Button>
                </div>
              </div>
            )}
            {notice && (
              <p className="mt-2 text-sm text-muted-foreground" data-notice onClick={(e) => e.stopPropagation()}>
                {notice}
              </p>
            )}
            <SoftKickBanner />
            {/*
              H7：**架上有、服务器上没有**那几本的可逆入口。用户点过那个确认框的【取消】之后，
              这行字就是他的出口——点「补上去」＝清掉"先不补"那笔账＋把这本补传回服务器。
            */}
            {serverMissing.length > 0 && (
              <div className="mt-2 flex items-center justify-between gap-2 rounded border border-dashed p-2.5" data-server-missing>
                <p className="text-xs text-muted-foreground">
                  有 {serverMissing.length} 本书服务器上没有（在书架上照旧能读）——「补上传」＝把书与章节传回服务器；云端那份要另到设置里「选择原文件」
                </p>
                <Button variant="outline" size="sm" id="server-missing-repush" onClick={() => void reuploadMissing()}>
                  补上传
                </Button>
              </div>
            )}
            {/* 编码纠错入口：自动识别有失败面（繁体 Big5 被判成 GBK 等），
                识别错时整本书都是形近错字，必须留一条手动指定的路（R-57） */}
            <div className="flex items-center gap-2 text-xs text-muted-foreground" onClick={(e) => e.stopPropagation()}>
              <label htmlFor="txt-encoding">TXT 编码</label>
              <select
                id="txt-encoding"
                className="text-xs rounded border bg-background px-1.5 py-1"
                value={txtEncoding}
                onChange={(e) => setTxtEncoding(e.target.value)}
              >
                <option value="auto">自动识别</option>
                <option value="utf-8">UTF-8</option>
                <option value="gbk">GBK（简体）</option>
                <option value="big5">Big5（繁体）</option>
              </select>
              {txtEncoding !== "auto" && <span>按所选编码解析 .txt</span>}
            </div>
          </CardContent>
        </Card>

        {/* Loading */}
        {loading && (
          <Card>
            <CardContent className="py-4 space-y-2">
              <p className="text-sm font-medium">
                {batchParsing ? "正在批量导入..." : "正在解析文件..."}
              </p>
              <Progress value={isParsing ? progress : undefined} />
            </CardContent>
          </Card>
        )}

        {/* Error */}
        {(error || parseError) && (
          <Card className="border-destructive">
            <CardContent className="py-4">
              <p className="text-sm text-destructive">{error || parseError}</p>
            </CardContent>
          </Card>
        )}

        {/* Warning */}
        {parseWarning && (
          <Card className="border-amber-500">
            <CardContent className="py-4">
              <p className="text-sm text-amber-600">{parseWarning}</p>
            </CardContent>
          </Card>
        )}

        {/* Book Grid */}
        {savedNovels.length > 0 && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <BookOpen className="h-5 w-5" />
              我的书架 ({searchQuery.trim() ? `${filteredNovels.length}/${savedNovels.length}` : savedNovels.length})
            </h2>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <input
                type="text"
                id="bookshelf-search" name="bookshelf-search"
                placeholder="搜索书名、作者、文件名..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-sm rounded-md border bg-background focus:outline-none focus:ring-2 focus:ring-primary/30"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-4">
              {filteredNovels.map((novel) => (
                <NovelCard
                  key={novel.id}
                  novel={novel}
                  position={readingPositions[novel.id]}
                  engine={engine}
                  lruKeys={lruKeys}
                  cachedKeys={cachedKeys}
                  builds={builds}
                  buildStatuses={buildStatuses}
                  offlineMode={offlineMode}
                  onOpen={handleOpenNovel}
                  onDelete={handleDelete}
                  onBuild={handleBuild}
                />
              ))}
            </div>
          </div>
        )}

        {/* Server novel library */}
        <div className="space-y-4 mt-8">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold flex items-center gap-2 text-muted-foreground">
              <FolderOpen className="h-5 w-5" />书库
            </h2>
            <Button variant="outline" size="sm" onClick={scanServer} disabled={scanning || offlineMode}>
              <Search className="h-4 w-4 mr-2" />
              {offlineMode ? "离线不可用" : scanning ? "扫描中..." : serverScanned ? "重新扫描" : "扫描书库"}
            </Button>
          </div>
          {offlineMode && (
            <p className="text-xs text-muted-foreground text-center py-2">书库需要服务器在线才能访问</p>
          )}
          {serverScanned && serverNovels.length === 0 && (
            <p className="text-sm text-muted-foreground text-center py-4">书库为空</p>
          )}
          {serverScanned && serverNovels.length > 0 && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-4">
                {serverNovels.map((novel) => (
                  <Card key={novel.id} className="transition-all hover:shadow-md">
                    <CardContent className="p-5">
                      <div className="flex items-start gap-3 mb-3">
                        <div className="w-10 h-14 rounded bg-muted flex items-center justify-center shrink-0">
                          <FileText className="h-5 w-5 text-muted-foreground" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <h3 className="font-semibold truncate">《{novel.title}》</h3>
                          {novel.author && <p className="text-xs text-muted-foreground">{novel.author}</p>}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5 mb-3">
                        <Badge variant="secondary" className="text-xs">{novel.fileFormat.toUpperCase()}</Badge>
                        <Badge variant="secondary" className="text-xs">{novel.chapterCount} 章</Badge>
                        <Badge variant="secondary" className="text-xs">{formatCharCount(novel.totalChars)}</Badge>
                      </div>
                      <div className="flex justify-end">
                        {novel.joined ? (
                          <Badge variant="outline" className="text-xs text-muted-foreground">已添加</Badge>
                        ) : (
                          <Button variant="outline" size="sm" onClick={() => handleJoinNovel(novel)} disabled={joiningId === novel.id || offlineMode}>
                            {offlineMode ? "离线" : joiningId === novel.id ? "加载中..." : "加入书架"}
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </>
          )}
        </div>

        {/*
          云端书库（口径 ㉒：整块可选）。**总开关关着时这一段压根不进 DOM**——
          不用云的人不该被多问一句；"开了未登录"与"开了已登录"各有各的读数（判据 §19-D-3）。
        */}
        {cloudCfg?.enabled === true && (
          <div className="space-y-4 mt-8" data-cloud-state={cloudSignedIn ? "on-signed-in" : "on-signed-out"}>
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold flex items-center gap-2 text-muted-foreground">
                <Cloud className="h-5 w-5" />云端书库（全用户共用一份）
              </h2>
              <Button variant="outline" size="sm" id="cloud-scan" onClick={scanCloud} disabled={cloudListing || !cloudSignedIn}>
                <Search className="h-4 w-4 mr-2" />
                {cloudListing ? "读取中..." : cloudSignedIn ? (cloudScanned ? "重新读取" : "读取云端书库") : "请先登录云端"}
              </Button>
            </div>
            {!cloudSignedIn && (
              <p className="text-xs text-muted-foreground">
                云端是可选的：现在没登录，这一段就不会去外面要任何东西。要用的话到「设置 → 云端书库」里填地址并登录。
              </p>
            )}
            {/*
              F2（2026-10-15 夜清点时量到、制作人当场拍「F2 → 1：不改行为、把话说清」）：
              那五格是**一改就上云、要用才取回来**——**别的设备改的不会自己到这台**，
              只有三种时机才会：①开机／登录那一趟 ②这一趟真搬下来过正文 ③手点「读取云端书库」。
              两台都连同一个后端时不受这条影响（后端那条腿每 30 秒就把那六张表带过来了），
              所以这一句说的是"只用云端、不共用后端"那种用法。行为一个字没改，只是把话说出来。
            */}
            <p className="text-xs text-muted-foreground" data-cloud-pull-cadence>
              进度／笔记／摘要／地图／图谱这几样是「一改就上云、要用才取回来」：别的设备改的，要在这台点一次「读取云端书库」
              （或下次开机、登录）才到这台；两台都连同一个后端时不受这条影响——后端那条腿每 30 秒会把它们带过来。
            </p>
            {cloudError && <p className="text-xs text-destructive" data-cloud-error>{cloudError}</p>}
            {cloudNotice && <p className="text-xs text-muted-foreground" data-cloud-notice>{cloudNotice}</p>}
            {/*
              还没上云的那几本（口径 ㉖-A：失败挂着、手动补发）。这一段说的是**本机有、云端没有**，
              与上面那一句"云端书库里还没有书"是两格不同的事实，不许合并。
            */}
            {cloudPending.length > 0 && (
              <div className="space-y-1.5 rounded border border-dashed p-3" data-cloud-pending-list>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">尚未上传到云端 {cloudPending.length} 本（书架上可以正常阅读）</p>
                  <Button variant="outline" size="sm" id="cloud-flush" onClick={flushCloud} disabled={cloudFlushing}>
                    {cloudFlushing ? "补发中..." : "补发"}
                  </Button>
                </div>
                {cloudPending.map((item) => (
                  <p key={item.novelId} className="text-xs text-destructive" data-cloud-pending={item.novelId}>
                    {cloudPendingText(item)}
                  </p>
                ))}
              </div>
            )}
            {/*
              E4：那五格小数据的待补推账。与上面那一块是**两格不同的事实**（上面那块说的是"原文没上去"，
              这块说的是"原文在云上、但那几格小数据没推上去"），不许合并。同一只「补发」管两本账。
            */}
            {cloudUnsent.length > 0 && (
              <div className="space-y-1.5 rounded border border-dashed p-3" data-cloud-unsent-list>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">{unsentSummaryText(cloudUnsent)}</p>
                  <Button variant="outline" size="sm" id="cloud-flush-unsent" onClick={flushCloud} disabled={cloudFlushing}>
                    {cloudFlushing ? "补发中..." : "补发"}
                  </Button>
                </div>
              </div>
            )}
            {cloudScanned && cloudBooks.length === 0 && !cloudError && (
              <p className="text-sm text-muted-foreground text-center py-4" data-cloud-empty>云端书库里还没有书——谁传上来的都会列在这儿</p>
            )}
            {/*
              没指纹的那几本（文档 §43 乙）。这一栏**只读本机列表**，出现它不打公网。
              整只工具与设置页那只「补齐指纹」是**同一只组件**（第五轮块 1）——补指纹这件事本身与云无关，
              所以设置页那一只不带任何云的前置；这里只是把它挂在云开着的那一段里
              （口径 ㉒：不用云的人不该被多问一句，他们在设置页也找得到同一只手）。
            */}
            <HashBackfill
              novels={savedNovels}
              // H7 云那半：**读过一次云端目录之后**才把"云上有哪几枚指纹"递进去——
              // 没读过就说"云上缺这一份"是编的（`cloudScanned` 之前 `cloudBooks` 是空的）。
              cloudCatalogue={cloudScanned ? new Set(cloudBooks.map((b) => b.content_hash)) : undefined}
              onAttached={(novelId, hash) =>
                setSavedNovels((prev) => prev.map((n) => (n.id === novelId ? { ...n, contentHash: hash } : n)))}
              onDone={refreshAfterHashAttach}
            />
            {cloudScanned && cloudBooks.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-4" data-cloud-list>
                {cloudBooks.map((book) => {
                  // ㉜：同一本**只认内容哈希**（换了文件名的同一本也是同一本，§27 那一格在这里收口）。
                  // 格 3（制作人 2026-10-10「可以真下一次 21 MB」）把原先并在这里兜底的"同名那一判"摘了：
                  // 它兜的是"升级前那几本机行没记哈希"，代价却是把"同名而内容不同"的那本永远拦在云上取不回来
                  // ——丁之后那是**另一本**，卡片该给出口、点下去该真下一遍（判据：BC7／jsdom 那两条）。
                  const onShelf = savedNovels.some((n) =>
                    !!book.content_hash && n.contentHash === book.content_hash);
                  return (
                    <Card key={book.content_hash} className="transition-all hover:shadow-md">
                      <CardContent className="p-5">
                        <div className="flex items-start gap-3 mb-3">
                          <div className="w-10 h-14 rounded bg-muted flex items-center justify-center shrink-0">
                            <FileText className="h-5 w-5 text-muted-foreground" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <h3 className="font-semibold truncate">《{book.title}》</h3>
                            {book.author && <p className="text-xs text-muted-foreground">{book.author}</p>}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5 mb-3">
                          <Badge variant="secondary" className="text-xs">{(book.file_format ?? "txt").toUpperCase()}</Badge>
                          {typeof book.chapter_count === "number" && (
                            <Badge variant="secondary" className="text-xs">{book.chapter_count} 章</Badge>
                          )}
                          {typeof book.total_chars === "number" && (
                            <Badge variant="secondary" className="text-xs">{formatCharCount(book.total_chars)}</Badge>
                          )}
                          {/* ㉚：这一段列的是**全用户共享池**，所以要说清这一本是谁传上来的（认 `owner_id`，不认书名） */}
                          <Badge variant="outline" className="text-xs text-muted-foreground" data-cloud-uploader={book.content_hash}>
                            {!book.owner_id ? "主人不明" : book.owner_id === cloudMe ? "我传的" : "别人传的"}
                          </Badge>
                        </div>
                        <div className="flex justify-end gap-2">
                          {onShelf ? (
                            <Badge variant="outline" className="text-xs text-muted-foreground">已在书架</Badge>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              data-cloud-pull={book.content_hash}
                              onClick={() => handleCloudImport(book)}
                              disabled={cloudPulling !== null}
                            >
                              {cloudPulling === book.content_hash ? "下载解析中..." : "加入书架"}
                            </Button>
                          )}
                          {/*
                            这里**没有**删除按钮，也不许加回来（口径 ㉝）：池子里那一份是全用户共用的，
                            删它一发会让别人的书架也读不到，所以这权力只在管理页（admin）那一档。
                            有一条静态判据按源码扫着钉这件事（`cloud-no-user-facing-delete.test.ts`）。
                          */}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {savedNovels.length === 0 && !loading && (
          <div className="text-center py-8">
            <FileText className="h-12 w-12 text-muted-foreground/20 mx-auto mb-3" />
            <p className="text-muted-foreground">书架上还没有书，上传第一本小说吧</p>
          </div>
        )}
      </div>

      {/* 构建状态窗口 - 每本书独立 */}
      {Array.from(builds.values()).map((build) => (
        <NovelBuildWindow
          key={`${build.novelId}-${build.engine}`}
          build={build}
          onRetry={() => handleBuild(build.novelId)}
          onFallbackToTFIDF={() => {
            useRAGStore.getState().setEngine("tfidf");
            useBuildStore.getState().dismissWindow(build.novelId, build.engine);
          }}
        />
      ))}
    </div>
  );
}
