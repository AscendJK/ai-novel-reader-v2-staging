import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { Header } from "./Header";
import { BookSelect } from "./BookSelect";
import { ReadingPanel } from "@/components/reader/ReadingPanel";
import { SettingsScreen } from "@/components/settings/SettingsScreen";
import { UsernameLogin } from "@/components/login/UsernameLogin";
import { DebugPanel } from "@/components/common/DebugPanel";
import { ShortcutHelp } from "@/components/common/ShortcutHelp";
import { GlobalNotes } from "@/components/notes/GlobalNotes";
import { LocalErrorBoundary } from "@/components/common/LocalErrorBoundary";
import { useKeyboardShortcuts, type ShortcutBinding } from "@/hooks/useKeyboardShortcuts";
import { useRAGStore } from "@/stores/rag-store";
import { setupModelLoader, verifyDownloadedModels } from "@/rag/model-loader";
import { broadcast } from "@/lib/broadcast";
import { setCurrentNovelIdGetter } from "@/rag/rag-cache-utils";
import { useSyncOrchestration } from "@/hooks/useSyncOrchestration";
import { useCloudStatusProbe } from "@/cloud/useCloudStatusProbe";
import { useRealtime } from "@/cloud/realtime";
import { checkVersion } from "@/lib/check-version";
import { getServerUrl } from "@/lib/api-client";
import { VersionMismatchDialog } from "@/components/common/VersionMismatchDialog";
import { cleanupDeletedRecords } from "@/db/repositories";

// Configure Transformers.js to load models from local public/models/
setupModelLoader();
import { useUIStore } from "@/stores/ui-store";
import { useNovelStore } from "@/stores/novel-store";
import { loadAllNovelMeta, loadSummaries, getLocalUsers } from "@/db/repositories";
import { useSummaryStore } from "@/stores/summary-store";
import { useAPIStore } from "@/stores/api-store";
import { setCurrentUser, sharedDB } from "@/db/database";
import { syncClient } from "@/sync/sync-client";
import { installServerEmbedProvider } from "@/rag/encode-client";
export function AppLayout() {
  const theme = useUIStore((s) => s.theme);
  const debugMode = useUIStore((s) => s.debugMode);
  const offlineMode = useUIStore((s) => s.offlineMode);
  const currentNovel = useNovelStore((s) => s.currentNovel);
  const setCurrentNovel = useNovelStore((s) => s.setCurrentNovel);
  const addNovel = useNovelStore((s) => s.addNovel);
  const setSummaries = useSummaryStore((s) => s.setSummaries);
  const [showSettings, setShowSettings] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [syncReady, setSyncReady] = useState(() => !!localStorage.getItem("sync-username"));
  const [localUsers, setLocalUsers] = useState<string[]>(getLocalUsers);
  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [versionMismatch, setVersionMismatch] = useState<{ frontend: string; backend: string } | null>(null);
  const dismissedVersionMismatchRef = useRef(false);
  const dbInitialized = useRef(false);

  const onSyncReady = useCallback(() => setSyncReady(true), []);

  const { handleLogin, handleDeleteUser, startSync, prepareSync, loginError, deleteBlocked } = useSyncOrchestration({
    onSyncReady,
    setLocalUsers,
  });

  // 同步初始化用户数据库（只在首次挂载时执行一次）
  useEffect(() => {
    if (dbInitialized.current) return;
    dbInitialized.current = true;
    const storedUser = localStorage.getItem("sync-username");
    if (storedUser) {
      try {
        setCurrentUser(storedUser);
      } catch { /* ignore */ }
      // 刷新后直接进入书架的场景：重新从 localStorage 加载阅读进度，
      // 防止模块加载时读到空 key（离线重登后 sync-username 刚写入的场景）
      try {
        useNovelStore.getState().reloadReadingPositions();
      } catch { /* ignore */ }
    }
    setCurrentNovelIdGetter(() => useNovelStore.getState().currentNovel?.id);
  }, []);

  const globalShortcuts = useMemo<ShortcutBinding[]>(() => [
    { key: "t", action: () => useUIStore.getState().toggleTheme(), description: "切换主题" },
    { key: "Escape", action: () => { setShowSettings(false); setShowNotes(false); setShowShortcutHelp(false); }, description: "关闭弹窗" },
    { key: "?", shift: true, action: () => setShowShortcutHelp((v) => !v), description: "显示快捷键帮助" },
  ], []);
  useKeyboardShortcuts(globalShortcuts);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    useAPIStore.getState().loadFromDB();
    const currentUser = localStorage.getItem("sync-username");
    if (currentUser) {
      // R6E-5：启动装书架只拿目录（loadAllNovelMeta）——loadAllNovels 会把**全部书的
      // 整库正文**读进内存常驻（3000 章 ≈ 11.7MB 白读），A5 拆表治了 loadNovel，
      // 这一腿还漏着。store 的 novels 数组没有正文消费者（唯一读的书名已改走 fallback），
      // 正文仍按需 loadNovel。
      loadAllNovelMeta().then((metas) => {
        metas.forEach((m) => addNovel({ ...m, chapters: [], fileName: m.fileName, fileFormat: m.fileFormat } as never));
      });
    }
    (async () => {
      try {
        const all = await sharedDB.ragCache.toArray();
        const validKeys = new Set<string>();
        let totalBytes = 0;
        for (const entry of all) {
          if (entry.vectorsBuffer && entry.dim && entry.chunkCount) {
            totalBytes += entry.chunkCount * entry.dim * 4;
            if (entry.id) validKeys.add(entry.id);
          }
        }
        useRAGStore.setState({ cachedKeys: validKeys, ragCacheSizeBytes: totalBytes });
      } catch { /* ignore */ }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 顶栏那格"云"的读数（2026-10-16 制作人拍：顶栏要把两条腿都算进来）——3 分钟一发轻探针，
  // 只在页面可见时发。它只写一枚显示用的 store，不参与任何同步决策。
  useCloudStatusProbe();

  // Realtime 那条腿（件二）：云开着且登录着就连 WebSocket 订 cloud_data 的变更，
  // 变了就后台合并五类（判法复用 pull 那三只手）。断线静默停用，「读取云端书库」按钮是备胎。
  useRealtime();

  // 编码服务装配（件三）：配了「服务器地址」就把 HTTP 编码实现接进云端向量层，
  // RAG 链路的云端检索那半随之自动亮。没配＝什么都不装（占位照旧一发不多发）。
  // 会话 token 变化不用重装：encode-client 每发现取 sync-token。
  useEffect(() => {
    installServerEmbedProvider().catch(() => { /* 装配失败＝占位照旧，链路自身会降级 */ });
  }, []);

  // ── 启动自检：嵌入模型标记校验（失同步修复）+ 软删除记录定期 GC ──
  useEffect(() => {
    // 校验 localStorage 的 downloadedModels 标记与 Cache Storage 实际缓存是否一致，
    // 不一致时自动修正标记（fire-and-forget，不阻塞启动）
    verifyDownloadedModels().catch(() => {});

    // GC 节流：距上次执行至少 1 小时才再次触发
    const GC_MIN_INTERVAL = 60 * 60 * 1000;
    let lastGCRun = 0;
    const runGC = () => {
      if (document.hidden) return; // 页面不可见时跳过
      const now = Date.now();
      if (now - lastGCRun < GC_MIN_INTERVAL) return;
      lastGCRun = now;
      cleanupDeletedRecords().catch(() => {});
    };
    // 启动后延迟执行（避开登录/首次同步高峰）；未登录时内部自动跳过
    const t0 = setTimeout(runGC, 3000);
    // 每 24 小时执行一次
    const daily = setInterval(runGC, 24 * 60 * 60 * 1000);
    // 从后台切回前台时检查
    const onVis = () => {
      if (document.visibilityState === "visible") runGC();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(t0);
      clearInterval(daily);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  useEffect(() => {
    if (currentNovel) {
      loadSummaries(currentNovel.id).then((dbSummaries) => {
        if (dbSummaries.length > 0) setSummaries(dbSummaries);
      });
    }
  }, [currentNovel?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sync integration (auto-login from stored session) ──
  useEffect(() => {
    const hasStoredSession = !!localStorage.getItem("sync-username");
    if (!hasStoredSession) return;
    // 离线（尤其"自动离线"）时**也要把定时器起起来**：心跳是唯一的恢复出口，
    // 而定时器只在 start()/prepareSync() 里装。旧形状这里 `if (offlineMode) return;`
    // ⇒ 自动离线后开机永不起心跳，后端回来也不知道，只能手动刷新（2026-11-30 staging 复现）。
    // 只装定时器、不触发立即同步：doSync 自己在离线时跳过推送，不会白打请求。
    if (offlineMode) {
      prepareSync();
      syncClient.setTimerSyncGate(false);
      return;
    }
    startSync();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (offlineMode) return;
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && syncClient.isLoggedIn) {
        syncClient.pushNow();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [offlineMode]);

  useEffect(() => {
    const unsubs = [
      broadcast.onSyncComplete(() => {
        if (syncClient.isLoggedIn && !offlineMode) {
          // silent：照常交换数据（推自己的积压、拉对方的 delta），但收尾不再广播——
          // 响应端若再喊一棒，两个标签页无限乒乓，几分钟烧满 push 限流（第七轮 P1#5）
          syncClient.pushNow({ silent: true });
        }
      }),
      broadcast.onUserSwitched((username) => {
        // 比的是本页内存里的身份，不是 localStorage：同一浏览器的标签页共享 localStorage，
        // 发起方在广播之前就把新名字写进去了，于是这个比较恒为假——广播在它唯一要管的
        // 场景（同一浏览器换用户）里失效，别的标签页会继续拿旧用户的 _userDB 配新身份的
        // 键同步（round 2 R-18）。syncClient.user 才是"这一页当前绑着谁"。
        if (syncClient.user !== username) {
          window.location.reload();
        }
      }),
      broadcast.onLogout(() => {
        window.location.reload();
      }),
    ];
    return () => unsubs.forEach(unsub => unsub());
  }, [offlineMode]);

  // 登录成功后检测前后端版本号是否一致
  // 同时每 60 秒轮询一次，捕获后端在检测之后才启动的场景
  useEffect(() => {
    if (!syncReady) return;
    const url = getServerUrl();
    if (!url) return;

    const runCheck = () => {
      // 用户已手动关闭弹窗，不再重复提醒
      if (dismissedVersionMismatchRef.current) return;
      checkVersion().then((result) => {
        if (!result.match && result.backend) {
          setVersionMismatch({ frontend: result.frontend, backend: result.backend });
        }
      });
    };

    // 立即执行一次
    runCheck();

    // 每 60 秒轮询，捕获后端延迟启动的场景
    // 页面不可见时跳过（如切换到其他标签页）
    const interval = setInterval(() => {
      if (document.hidden) return;
      runCheck();
    }, 60_000);
    return () => clearInterval(interval);
  }, [syncReady]);

  // 模型改为按需下载：用户在设置页启用「服务端推理」或「浏览器推理」时才触发
  // 下载，登录后不再自动拉取（避免一打开应用就占用带宽/存储）。
  // 设置页 TTSSettings 提供「启用」按钮调用 preloadZipVoice / prepareTTS。

  const handleBackToLibrary = useCallback(() => {
    setShowSettings(false);
    setCurrentNovel(null);
  }, [setCurrentNovel]);

  return (
    <div className="h-dvh flex flex-col bg-background text-foreground">
      {/* Login / syncing overlay — blocks UI until first sync completes */}
      {!syncReady && (
        <UsernameLogin
          localUsers={localUsers}
          onLogin={handleLogin}
          onDelete={handleDeleteUser}
          error={loginError}
          deleteBlocked={deleteBlocked}
          syncing={syncClient.isLoggedIn}
          offlineLogin={offlineMode}
        />
      )}

      <Header
        inBook={!!currentNovel}
        bookTitle={currentNovel?.title}
        onBack={handleBackToLibrary}
        onSettings={() => setShowSettings(true)}
        onNotes={() => setShowNotes(true)}
      />
      <main className="flex-1 overflow-hidden relative">
        {/* Reading — always mounted so panel state survives */}
        <div style={{ display: !showSettings && currentNovel ? undefined : "none" }} className="h-full">
          <LocalErrorBoundary name="ReadingPanel">
            <ReadingPanel />
          </LocalErrorBoundary>
        </div>
        {/* Settings overlay —— 自己管滚动（返回带与左侧导航不许跟着滚），所以外面不再套 overflow-auto */}
        {showSettings && <SettingsScreen onBack={() => setShowSettings(false)} />}
        {/* Notes overlay */}
        {showNotes && !currentNovel && (
          <div className="h-full overflow-auto">
            <GlobalNotes onBack={() => setShowNotes(false)} />
          </div>
        )}
        {/* Book select — key forces remount when sync completes */}
        {!currentNovel && !showSettings && !showNotes && (
          <div className="h-full overflow-auto" key={String(syncReady)}>
            <BookSelect />
          </div>
        )}
      </main>
      {/* 手机上也要能开：iOS/Android 连线调试不可用，出问题只能靠面板取证 + 导出 */}
      {debugMode && <DebugPanel />}
      {showShortcutHelp && (
        <ShortcutHelp
          shortcuts={[
            ...globalShortcuts,
            { key: "ArrowLeft", action: () => {}, description: "滚动: 上一章 / 翻页: 上一页" },
            { key: "ArrowRight", action: () => {}, description: "滚动: 下一章 / 翻页: 下一页" },
            { key: " ", action: () => {}, description: "翻页模式: 下一页" },
            { key: "+", action: () => {}, description: "增大字号" },
            { key: "-", action: () => {}, description: "减小字号" },
            { key: "i", action: () => {}, description: "切换沉浸模式" },
          ]}
          onClose={() => setShowShortcutHelp(false)}
        />
      )}
      {versionMismatch && (
        <VersionMismatchDialog
          frontend={versionMismatch.frontend}
          backend={versionMismatch.backend}
          onClose={() => { setVersionMismatch(null); dismissedVersionMismatchRef.current = true; }}
        />
      )}
    </div>
  );
}
