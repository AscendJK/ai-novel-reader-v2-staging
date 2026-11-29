import React, { useEffect, useCallback, useRef, useMemo, useState, startTransition } from "react";
import { useNovelStore, pickFlushPosition, explicitStillAuthoritative } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { useTTSStore } from "@/stores/tts-store";
import { useKeyboardShortcuts, type ShortcutBinding } from "@/hooks/useKeyboardShortcuts";
import { usePagination, type PageRange } from "@/hooks/usePagination";
import { pageStartOffset, pageAtOffset } from "./pagination-position";
import { useContinuousScroll, SUPPRESS_RELEASE_MS } from "@/hooks/useContinuousScroll";
import { useAutoRead } from "@/hooks/useAutoRead";
import { useScreenWakeLock } from "@/hooks/useScreenWakeLock";
import { AudioPlayer } from "@/components/tts/AudioPlayer";
import type { ScrollControl } from "./ReadingPanel";
import { TopBar, BottomNav, ChapterParagraphs, type ReadingMode } from "./ReadingChrome";
import { Loader2, Pause } from "lucide-react";
import { loadChapters } from "@/db/repositories";
import { useCloudProgressSync } from "@/hooks/useCloudProgressSync";
import { showToast } from "@/lib/toast-store";

interface ChapterContentProps {
  summaryOpen: boolean;
  hasSummary: boolean;
  immersive: boolean;
  onToggleImmersive: () => void;
  scrollControlRef?: React.RefObject<{ scrollToChapter: (chapterId: string, chapterOffset?: number) => void; suppressIO: (targetChapterId?: string) => () => void } | null>;
}

const FONT_WEIGHTS = [
  { value: 300, label: "细" },
  { value: 400, label: "正常" },
  { value: 500, label: "中" },
  { value: 600, label: "粗" },
];

const SPINE_WIDTH = 2;
const PAGE_PADDING = 24;
const PAGE_PADDING_MOBILE = 12;
const MAX_SINGLE_WIDTH = 768;

/**
 * 点按手势（分页模式点两侧翻页、点中间双击进沉浸）该不该接管这次点击。
 *
 * 旧口径只看宽度（`innerWidth >= 768` 直接不响应），于是平板竖屏——iPad 正好 768 CSS px——
 * 用手指点两侧也不翻页。改成按输入方式判：触摸设备任意宽度都接管。
 * 窄窗口那条留着：桌面把窗子拖窄时读者也在点，只放开不摘走。
 * 关掉的那一格只剩「桌面宽度 + 鼠标」，因为那边一次 click 常见的是划选文字，误翻页比少一个手势坏。
 */
const tapGesturesEnabled = () =>
  window.innerWidth < 768 || window.matchMedia("(pointer: coarse)").matches;

export function ChapterContent({ summaryOpen, hasSummary, immersive, onToggleImmersive, scrollControlRef }: ChapterContentProps) {
  const currentNovel = useNovelStore((s) => s.currentNovel);
  const selectedChapterId = useNovelStore((s) => s.selectedChapterId);
  const setSelectedChapter = useNovelStore((s) => s.setSelectedChapter);
  const addChapters = useNovelStore((s) => s.addChapters);
  // 进度上云的挂点（一期）：翻页／跳章那一条的设备戳一变就防抖一发，开关关着一个字都不发
  useCloudProgressSync();
  const saveScrollTop = useNovelStore((s) => s.saveScrollTop);
  const fontSize = useUIStore((s) => s.fontSize);
  const setFontSize = useUIStore((s) => s.setFontSize);
  const fontWeight = useUIStore((s) => s.fontWeight);
  const setFontWeight = useUIStore((s) => s.setFontWeight);
  const lineHeight = useUIStore((s) => s.lineHeight);
  // 行高（px）= 字号 × 行高倍数：自动阅读滚动速度换算与行高亮条高度共用
  const lineHeightPx = fontSize * lineHeight;
  const setLineHeight = useUIStore((s) => s.setLineHeight);
  const paragraphSpacing = useUIStore((s) => s.paragraphSpacing);
  const setParagraphSpacing = useUIStore((s) => s.setParagraphSpacing);
  const fontFamily = useUIStore((s) => s.fontFamily);
  const setFontFamily = useUIStore((s) => s.setFontFamily);
  const readingMode = useUIStore((s) => s.readingMode);
  const setReadingMode = useUIStore((s) => s.setReadingMode);
  const autoSwitchPageMode = useUIStore((s) => s.autoSwitchPageMode);
  const setAutoSwitchPageMode = useUIStore((s) => s.setAutoSwitchPageMode);
  // ── 自动阅读状态（开关不持久化，间隔/速度持久化）──
  const autoReadEnabled = useUIStore((s) => s.autoReadEnabled);
  const autoReadInterval = useUIStore((s) => s.autoReadInterval);
  const autoReadSpeed = useUIStore((s) => s.autoReadSpeed);
  const setAutoReadEnabled = useUIStore((s) => s.setAutoReadEnabled);
  const setAutoReadInterval = useUIStore((s) => s.setAutoReadInterval);
  const setAutoReadSpeed = useUIStore((s) => s.setAutoReadSpeed);
  const indexLoadingKeys = useRAGStore((s) => s.indexLoadingKeys);

  const [showFontPanel, setShowFontPanel] = useState(false);
  const [loadingChapter, setLoadingChapter] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(0);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [windowWidth, setWindowWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1024);

  const containerRef = useRef<HTMLDivElement>(null);
  const bottomNavRef = useRef<HTMLDivElement>(null);
  const touchRef = useRef<{ x: number; y: number } | null>(null);
  const lastTapRef = useRef(0); // 双击检测

  const chapters = useMemo(() => currentNovel?.chapters || [], [currentNovel?.chapters]);
  const currentIndex = chapters.findIndex((c) => c.id === selectedChapterId);
  const chapter = currentIndex >= 0 ? chapters[currentIndex] : undefined;
  const prevChapter = currentIndex > 0 ? chapters[currentIndex - 1] : null;
  const nextChapter = currentIndex < chapters.length - 1 ? chapters[currentIndex + 1] : null;

  // RAG 索引加载状态
  const isIndexLoading = useMemo(() => {
    if (!currentNovel) return false;
    const engine = useRAGStore.getState().engine;
    const preloadKey = `${currentNovel.id}-${engine}`;
    return indexLoadingKeys.has(preloadKey);
  }, [currentNovel?.id, indexLoadingKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  // 阅读模式计算
  const effectiveMode = useMemo<ReadingMode>(() => {
    if (readingMode === "scroll") return "scroll";
    if (windowWidth < 768) return "single";
    if (autoSwitchPageMode) {
      // 右栏 AI 分析面板展开时会压缩阅读区，双页模式需要更宽的可用区域
      // 目录 224px(或收起 32px) + 右栏 320px + 折叠按钮 32px + 留白；估算预留 ~360px
      return windowWidth >= (summaryOpen ? 1400 : 1024) ? "double" : "single";
    }
    return readingMode;
  }, [readingMode, autoSwitchPageMode, windowWidth, summaryOpen]);

  const isDouble = effectiveMode === "double";
  const isPaginated = effectiveMode !== "scroll";
  const isMobile = windowWidth < 768;

  /**
   * 分页模式下当前章没正文 ⇒ 自己把这一窗取回来。
   *
   * 滚动模式有 `useContinuousScroll` 的跳章分支兜底；分页模式以前只有"点上/下章"才补
   * （`goToChapter`），打开一本**失效进度**的书（进度指向的章已不在／换过文件）就停在空白页，
   * 一直等到用户手动换章。`loadNovel` 那边钳的是"窗口起点不能越界"，这里管另一半：
   * 当前这一章不在那个窗口里时（比如钳到了书尾），它照样是空的。
   */
  const healedChapterRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isPaginated || !currentNovel || !chapter || chapter.content) return;
    // 同一章只补一次：真·空章节取回来还是空，别让 effect 反复打库
    if (healedChapterRef.current === chapter.id) return;
    healedChapterRef.current = chapter.id;
    let cancelled = false;
    const start = Math.max(0, currentIndex - 10);
    loadChapters(currentNovel.id, start, 21)
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.length > 0) addChapters(loaded);
        // 取回空的（IDB 抖了一下、事务没起来）⇒ 把"已试过"标记撤了：这一章下次再被走到时还要试一次。
        // 不撤就是"一次失败＝本会话永久空白页"。停留期间不重复打库（effect 只跟依赖变化跑）。
        else healedChapterRef.current = null;
      })
      .catch((err) => {
        console.error("Failed to load chapter content:", err);
        healedChapterRef.current = null;
      });
    return () => { cancelled = true; };
  }, [isPaginated, currentNovel, chapter, currentIndex, addChapters]);

  // ── 连续滚动 hook（仅滚动模式启用） ───────────────────────────
  const selectedChapterRef = useRef(selectedChapterId);
  useEffect(() => {
    selectedChapterRef.current = selectedChapterId;
  }, [selectedChapterId]);

  // 换章一律回到第一页。分页渲染用的是**夹紧后**的 `currentPage`（见 `safePage`），所以不归零就会出现
  // "点目录第 3 章、停在第 3 章的末页"——底栏 `goToChapter` 自己归零过，但目录（`ChapterNav`）、
  // 朗读跨章、自动阅读这三条路都不经过它（2026-10-22 审计：真实路径漏了，判据只测了底栏那条替代路径）。
  // 按 React 的"prop 变了就调整自己的 state"写在这里（render 期改、当场重渲染），不用 effect：
  // 放 effect 里会先拿旧页码画一帧，`safePage` 还会把它夹到新章末页。
  const [pageChapterId, setPageChapterId] = useState(selectedChapterId);
  if (pageChapterId !== selectedChapterId) {
    setPageChapterId(selectedChapterId);
    setCurrentPage(0);
  }

  const handleChapterChange = useCallback((chapterId: string) => {
    if (chapterId !== selectedChapterRef.current) {
      // IO 检测不是用户意图：它允许被 3 秒内的显式跳章目标挡住
      setSelectedChapter(chapterId, undefined, false);
    }
  }, [setSelectedChapter]);

  // 获取保存的章节偏移量（用于恢复，只在挂载时读取一次）
  const savedChapterOffset = useMemo(() => {
    if (!currentNovel) return undefined;
    const pos = useNovelStore.getState().readingPositions[currentNovel.id];
    return pos?.chapterOffset;
  }, [currentNovel?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 模式互换的章内位置搬运（第八轮 P2）──────────────────────
  // 翻页侧持续记"当前页首段的章内偏移"（下面的捕获 effect 更新）：切回滚动那一刻靠它
  // 恢复，旧口径回章顶＝翻两页再切模式就丢位置。近似值（测量容器与正文同版式，段落
  // top≈章内偏移）；getter 里的章 id 守卫保证跨章的旧值按无效处理。
  const paginatedPosRef = useRef<{ chapterId: string; offset: number } | null>(null);
  const getPaginatedCarryOffset = useCallback((): number | null => {
    const cap = paginatedPosRef.current;
    if (cap && cap.chapterId === selectedChapterRef.current) return cap.offset;
    return null;
  }, []);

  const {
    containerRef: scrollContainerRef,
    topSentinelRef,
    bottomSentinelRef,
    loadedChapters,
    scrollToChapter,
    isLoadingMore,
    suppressIO,
  } = useContinuousScroll({
    novelId: currentNovel?.id || "",
    chapters,
    onChapterChange: handleChapterChange,
    enabled: !isPaginated,
    initialChapterId: selectedChapterId,
    initialChapterOffset: savedChapterOffset,
    modeSwitchOffset: getPaginatedCarryOffset,
    currentChapterId: selectedChapterId,
  });

  // 滚动模式是否还有未加载的后续章节：自动阅读"到底"判定用——
  // 前向懒加载是异步的，加载没跟上时不能算读完
  const hasMoreScrollContent = useCallback(() => {
    if (!currentNovel || loadedChapters.length === 0) return false;
    const lastLoadedIndex = loadedChapters[loadedChapters.length - 1].index;
    return lastLoadedIndex < currentNovel.chapters.length - 1;
  }, [currentNovel, loadedChapters]);

  // 暴露 scrollToChapter 和 suppressIO 给 ChapterNav（effect 中更新，供事件处理器读取）
  useEffect(() => {
    const control: ScrollControl = { scrollToChapter, suppressIO };
    const ref = scrollControlRef as React.MutableRefObject<ScrollControl | null> | undefined;
    if (ref) {
      ref.current = control;
    }
  }, [scrollControlRef, scrollToChapter, suppressIO]);

  // ── 滚动位置保存（节流 + 页面退出时立即保存）──────────────────
  const saveScrollTopRef = useRef(saveScrollTop);
  useEffect(() => { saveScrollTopRef.current = saveScrollTop; }, [saveScrollTop]);
  const scrollToChapterRef = useRef(scrollToChapter);
  useEffect(() => { scrollToChapterRef.current = scrollToChapter; }, [scrollToChapter]);
  const suppressIORef = useRef(suppressIO);
  useEffect(() => { suppressIORef.current = suppressIO; }, [suppressIO]);
  const visibilityTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 跳章/翻章的「静默窗后放行」定时器（AudioPlayer 上/下章＋底栏上/下章共四发）：收进数组
  // 随卸载清理——裸 setTimeout 会在组件死后把 release 打进已卸载组件的 hook refs（第八轮 P2）。
  // visibilitychange 那一发有自己的 visibilityTimeoutRef 管，不入列。
  const releaseTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const scheduleRelease = useCallback((release: () => void) => {
    const id = setTimeout(() => {
      releaseTimersRef.current = releaseTimersRef.current.filter((t) => t !== id);
      release();
    }, SUPPRESS_RELEASE_MS);
    releaseTimersRef.current.push(id);
  }, []);
  useEffect(() => () => {
    for (const t of releaseTimersRef.current) clearTimeout(t);
    releaseTimersRef.current = [];
  }, []);

  // 缓存当前章节元素，避免每次滚动都遍历所有章节
  const cachedChapterElRef = useRef<HTMLElement | null>(null);
  // 最后一次测量到的位置，连同"它是哪本书的"（切书时给上一本收尾用，见 R-77）
  const capturedPosRef = useRef<{ novelId: string; scrollTop: number; chapterOffset: number; chapterId?: string; chapterIndex?: number } | null>(null);
  // 最新位置样本（每次滚动事件都刷新，第八轮 P2）：模式互换的章内搬运读它——节流窗内
  // "攒着不落盘"的那几秒里也要有新鲜值。它与 capturedPosRef 各管各的：capturedPosRef
  // 只在真落盘时更新，切书收尾的"上次量自旧书"语义踩在它身上，不许混用。
  const scrollSampleRef = useRef<{ novelId: string; scrollTop: number; chapterOffset: number; chapterId?: string; chapterIndex?: number } | null>(null);
  const novelIdRef = useRef<string | undefined>(currentNovel?.id);
  useEffect(() => { novelIdRef.current = currentNovel?.id; }, [currentNovel?.id]);

  // 计算当前章节内偏移量（相对于章节元素顶部的像素偏移）
  const calcChapterOffset = useCallback((): { scrollTop: number; chapterOffset: number; chapterId?: string; chapterIndex?: number } | null => {
    const container = scrollContainerRef.current;
    if (!container) return null;
    const scrollTop = container.scrollTop;
    const containerRect = container.getBoundingClientRect();
    const chapterIndexOf = (id: string | undefined) =>
      id ? currentNovel?.chapters.findIndex((c) => c.id === id) ?? -1 : -1;

    // 用户刚点过目录：跳章落点还没纠正完时，进度要记用户点的那一章（偏移 0），
    // 不能拿此刻还在旧位置的 scrollTop 测出来的“当前章”把目标覆盖回去。
    // 检测（非显式）一旦报来另一章，store 会清掉这枚标记，后续就按实测章走。
    const explicit = useNovelStore.getState().explicitSelection;
    // 时间窗不够：短书点第 3 章物理 scrollTop 不动，3 秒后检测又报第 2 章（R-B3）。
    // 同一把尺：滚动位置没离开跳章那一刻就算显式选择仍有效；真滚走了才认实测。
    const explicitFresh = explicitStillAuthoritative(explicit, scrollTop);
    const settle = (measuredId: string | undefined, measuredOffset: number) => {
      if (explicitFresh && explicit && explicit.chapterId !== measuredId) {
        return { scrollTop, chapterOffset: 0, chapterId: explicit.chapterId, chapterIndex: chapterIndexOf(explicit.chapterId) };
      }
      return { scrollTop, chapterOffset: measuredOffset, chapterId: measuredId, chapterIndex: chapterIndexOf(measuredId) };
    };

    // 先检查缓存的章节元素是否仍然在当前滚动位置
    const cached = cachedChapterElRef.current;
    if (cached && cached.isConnected) {
      const cachedRect = cached.getBoundingClientRect();
      const cachedTop = cachedRect.top - containerRect.top + scrollTop;
      const cachedBottom = cachedTop + cachedRect.height;
      if (scrollTop >= cachedTop && scrollTop < cachedBottom) {
        return settle(cached.getAttribute("data-chapter-id") || undefined, scrollTop - cachedTop);
      }
    }

    // 缓存未命中，遍历查找
    const sections = container.querySelectorAll(".chapter-section[data-chapter-id]");
    let chapterOffset = 0;
    let chapterId: string | undefined;
    for (const section of sections) {
      const el = section as HTMLElement;
      const elRect = el.getBoundingClientRect();
      const relativeTop = elRect.top - containerRect.top + scrollTop;
      const relativeBottom = relativeTop + elRect.height;
      if (relativeBottom > scrollTop) {
        chapterOffset = scrollTop - relativeTop;
        cachedChapterElRef.current = el;
        chapterId = el.getAttribute("data-chapter-id") || undefined;
        break;
      }
    }
    if (!chapterId) chapterId = selectedChapterRef.current ?? undefined;
    return settle(chapterId, chapterOffset);
  }, [scrollContainerRef, currentNovel?.chapters]);

  const savePositionNow = useCallback(() => {
    const pos = calcChapterOffset();
    if (!pos) return;
    // 记下这份测量属于哪本书：切书后的 effect 里容器已是新书的 DOM，届时只能靠
    // 这个标记判断该不该把值落给上一本（R-77）
    if (novelIdRef.current) capturedPosRef.current = { novelId: novelIdRef.current, ...pos };
    saveScrollTopRef.current(pos.scrollTop, pos.chapterOffset, pos.chapterId, pos.chapterIndex);
  }, [calcChapterOffset]);

  // 退出或切换小说时立即保存滚动位置
  const prevNovelIdRef = useRef(currentNovel?.id);
  useEffect(() => {
    const prevId = prevNovelIdRef.current;
    const curId = currentNovel?.id;
    prevNovelIdRef.current = curId;
    if (!prevId || prevId === curId) return;
    // 用"上一次确实量自这本书"的值落盘，绝不在这里重新量容器：此刻 DOM 已经换成
    // 新书（或整块脱离文档，scrollTop 读回 0），量出来的数字写给旧书就是把进度覆盖坏。
    // 但这份测量可能是节流窗内**上一次保存**的：用户随后点过目录（显式跳章），store 里的章节
    // 已经换了、这份旧偏移不属于它。两者不同源时跳过——否则"点第 2 章回书架"会被这份旧测量
    // 拽回第 1 章（BC16/BC17 实测）。同源时连同章节一起写，偏移与章节永远配同一份测量。
    const flush = pickFlushPosition(prevId, capturedPosRef.current);
    if (flush) {
      const stored = useNovelStore.getState().readingPositions[prevId];
      if (!stored || !flush.chapterId || stored.chapterId === flush.chapterId) {
        useNovelStore.getState().saveScrollTopFor(
          prevId, flush.scrollTop, flush.chapterOffset, flush.chapterId, flush.chapterIndex,
        );
      }
    }
  }, [currentNovel?.id]);

  // 节流保存滚动位置（每 3 秒最多保存一次）
  const lastSaveTimeRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isPaginated || !currentNovel) return;

    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const now = Date.now();
      // 位置样本（内存）每次滚动都刷新：模式互换的章内搬运读它，节流窗内"攒着不落盘"
      // 的那几秒里也要有新鲜值（第八轮 P2）。store 落盘仍按 3 秒节流；capturedPosRef
      // 仍只在真落盘时更新（切书收尾语义），两份测量各管各的。
      const pos = calcChapterOffset();
      if (pos && novelIdRef.current) scrollSampleRef.current = { novelId: novelIdRef.current, ...pos };
      if (now - lastSaveTimeRef.current >= 3000) {
        lastSaveTimeRef.current = now;
        savePositionNow();
      } else {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          lastSaveTimeRef.current = Date.now();
          savePositionNow();
        }, 3000);
      }
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [isPaginated, currentNovel?.id, scrollContainerRef, savePositionNow]); // eslint-disable-line react-hooks/exhaustive-deps

  // 页面退出时立即保存滚动位置
  useEffect(() => {
    if (isPaginated || !currentNovel) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        savePositionNow();
      } else if (document.visibilityState === "visible") {
        // 清除之前的定时器，防止快速切屏导致竞态（前一次 release 在本次 suppress 窗口期内触发）
        if (visibilityTimeoutRef.current) clearTimeout(visibilityTimeoutRef.current);
        const novel = useNovelStore.getState().currentNovel;
        if (!novel) return;
        const pos = useNovelStore.getState().readingPositions[novel.id];
        if (pos?.chapterId) {
          const release = suppressIORef.current(pos.chapterId);
          scrollToChapterRef.current(pos.chapterId, pos.chapterOffset);
          visibilityTimeoutRef.current = setTimeout(release, SUPPRESS_RELEASE_MS);
        }
      }
    };

    window.addEventListener("beforeunload", savePositionNow);
    window.addEventListener("pagehide", savePositionNow);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      if (visibilityTimeoutRef.current) clearTimeout(visibilityTimeoutRef.current);
      window.removeEventListener("beforeunload", savePositionNow);
      window.removeEventListener("pagehide", savePositionNow);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isPaginated, currentNovel?.id, savePositionNow]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 翻页模式相关 ──────────────────────────────────────────────
  const pageWidth = useMemo(() => {
    if (!isPaginated) return 0;
    if (isDouble) return Math.floor((containerSize.width - SPINE_WIDTH) / 2);
    return Math.min(containerSize.width, MAX_SINGLE_WIDTH);
  }, [isPaginated, isDouble, containerSize.width]);

  const activePadding = isMobile ? PAGE_PADDING_MOBILE : PAGE_PADDING;
  const contentWidth = Math.max(0, pageWidth - activePadding * 2);
  const contentHeight = Math.max(0, containerSize.height - activePadding * 2);
  const contentParagraphs = useMemo(() => chapter?.content.split(/\n+/) || [], [chapter?.content]);
  // F1: 用 Zustand selector 减少不必要的重渲染
  const ttsParagraph = useTTSStore(s => s.playing && s.currentChapterIndex === currentIndex ? s.currentParagraph : -1);
  const ttsActive = ttsParagraph >= 0;

  const { pages, totalPages, measureRef } = usePagination({
    paragraphs: contentParagraphs,
    fontSize, lineHeight, fontWeight, fontFamily, paragraphSpacing,
    contentWidth, contentHeight,
    enabled: isPaginated,
  });

  const safePage = Math.min(currentPage, Math.max(0, totalPages - 1));
  const spreadIndex = Math.floor(safePage / 2);

  // 窗口尺寸监听
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 翻页模式容器尺寸监听
  useEffect(() => {
    if (!isPaginated || !containerRef.current) return;
    const el = containerRef.current;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
      }
    };
    const raf = requestAnimationFrame(measure);
    const obs = new ResizeObserver(() => measure());
    obs.observe(el);
    return () => { cancelAnimationFrame(raf); obs.disconnect(); };
  }, [isPaginated, chapter?.id]);

  // U6: TTS 朗读时自动滚动——跟随当前高亮段落
  useEffect(() => {
    if (ttsParagraph < 0) return;
    if (isPaginated) {
      // 翻页模式：找到段落所在页面并翻到该页
      if (pages.length > 0) {
        const pageIdx = pages.findIndex(p => ttsParagraph >= p.startIndex && ttsParagraph <= p.endIndex);
        if (pageIdx >= 0 && pageIdx !== currentPage) {
          // 延迟到下一帧，避免 effect 中同步 setState 造成级联渲染
          const raf = requestAnimationFrame(() => setCurrentPage(pageIdx));
          return () => cancelAnimationFrame(raf);
        }
      }
    } else {
      // 滚动模式：将高亮段落在当前章节内滚动到可见区域
      const container = scrollContainerRef.current;
      if (!container) return;
      const section = container.querySelector(`.chapter-section[data-chapter-id="${selectedChapterId}"]`);
      const el = section?.querySelector(`[data-tts-paragraph="${ttsParagraph}"]`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [ttsParagraph, isPaginated, pages, selectedChapterId, scrollContainerRef]); // eslint-disable-line react-hooks/exhaustive-deps

  // 翻页模式章节切换
  const goToChapter = useCallback(async (chapterId: string) => {
    if (!currentNovel) return;
    const targetChapter = chapters.find((c) => c.id === chapterId);
    if (targetChapter && targetChapter.content) {
      startTransition(() => {
        setSelectedChapter(chapterId, undefined, true);
        setCurrentPage(0);
      });
    } else {
      const targetIndex = chapters.findIndex((c) => c.id === chapterId);
      if (targetIndex >= 0) {
        setLoadingChapter(chapterId);
        try {
          const start = Math.max(0, targetIndex - 10);
          const loaded = await loadChapters(currentNovel.id, start, 21);
          addChapters(loaded);
          // 这一章刚为它取过一次：取回来仍是空（真·空章节）就由上面的自愈那一格认了，
          // 不再打第二发（`healedChapterRef` 是两处共用的"已试过"标记）
          healedChapterRef.current = chapterId;
          startTransition(() => {
            setSelectedChapter(chapterId, undefined, true);
            setCurrentPage(0);
          });
        } catch (err) {
          console.error("Failed to load chapters:", err);
        } finally {
          setLoadingChapter(null);
        }
      }
    }
  }, [currentNovel, chapters, setSelectedChapter, addChapters]);

  // 翻页导航
  //
  // 分页测量排在 100ms 防抖之后（`usePagination.ts:100`），窗内 `totalPages` 恒 0。渲染层
  // 此时已经把整章兜底成一页（见下面 `displayTotalPages`），可导航那半没兜底：`safePage(0)
  // < totalPages-1(-1)` 不成立，就被当成"已在末页"而跳进隔壁章——读者刚点开一章、手快碰了
  // 一下屏幕，整章内容直接被翻过去。2026-09-29 CI 的 B20 第一次撞上这一格（点右缘之后界面
  // 写着「第二章」）。
  // 空章节与滚动模式不算这一格：那两条路上"没有下一页"是真的，跨章照旧。
  const pendingMeasure = isPaginated && contentParagraphs.length > 0 && totalPages === 0;

  /**
   * 重排（改字号／改窗宽／旋屏）之后按"原来那一页的第一段"重找页码。
   *
   * `safePage` 只是把越界页码夹到新末页：页数变少时正在读的那一段被跳过（自动阅读下一个间隔
   * 还会据此判"已到底"直接进下一章，本章后半段就没了）；页数变多时页码不动，屏上换成了前面
   * 几段。锚点取**上一版** pages 的那一页——`usePagination` 重算时换新数组，所以"引用变了"
   * 就是"重排了"。换章不走这里（归零由上面 render 期那条管）；旧章留下的快照即使漏进来，
   * 它的第 0 页 startIndex 也是 0，只会映射回第 0 页，不会把读者甩进中间。
   */
  const pageRemapRef = useRef<{ pages: PageRange[]; page: number; chapterId: string | null } | null>(null);
  useEffect(() => {
    if (!isPaginated || pendingMeasure || pages.length === 0) return;
    const prev = pageRemapRef.current;
    pageRemapRef.current = { pages, page: safePage, chapterId: selectedChapterId };
    if (!prev || prev.pages === pages || prev.chapterId !== selectedChapterId) return;
    const anchor = prev.pages[prev.page]?.startIndex;
    if (anchor === undefined) return;
    const found = pages.findIndex((p) => anchor >= p.startIndex && anchor <= p.endIndex);
    if (found < 0) return;
    // 双页是偶数对齐的一张跨页（见下面 `pages[spreadIndex*2]` 那两行）
    const target = isDouble ? found - (found % 2) : found;
    // 这里 setState 的对象是"外部测量结果"（ResizeObserver→防抖重算），不是从 props 推出来的值
    if (target !== safePage) setCurrentPage(target);
  }, [pages, safePage, isPaginated, selectedChapterId, pendingMeasure, isDouble]);

  // ── 模式互换的章内位置搬运（第八轮 P2，两个方向的接线）────────
  // ① 翻页侧捕获：页码/章一变就记当前页首段的章内偏移（切回滚动时经
  //    getPaginatedCarryOffset 被 useContinuousScroll 的恢复腿取走）。失效窗（pages 空）跳过，
  //    保留上一次的有效值——getter 的章 id 守卫兜跨章的旧值。
  useEffect(() => {
    if (!isPaginated || !selectedChapterId) return;
    const page = isDouble ? pages[spreadIndex * 2] : pages[safePage];
    const measure = measureRef.current;
    if (!page || !measure) return;
    const offset = pageStartOffset(page, measure);
    if (offset !== null) paginatedPosRef.current = { chapterId: selectedChapterId, offset };
  }, [isPaginated, pages, spreadIndex, safePage, isDouble, selectedChapterId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ② 滚动→翻页：切过去的瞬间把滚动侧最后一次测到的章内偏移带走（scrollSampleRef
  //    每次滚动都刷新，capturedPosRef 只在真落盘时更新——作回退），等分页量完映射回
  //    "该偏移所在的页"。旧口径落在切换前残留的旧页码上，跟刚读的位置无关。
  const pendingPageCarryRef = useRef<{ chapterId: string; offset: number } | null>(null);
  const prevIsPaginatedRef = useRef(isPaginated);
  useEffect(() => {
    const was = prevIsPaginatedRef.current;
    prevIsPaginatedRef.current = isPaginated;
    if (!was && isPaginated) {
      const cap = scrollSampleRef.current ?? capturedPosRef.current;
      if (cap && cap.chapterId === selectedChapterRef.current && cap.chapterOffset > 0) {
        pendingPageCarryRef.current = { chapterId: cap.chapterId, offset: cap.chapterOffset };
      }
    }
  }, [isPaginated]);

  // ③ 滚动→翻页的应用腿：分页量完（pages 就绪、当前章对上）映射一次，随即销账
  useEffect(() => {
    const carry = pendingPageCarryRef.current;
    if (!carry) return;
    if (carry.chapterId !== selectedChapterId) {
      pendingPageCarryRef.current = null;
      return;
    }
    if (!isPaginated || pendingMeasure || pages.length === 0) return;
    const measure = measureRef.current;
    if (!measure) return;
    const target = pageAtOffset(pages, carry.offset, measure, isDouble);
    pendingPageCarryRef.current = null;
    if (target !== null && target !== safePage) setCurrentPage(target);
  }, [isPaginated, pendingMeasure, pages, selectedChapterId, isDouble, safePage]); // eslint-disable-line react-hooks/exhaustive-deps

  const goNextPage = useCallback(() => {
    if (pendingMeasure) return;
    if (isDouble) {
      const nextFirst = (spreadIndex + 1) * 2;
      if (nextFirst < totalPages) setCurrentPage(nextFirst);
      else if (nextChapter) { autoAdvanceTargetRef.current = nextChapter.id; goToChapter(nextChapter.id); }
    } else {
      if (safePage < totalPages - 1) setCurrentPage(safePage + 1);
      else if (nextChapter) { autoAdvanceTargetRef.current = nextChapter.id; goToChapter(nextChapter.id); }
    }
  }, [isDouble, spreadIndex, totalPages, safePage, nextChapter, goToChapter, pendingMeasure]);

  const goPrevPage = useCallback(() => {
    if (pendingMeasure) return;
    if (isDouble) {
      if (spreadIndex > 0) setCurrentPage((spreadIndex - 1) * 2);
      else if (prevChapter) goToChapter(prevChapter.id);
    } else {
      if (safePage > 0) setCurrentPage(safePage - 1);
      else if (prevChapter) goToChapter(prevChapter.id);
    }
  }, [isDouble, spreadIndex, safePage, prevChapter, goToChapter, pendingMeasure]);

  // 键盘快捷键
  const goNextPageRef = useRef(goNextPage);
  const goPrevPageRef = useRef(goPrevPage);
  useEffect(() => { goNextPageRef.current = goNextPage; }, [goNextPage]);
  useEffect(() => { goPrevPageRef.current = goPrevPage; }, [goPrevPage]);

  // ── 自动阅读 ────────────────────────────────────────────
  // 自动翻页目标章节：区分"hook 自动翻页切章"与"用户手动切章"（手动切章需停止自动阅读）。
  // 用"目标章节 id"而非布尔标记：startTransition 提交可能延迟到下一帧，
  // 布尔标记 + rAF 复位会提前失效，导致自动跨章被误判为手动切章而停止。
  const autoAdvanceTargetRef = useRef<string | null>(null);
  const handleAutoNextPage = useCallback(() => {
    goNextPageRef.current();
  }, []);

  // 分页模式是否已到最后一章末页（滚动模式的"到底"由 hook 内部检测）
  // totalPages > 0 前置：分页尚未算出（或空章节）时 safePage 恒为 0，
  // 不加此条件会在末章开启自动阅读的瞬间误判"已到末页"而误报停止
  const isAtEnd = useCallback(
    () => totalPages > 0 && currentIndex >= chapters.length - 1 && safePage >= totalPages - 1,
    [currentIndex, chapters.length, safePage, totalPages]
  );

  const handleAutoReadStop = useCallback((reason: "end" | "user") => {
    setAutoReadEnabled(false);
    if (reason === "end") showToast("已阅读到底部，自动阅读已停止");
  }, [setAutoReadEnabled]);

  // 正文容器：分页模式为翻页容器，滚动模式为滚动容器（两者互斥渲染，同一时刻只存在一个）
  const autoReadContentRef = isPaginated ? containerRef : scrollContainerRef;

  useAutoRead({
    enabled: autoReadEnabled,
    intervalSec: autoReadInterval,
    speedLinesPerSec: autoReadSpeed,
    lineHeightPx: lineHeightPx, // 行高 = 字号 × 行高倍数（滚动速度换算用）
    paginated: isPaginated,
    scrollRef: scrollContainerRef,
    contentRef: autoReadContentRef,
    onNextPage: handleAutoNextPage,
    isAtEnd,
    hasMoreContent: hasMoreScrollContent,
    onStop: handleAutoReadStop,
  });

  // 自动阅读期间保持屏幕常亮（防移动端息屏）
  useScreenWakeLock(autoReadEnabled, "自动阅读");

  // 自动阅读开启期间，用户打开设置面板 / 切换阅读模式 → 视为干扰，停止
  // （切换沉浸模式不停自动阅读：沉浸时顶栏隐藏，用底部悬浮停止按钮控制）
  const autoReadEnabledRef = useRef(autoReadEnabled);
  useEffect(() => { autoReadEnabledRef.current = autoReadEnabled; });
  useEffect(() => {
    if (autoReadEnabledRef.current) setAutoReadEnabled(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showFontPanel, summaryOpen, readingMode]);

  // TTS 互斥：用户开始语音朗读 → 停止自动阅读（两者都是"自动前进"，不能同时跑）
  const ttsPlaying = useTTSStore((s) => s.playing);
  useEffect(() => {
    if (ttsPlaying && autoReadEnabledRef.current) setAutoReadEnabled(false);
  }, [ttsPlaying, setAutoReadEnabled]);

  // 分页模式：章节变化时，若并非自动翻页导致 → 停止自动阅读
  // （消费逻辑放 useCallback 内：与 goNextPage 写入一致，React Compiler 允许
  //   在 hook 参数内部修改 ref，禁止在 hook 外部修改）
  const consumeAutoAdvanceTarget = useCallback(() => {
    const t = autoAdvanceTargetRef.current;
    // ref 是可变容器，被多个 hook 闭包共享读取/写入是预期用法（React Compiler 静态分析误报）
    // eslint-disable-next-line react-hooks/immutability
    autoAdvanceTargetRef.current = null;
    return t;
  }, []);
  useEffect(() => {
    if (!isPaginated) return;
    const autoAdvanced = consumeAutoAdvanceTarget() === selectedChapterId;
    if (autoReadEnabledRef.current && !autoAdvanced) setAutoReadEnabled(false);
  }, [selectedChapterId, isPaginated, setAutoReadEnabled, consumeAutoAdvanceTarget]);

  // 滚动容器 ref（用于键盘滚动）
  const scrollContainerRefForKeys = scrollContainerRef;

  const readingShortcuts = useMemo<ShortcutBinding[]>(() => {
    if (!isPaginated) {
      return [
        { key: "ArrowLeft", action: () => {
          const el = scrollContainerRefForKeys.current;
          if (el) el.scrollBy({ top: -el.clientHeight * 0.8, behavior: "smooth" });
        }, description: "向上翻页" },
        { key: "ArrowRight", action: () => {
          const el = scrollContainerRefForKeys.current;
          if (el) el.scrollBy({ top: el.clientHeight * 0.8, behavior: "smooth" });
        }, description: "向下翻页" },
        { key: "PageUp", action: () => {
          const el = scrollContainerRefForKeys.current;
          if (el) el.scrollBy({ top: -el.clientHeight * 0.8, behavior: "smooth" });
        }, description: "向上翻页" },
        { key: "PageDown", action: () => {
          const el = scrollContainerRefForKeys.current;
          if (el) el.scrollBy({ top: el.clientHeight * 0.8, behavior: "smooth" });
        }, description: "向下翻页" },
        { key: "+", action: () => setFontSize(Math.min(24, fontSize + 1)), description: "增大字号" },
        { key: "-", action: () => setFontSize(Math.max(12, fontSize - 1)), description: "减小字号" },
        { key: "i", action: onToggleImmersive, description: "切换沉浸模式" },
      ];
    }
    return [
      { key: "ArrowLeft", action: () => goPrevPageRef.current(), description: "上一页" },
      { key: "ArrowRight", action: () => goNextPageRef.current(), description: "下一页" },
      { key: "PageUp", action: () => goPrevPageRef.current(), description: "上一页" },
      { key: "PageDown", action: () => goNextPageRef.current(), description: "下一页" },
      { key: " ", action: () => goNextPageRef.current(), description: "下一页", when: () => !showFontPanel && (document.activeElement?.tagName ?? "") !== "BUTTON" },
      { key: "+", action: () => setFontSize(Math.min(24, fontSize + 1)), description: "增大字号" },
      { key: "-", action: () => setFontSize(Math.max(12, fontSize - 1)), description: "减小字号" },
      { key: "i", action: onToggleImmersive, description: "切换沉浸模式" },
    ];
  }, [isPaginated, fontSize, setFontSize, onToggleImmersive, scrollContainerRefForKeys, showFontPanel]);
  useKeyboardShortcuts(readingShortcuts);

  // 翻页模式触摸滑动
  const handleTouchStart = (e: React.TouchEvent) => {
    touchRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (!touchRef.current) return;
    const dx = e.changedTouches[0].clientX - touchRef.current.x;
    const dy = e.changedTouches[0].clientY - touchRef.current.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0) goNextPage(); else goPrevPage();
    }
    touchRef.current = null;
  };

  // 翻页模式滚轮
  const lastWheelRef = useRef(0);
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (!isPaginated) return;
    const now = Date.now();
    if (now - lastWheelRef.current < 300) return;
    if (Math.abs(e.deltaY) < 30) return;
    lastWheelRef.current = now;
    if (e.deltaY > 0) goNextPage(); else goPrevPage();
  }, [isPaginated, goNextPage, goPrevPage]);

  // 翻页模式点击
  const handlePageClick = (e: React.MouseEvent) => {
    if (!tapGesturesEnabled()) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    if (ratio < 1 / 3) goPrevPage();
    else if (ratio > 2 / 3) goNextPage();
    else {
      // 中间区域双击切换沉浸模式（与滚动模式保持一致）
      const now = Date.now();
      if (now - lastTapRef.current < 300) {
        onToggleImmersive();
        lastTapRef.current = 0; // 防止三次点击再次触发
      } else {
        lastTapRef.current = now;
      }
    }
  };

  const cycleFontWeight = () => {
    const idx = FONT_WEIGHTS.findIndex((w) => w.value === fontWeight);
    setFontWeight(FONT_WEIGHTS[(idx + 1) % FONT_WEIGHTS.length].value);
  };

  if (!chapter) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground">
        <p>请从左侧选择一个章节</p>
      </div>
    );
  }

  const currentWeightLabel = FONT_WEIGHTS.find((w) => w.value === fontWeight)?.label || "正常";
  const textStyles: React.CSSProperties = { fontSize: `${fontSize}px`, lineHeight, fontWeight, fontFamily };

  const renderPage = (page: PageRange | undefined) => {
    if (!page || !contentParagraphs.length) return null;
    const items: React.ReactNode[] = [];
    const end = Math.min(page.endIndex, contentParagraphs.length - 1);
    for (let i = page.startIndex; i <= end; i++) {
      const para = contentParagraphs[i];
      if (!para) continue;
      const trimmed = para.trim();
      if (!trimmed) {
        items.push(<br key={i} />);
      } else {
        // F1: 高亮当前朗读段落
        const hl = ttsActive && ttsParagraph === i;
        items.push(
          <p key={i} data-tts-paragraph={i} className={`text-justify ${hl ? "bg-primary/10 border-l-2 border-primary pl-3 rounded-r" : ""}`} style={{ marginBottom: `${paragraphSpacing}px` }}>
            {trimmed}
          </p>
        );
      }
    }
    return items;
  };

  // 空章节/分页未就绪时 totalPages 为 0，页码显示 "1 / 0" 会造成困惑；
  // 渲染层此时整章兜底为一页，页码同步显示为 "1 / 1"
  const displayTotalPages = Math.max(totalPages, 1);
  const pageLabel = isDouble
    ? `${spreadIndex * 2 + 1}${spreadIndex * 2 + 2 < totalPages ? `-${spreadIndex * 2 + 2}` : ""}`
    : `${safePage + 1}`;

  // TTS AudioPlayer 配置（在两种模式外渲染，切换时不卸载）
  const audioPlayer = currentNovel && chapter ? (
    <AudioPlayer
      novelId={currentNovel.id}
      chapterContent={chapter.content || null}
      chapterIndex={currentIndex}
      chapterTitle={chapter.title}
      // U8: 翻章时根据模式触发放内容加载（懒加载兼容）
      onPrevChapter={currentIndex > 0 ? () => {
        const prevId = chapters[currentIndex - 1]?.id;
        if (isPaginated) goToChapter(prevId);
        else {
          const release = suppressIO(prevId);
          setSelectedChapter(prevId);
          scrollToChapter(prevId);
          scheduleRelease(release);
        }
      } : undefined}
      onNextChapter={currentIndex < chapters.length - 1 ? () => {
        const nextId = chapters[currentIndex + 1]?.id;
        if (isPaginated) goToChapter(nextId);
        else {
          const release = suppressIO(nextId);
          setSelectedChapter(nextId);
          scrollToChapter(nextId);
          scheduleRelease(release);
        }
      } : undefined}
    />
  ) : null;

  // 构建模式相关的内容（赋值给变量，最后统一 return）
  let content: React.ReactNode;

  // ========================================
  // 翻页模式渲染（完全保留原逻辑）
  // ========================================
  if (isPaginated) {
    const leftPage = isDouble ? pages[spreadIndex * 2] : pages[safePage];
    const rightPage = isDouble ? pages[spreadIndex * 2 + 1] : undefined;

    const renderControls = (
      <div className="flex-1 flex flex-col h-full">
        <TopBar
          chapter={chapter} currentIndex={currentIndex} chapters={chapters}
          summaryOpen={summaryOpen}
          hasSummary={hasSummary}
          showFontPanel={showFontPanel} setShowFontPanel={setShowFontPanel}
          onToggleImmersive={onToggleImmersive}
          fontSize={fontSize} setFontSize={setFontSize}
          fontWeight={fontWeight} cycleFontWeight={cycleFontWeight} currentWeightLabel={currentWeightLabel}
          lineHeight={lineHeight} setLineHeight={setLineHeight}
          paragraphSpacing={paragraphSpacing} setParagraphSpacing={setParagraphSpacing}
          fontFamily={fontFamily} setFontFamily={setFontFamily}
          readingMode={readingMode} setReadingMode={setReadingMode}
          autoSwitchPageMode={autoSwitchPageMode} setAutoSwitchPageMode={setAutoSwitchPageMode}
          autoReadInterval={autoReadInterval} setAutoReadInterval={setAutoReadInterval}
          autoReadSpeed={autoReadSpeed} setAutoReadSpeed={setAutoReadSpeed}
          immersive={immersive}
          windowWidth={windowWidth}
          isIndexLoading={isIndexLoading}
        />

        <div
          ref={containerRef}
          className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
          style={{ touchAction: "none" }}
          onClick={handlePageClick}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          <div
            style={{
              position: "absolute", visibility: "hidden", pointerEvents: "none",
              padding: `${activePadding}px`, boxSizing: "border-box",
            }}
          >
            <div style={{ width: contentWidth || "100%", overflow: "hidden" }}>
              <div ref={measureRef} className="prose prose-neutral dark:prose-invert max-w-none" style={textStyles}>
                {contentParagraphs.map((p, i) => {
                  const trimmed = p.trim();
                  if (!trimmed) return <br key={i} />;
                  return (
                    <p key={i} className="text-justify" style={{ marginBottom: `${paragraphSpacing}px` }}>
                      {trimmed}
                    </p>
                  );
                })}
              </div>
            </div>
          </div>

          {isDouble ? (
            <div key={`${selectedChapterId}-${spreadIndex}`} className="h-full flex justify-center auto-read-page-in">
              <div className="h-full flex" style={{ width: pageWidth * 2 + SPINE_WIDTH }}>
                <div className="overflow-hidden flex-1" style={{ padding: `${activePadding}px` }}>
                  <div className="prose prose-neutral dark:prose-invert max-w-none" style={textStyles}>
                    {totalPages > 0 ? renderPage(leftPage) : renderPage({ startIndex: 0, endIndex: contentParagraphs.length - 1 })}
                  </div>
                </div>
                <div className="w-px bg-border/30 shrink-0" />
                <div className="overflow-hidden flex-1" style={{ padding: `${activePadding}px` }}>
                  <div className="prose prose-neutral dark:prose-invert max-w-none" style={textStyles}>
                    {totalPages > 0 ? renderPage(rightPage) : null}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div key={`${selectedChapterId}-${safePage}`} className="flex-1 min-h-0 overflow-hidden auto-read-page-in" style={{ padding: `${activePadding}px` }}>
              <div className="mx-auto overflow-hidden" style={{ width: contentWidth || "100%", maxWidth: MAX_SINGLE_WIDTH }}>
                <div className="prose prose-neutral dark:prose-invert max-w-none" style={textStyles}>
                  {totalPages > 0 ? renderPage(leftPage) : renderPage({ startIndex: 0, endIndex: contentParagraphs.length - 1 })}
                </div>
              </div>
            </div>
          )}

          {/* 自动阅读（分页模式）页内倒计时进度条：随翻页间隔线性填充，翻页/切章时重置 */}
          {autoReadEnabled && (
            <div className="pointer-events-none absolute bottom-0 left-0 right-0 h-0.5 bg-primary/10" aria-hidden="true">
              <div
                key={`${selectedChapterId}-${safePage}`}
                className="h-full w-full bg-primary/60 origin-left"
                style={{ animation: `autoReadProgress ${autoReadInterval}s linear forwards` }}
              />
            </div>
          )}
        </div>

        {!immersive && (
          <BottomNav
            ref={bottomNavRef}
            immersive={immersive}
            // 窗内不知道"本页之后还有没有页"，所以邻章在的时候先写「上一页／下一页」，量完再换成章题
            // ——护栏已经让跨章那一下点不动了，按钮继续写着章题就是第二句假话。两头本来就没邻章的
            // （第一章／最后一章）不动：那两句在窗内也是实话。
            prevLabel={safePage > 0 || (pendingMeasure && !!prevChapter) ? "上一页" : (prevChapter ? prevChapter.title : "已是第一章")}
            nextLabel={safePage < totalPages - 1 || (pendingMeasure && !!nextChapter) ? "下一页" : (nextChapter ? nextChapter.title : "已是最后一章")}
            onPrev={() => { setAutoReadEnabled(false); goPrevPage(); }}
            onNext={() => { setAutoReadEnabled(false); goNextPage(); }}
            prevDisabled={safePage === 0 && !prevChapter}
            nextDisabled={safePage >= totalPages - 1 && !nextChapter}
            loadingChapter={loadingChapter}
            pageLabel={`${pageLabel} / ${displayTotalPages}`}
          />
        )}

      </div>
    );
    content = renderControls;
  } else {
  // ========================================
  // 连续滚动模式渲染
  // ========================================
  content = (
    <div className="flex-1 flex flex-col h-full">
      <TopBar
        chapter={chapter} currentIndex={currentIndex} chapters={chapters}
        summaryOpen={summaryOpen}
        hasSummary={hasSummary}
        showFontPanel={showFontPanel} setShowFontPanel={setShowFontPanel}
        onToggleImmersive={onToggleImmersive}
                  fontSize={fontSize} setFontSize={setFontSize}
                  fontWeight={fontWeight} cycleFontWeight={cycleFontWeight} currentWeightLabel={currentWeightLabel}
                  lineHeight={lineHeight} setLineHeight={setLineHeight}
                  paragraphSpacing={paragraphSpacing} setParagraphSpacing={setParagraphSpacing}
                  fontFamily={fontFamily} setFontFamily={setFontFamily}
                  readingMode={readingMode} setReadingMode={setReadingMode}
                  autoSwitchPageMode={autoSwitchPageMode} setAutoSwitchPageMode={setAutoSwitchPageMode}
                  autoReadInterval={autoReadInterval} setAutoReadInterval={setAutoReadInterval}
                  autoReadSpeed={autoReadSpeed} setAutoReadSpeed={setAutoReadSpeed}
                  immersive={immersive}
                  windowWidth={windowWidth}
                  isIndexLoading={isIndexLoading}
              />

      {/* 连续滚动容器 + 自动阅读基准线/行高亮覆盖层 */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto scroll-smooth chapter-scroll-container"
        onClick={(e) => {
          // 双击中间区域切换沉浸模式（与分页那处点按共用同一道闸门）
          if (!tapGesturesEnabled() || !onToggleImmersive) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = (e.clientX - rect.left) / rect.width;
          if (ratio < 1 / 3 || ratio > 2 / 3) return; // 只响应中间区域
          const now = Date.now();
          if (now - lastTapRef.current < 300) {
            onToggleImmersive();
            lastTapRef.current = 0; // 防止三次点击再次触发
          } else {
            lastTapRef.current = now;
          }
        }}
      >
        <div className="max-w-3xl mx-auto px-4 md:px-6 pb-24 md:pb-20">
          {/* 顶部哨兵（IntersectionObserver 触发向前加载） */}
          <div ref={topSentinelRef} className="h-px" />

          {loadedChapters.map((ch) => (
            <div
              key={ch.id}
              data-chapter-id={ch.id}
              className="chapter-section"
              style={{ contain: "content", contentVisibility: "auto", containIntrinsicSize: "0 500px" }}
            >
              {/* 章节分割线 */}
              {ch.id !== loadedChapters[0]?.id && (
                <div className="chapter-divider">
                  <div className="h-px bg-border/50 my-6 md:my-8" />
                </div>
              )}

              {/* 章节标题 */}
              <div className="pt-4 md:pt-6 pb-2">
                <h2 className="text-lg md:text-xl font-semibold">{ch.title}</h2>
                <p className="text-xs text-muted-foreground mt-1">
                  {ch.content.length.toLocaleString()} 字
                </p>
              </div>

              {/* 章节内容 */}
              <div className="prose prose-neutral dark:prose-invert max-w-none" style={textStyles}>
                <ChapterParagraphs
                  content={ch.content}
                  paragraphSpacing={paragraphSpacing}
                  ttsActive={ttsActive}
                  ttsParagraph={ttsParagraph}
                  chapterId={ch.id}
                  selectedChapterId={selectedChapterId}
                />
              </div>
            </div>
          ))}

          {/* 底部哨兵（IntersectionObserver 触发向后加载） */}
          <div ref={bottomSentinelRef} className="h-px" />

          {/* 加载更多提示 */}
          {isLoadingMore && (
            <div className="flex items-center justify-center py-8 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
              <span className="text-sm">加载中...</span>
            </div>
          )}
        </div>
      </div>

      {/* 自动阅读（滚动模式）覆盖层：视口中线基准线 + 当前行高亮，正文流过即"罩住"正在读的行 */}
      {autoReadEnabled && (
        <div className="pointer-events-none absolute inset-0 z-10" aria-hidden="true">
          <div className="absolute left-0 right-0 border-t border-dashed border-primary/40" style={{ top: "50%" }} />
          <div
            className="absolute left-0 right-0 max-w-3xl mx-auto bg-primary/10 rounded-sm"
            style={{ top: `calc(50% - ${lineHeightPx / 2}px)`, height: `${lineHeightPx}px` }}
          />
        </div>
      )}
      </div>

      {/* 沉浸模式 + 自动阅读：顶栏/底栏隐藏，底部悬浮停止按钮作为控制入口 */}
      {immersive && autoReadEnabled && (
        <button
          onClick={() => setAutoReadEnabled(false)}
          className="fixed bottom-[calc(env(safe-area-inset-bottom)+1.5rem)] left-1/2 -translate-x-1/2 z-40 flex items-center gap-1.5 rounded-full border bg-card/95 backdrop-blur px-4 h-10 text-sm shadow-lg"
          title="停止自动阅读"
        >
          <Pause className="h-4 w-4" />
          停止自动阅读
        </button>
      )}

      {/* 底部导航 */}
      {!immersive && (
        <BottomNav
          ref={bottomNavRef}
          immersive={immersive}
          prevLabel={prevChapter ? prevChapter.title : "已是第一章"}
          nextLabel={nextChapter ? nextChapter.title : "已是最后一章"}
          onPrev={() => {
            if (prevChapter) {
              const release = suppressIO(prevChapter.id);
              setSelectedChapter(prevChapter.id);
              scrollToChapter(prevChapter.id);
              scheduleRelease(release);
            }
          }}
          onNext={() => {
            if (nextChapter) {
              const release = suppressIO(nextChapter.id);
              setSelectedChapter(nextChapter.id);
              scrollToChapter(nextChapter.id);
              scheduleRelease(release);
            }
          }}
          prevDisabled={!prevChapter}
          nextDisabled={!nextChapter}
          loadingChapter={null}
          pageLabel={`${currentIndex + 1} / ${chapters.length}`}
        />
      )}
    </div>
  );
  } // end else (scroll mode)

  // 统一 return：内容 + 始终挂载的 AudioPlayer（切换模式不卸载）
  return <>{content}{audioPlayer}</>;
}
