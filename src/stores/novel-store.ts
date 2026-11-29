import { create } from "zustand";
import type { Novel } from "@/parsers/types";
import { userKey } from "@/lib/user-utils";

export interface ReadPosition { chapterId: string; chapterIndex: number; scrollTop?: number; /** 章节内偏移量（像素），相对于章节元素顶部 */ chapterOffset?: number; /** 同步冲突解决时间戳 */ updatedAt?: number }

// Shallow equality helper for Zustand selectors
export function shallow<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

interface NovelState {
  currentNovel: Novel | null;
  novels: Novel[];
  selectedChapterId: string | null;
  readingPositions: Record<string, ReadPosition>;
  /** 用户刚点过目录/翻页跳章：短时间内进度优先记这一章，别被还在旧位置的测量覆盖 */
  explicitSelection: { chapterId: string; at: number; scrollTop?: number } | null;
  lastOpenedVersion: number; // 每次打开小说时递增，用于书架排序响应
  setCurrentNovel: (novel: Novel | null) => void;
  setSelectedChapter: (chapterId: string | null, scrollTop?: number, explicit?: boolean) => void;
  addNovel: (novel: Novel) => void;
  removeNovel: (novelId: string) => void;
  getReadingPosition: (novelId: string) => ReadPosition | null;
  saveReadingPosition: (novelId: string, chapterId: string, chapterIndex: number, scrollTop?: number, chapterOffset?: number) => void;
  saveScrollTop: (scrollTop: number, chapterOffset?: number, chapterId?: string, chapterIndex?: number) => void;
  /** 给指定那本书更新滚动字段（切书时上一本的收尾落盘要用，不能靠 currentNovel）。
   * 传了 chapterId／chapterIndex 时一并更新：偏移是量着那一章算出来的，章节必须同源。 */
  saveScrollTopFor: (novelId: string, scrollTop: number, chapterOffset: number, chapterId?: string, chapterIndex?: number) => void;
  /**
   * 云端那条进度落成"本机这一条"。**唯一不许照 `saveReadingPosition` 抄的一格是 `updatedAt`**：
   * 那一只手现造 `Date.now()`，用它落云端下来的旧位置会把旧值盖成"这台最新"，
   * 下一发上云就拿它去盖另一台的新进度（㉛ 那把设备戳必须跟着云端那份走）。
   */
  applyCloudPosition: (novelId: string, pos: { chapterId: string; chapterIndex: number; scrollTop?: number; chapterOffset?: number; updatedAt: number }) => void;
  addChapters: (chapters: Novel["chapters"]) => void;
  /**
   * 从 localStorage 重新加载阅读进度（登录/切换用户后调用）。
   *
   * 背景：readingPositions 只在模块加载时从 localStorage 读一次，而 localStorage
   * 的 key 带用户名后缀（userKey）。应用启动时（未登录）读到的是无后缀 key →
   * 空对象；登录完成后没有代码重新加载 → 打开小说时查不到进度 → 回到第一章。
   * 离线重登时 syncOnce 失败、没有服务器数据合并，问题必然复现。
   * 此方法在登录/切换用户后重新读取当前用户的进度，覆盖在线/离线两种场景。
   */
  reloadReadingPositions: () => void;
}

function loadPositions(): Record<string, ReadPosition> {
  try {
    return JSON.parse(localStorage.getItem(userKey("novel-reader-positions")) || "{}");
  } catch (e) {
    console.debug("[novel-store] 读取阅读位置失败:", e instanceof Error ? e.message : e);
    return {};
  }
}

function savePositions(positions: Record<string, ReadPosition>) {
  try { localStorage.setItem(userKey("novel-reader-positions"), JSON.stringify(positions)); } catch { /* ignore */ }
}

/** 一次滚动位置测量，带着"它是哪本书的"这个标记 */
export interface CapturedPosition {
  novelId: string;
  scrollTop: number;
  chapterOffset: number;
  /** 量到这份偏移时那一章的 id／序号：必须和 offset 同源，不能沿用“检测到的当前章” */
  chapterId?: string;
  chapterIndex?: number;
}

/**
 * 切书/退出时，上一本书该写成什么位置；null = 什么都不写。
 *
 * 只认标记相同的测量值：effect 跑起来时容器已经是新书的 DOM（甚至已脱离文档，
 * scrollTop 读回 0），拿那种数字写旧书就是把进度覆盖坏（round 3 R-77）。
 */
/**
 * 显式跳章的选择什么时候还算数（第九轮 R-B3）。
 *
 * 旧口径：只看 `at` 起 3 秒的时间窗。短书（3 章同屏、261 字）点目录跳第 3 章时
 * 物理 scrollTop 根本不动，3 秒一过 IO 检测按视口把"当前章"判回第 2 章，进度
 * 被悄悄改回（真后端 R-B3 量到 t=3500ms 从 idx=2 变 idx=1，updatedAt 没变）。
 * 时间不是"用户改主意"的证据——**滚动才是**：只要 scrollTop 还在跳章那一刻
 * 附近（用户没真的滚走），显式选择就继续算数；真滚走了才交还给 IO 检测。
 * 30 秒硬顶兜底：极端场景下（目标章之外的大段内容塌缩）不能永久冻结检测。
 */
export const EXPLICIT_SELECTION_MAX_MS = 30_000;
const EXPLICIT_SCROLL_EPSILON_PX = 4;
export function explicitStillAuthoritative(
  explicit: { chapterId: string; at: number; scrollTop?: number } | null,
  measuredScrollTop: number | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!explicit || nowMs - explicit.at >= EXPLICIT_SELECTION_MAX_MS) return false;
  if (measuredScrollTop === undefined || explicit.scrollTop === undefined) return true; // 量不到滚动就退回时间窗（30s）
  return Math.abs(measuredScrollTop - explicit.scrollTop) <= EXPLICIT_SCROLL_EPSILON_PX;
}

export function pickFlushPosition(
  prevId: string,
  captured: CapturedPosition | null,
): { scrollTop: number; chapterOffset: number; chapterId?: string; chapterIndex?: number } | null {
  return captured && captured.novelId === prevId
    ? {
        scrollTop: captured.scrollTop,
        chapterOffset: captured.chapterOffset,
        chapterId: captured.chapterId,
        chapterIndex: captured.chapterIndex,
      }
    : null;
}

export function getLastOpenedTimes(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(userKey("novel-reader-last-opened")) || "{}");
  } catch { return {}; }
}

export const useNovelStore = create<NovelState>((set, get) => ({
  currentNovel: null,
  novels: [],
  selectedChapterId: null,
  readingPositions: loadPositions(),
  explicitSelection: null,
  lastOpenedVersion: 0,

  setCurrentNovel: (novel) => {
    if (novel) {
      const pos = get().readingPositions[novel.id];
      const chapter = pos
        ? novel.chapters.find((c) => c.id === pos.chapterId)
        : null;
      const selectedId = chapter?.id ?? novel.chapters[0]?.id ?? null;
      const selectedIdx = chapter
        ? novel.chapters.findIndex((c) => c.id === chapter.id)
        : 0;
      // 仅在“纯定位”场景保留已有时间戳：有进度且能匹配到章节（打开同一进度）
      // 时，不刷新 updatedAt，避免把“打开动作”当作比实际阅读更晚的进度推送。
      // 其余情况（无进度、或进度章节已失效）视为章节变化，刷新时间戳。
      const pureReposition = !!(pos && chapter);
      const positions = {
        ...get().readingPositions,
        [novel.id]: {
          chapterId: selectedId,
          chapterIndex: selectedIdx >= 0 ? selectedIdx : 0,
          // 保留已有的滚动位置——仅限"纯定位"（打开同一进度）。
          // 第八轮 P2：进度章已失效（重解析/删章后）回退到第一章时，旧章的像素偏移
          // 不能跟着带过来——那点偏移套到新章上＝开书落到中途，随后 IO 检测又改写进度。
          scrollTop: pureReposition ? pos?.scrollTop : 0,
          chapterOffset: pureReposition ? pos?.chapterOffset : 0,
          updatedAt: pureReposition ? pos?.updatedAt ?? Date.now() : Date.now(),
        },
      };
      savePositions(positions);
      try {
        const opened = getLastOpenedTimes();
        opened[novel.id] = Date.now();
        localStorage.setItem(userKey("novel-reader-last-opened"), JSON.stringify(opened));
      } catch { /* ignore */ }
      set({
        currentNovel: novel,
        selectedChapterId: selectedId,
        readingPositions: positions,
        explicitSelection: null,
        lastOpenedVersion: get().lastOpenedVersion + 1,
      });
    } else {
      set({ currentNovel: null, selectedChapterId: null, explicitSelection: null });
    }
  },

  setSelectedChapter: (chapterId, scrollTop, explicit = true) => {
    const { currentNovel } = get();
    if (currentNovel && chapterId) {
      const prevExplicit = get().explicitSelection;
      // 用户刚点过目录：IO 检测报来另一章时，只有"用户真的滚走了"才算改主意。
      // 短书点第 3 章物理 scrollTop 不动，3 秒窗过后检测仍在旧位置——那不是意图（R-B3）。
      if (!explicit && explicitStillAuthoritative(prevExplicit, scrollTop)) return;
      const idx = currentNovel.chapters.findIndex((c) => c.id === chapterId);
      const existingPos = get().readingPositions[currentNovel.id];
      const positions = {
        ...get().readingPositions,
        [currentNovel.id]: {
          chapterId,
          chapterIndex: idx >= 0 ? idx : 0,
          scrollTop: scrollTop !== undefined ? scrollTop : existingPos?.scrollTop,
          // 显式跳章（目录／上下章）的落点是本章顶部：旧偏移属于上一章，沿用就是
          // "章节是这章、偏移是那章"（切书收尾再拿它写回去就是错位）。非显式是 IO 检测，
          // 紧接着的滚动保存会量出真实值，这里不替它编。
          chapterOffset: explicit ? 0 : existingPos?.chapterOffset,
          updatedAt: Date.now(),
        },
      };
      savePositions(positions);
      // 用户显式跳章 ⇒ 记下目标 + 当时 scrollTop；检测（非显式）报来另一章 ⇒ 说明读者已经滚过去了，清掉旧目标
      const nextExplicit = explicit
        ? { chapterId, at: Date.now(), scrollTop }
        : prevExplicit?.chapterId === chapterId ? prevExplicit : null;
      set({ selectedChapterId: chapterId, readingPositions: positions, explicitSelection: nextExplicit });
      // 不在这里调用 pushNow()，位置数据由 saveScrollTop 每 3 秒自动同步
    } else {
      set({ selectedChapterId: chapterId, explicitSelection: null });
    }
  },

  addNovel: (novel) => set((s) => {
    if (s.novels.some((n) => n.id === novel.id)) return s;
    return { novels: [...s.novels, novel] };
  }),

  removeNovel: (novelId) =>
    set((s) => {
      const positions = { ...s.readingPositions };
      delete positions[novelId];
      savePositions(positions);
      return {
        novels: s.novels.filter((n) => n.id !== novelId),
        currentNovel: s.currentNovel?.id === novelId ? null : s.currentNovel,
        readingPositions: positions,
      };
    }),

  getReadingPosition: (novelId) => get().readingPositions[novelId] || null,

  saveReadingPosition: (novelId, chapterId, chapterIndex, scrollTop, chapterOffset?) => {
    const existingPos = get().readingPositions[novelId];
    const newScrollTop = scrollTop !== undefined ? scrollTop : existingPos?.scrollTop;
    const newChapterOffset = chapterOffset !== undefined ? chapterOffset : existingPos?.chapterOffset;
    // Skip update if nothing changed
    if (existingPos && existingPos.chapterId === chapterId && existingPos.chapterIndex === chapterIndex
        && existingPos.scrollTop === newScrollTop && existingPos.chapterOffset === newChapterOffset) return;
    const positions = {
      ...get().readingPositions,
      [novelId]: {
        chapterId,
        chapterIndex,
        scrollTop: newScrollTop,
        chapterOffset: newChapterOffset,
        updatedAt: Date.now(),
      },
    };
    savePositions(positions);
    set({ readingPositions: positions });
  },

  saveScrollTop: (scrollTop, chapterOffset, chapterId, chapterIndex) => {
    const { currentNovel, readingPositions } = get();
    if (!currentNovel) return;
    const existingPos = readingPositions[currentNovel.id];
    if (!existingPos) return;
    const newChapterOffset = chapterOffset ?? existingPos.chapterOffset;
    const nextChapterId = chapterId ?? existingPos.chapterId;
    const nextChapterIndex = chapterIndex ?? existingPos.chapterIndex;
    // Skip update if nothing changed
    if (
      existingPos.scrollTop === scrollTop &&
      existingPos.chapterOffset === newChapterOffset &&
      existingPos.chapterId === nextChapterId &&
      existingPos.chapterIndex === nextChapterIndex
    ) return;
    const positions = {
      ...readingPositions,
      [currentNovel.id]: {
        ...existingPos,
        scrollTop,
        chapterOffset: newChapterOffset,
        chapterId: nextChapterId,
        chapterIndex: nextChapterIndex,
      },
    };
    savePositions(positions);
    set({ readingPositions: positions });
  },

  saveScrollTopFor: (novelId, scrollTop, chapterOffset, chapterId, chapterIndex) => {
    const { readingPositions } = get();
    const existingPos = readingPositions[novelId];
    // 没有这本书的进度记录就不凭空造一条：章节信息我们并不知道，造出来是假数据
    if (!existingPos) return;
    const nextChapterId = chapterId ?? existingPos.chapterId;
    const nextChapterIndex = chapterIndex ?? existingPos.chapterIndex;
    if (
      existingPos.scrollTop === scrollTop &&
      existingPos.chapterOffset === chapterOffset &&
      existingPos.chapterId === nextChapterId &&
      existingPos.chapterIndex === nextChapterIndex
    ) return;
    // 与 saveScrollTop 一样不刷新 updatedAt：滚动不该被当成一次进度变更推给同步
    const positions = {
      ...readingPositions,
      [novelId]: {
        ...existingPos,
        scrollTop,
        chapterOffset,
        chapterId: nextChapterId,
        chapterIndex: nextChapterIndex,
      },
    };
    savePositions(positions);
    set({ readingPositions: positions });
  },

  applyCloudPosition: (novelId, pos) => {
    // 与 `saveReadingPosition` 差在一格：那一只手现造 `Date.now()`，这一只**照云端那一把设备时刻落**。
    // 刷新成"现在"会把刚从云上拿下来的旧进度变成本机最新，下一发再推回去就盖掉了另一台的新值（㉛）。
    const positions = {
      ...get().readingPositions,
      [novelId]: {
        chapterId: pos.chapterId,
        chapterIndex: pos.chapterIndex,
        scrollTop: pos.scrollTop,
        chapterOffset: pos.chapterOffset,
        updatedAt: pos.updatedAt,
      },
    };
    savePositions(positions);
    set({ readingPositions: positions });
  },

  addChapters: (chapters) => {
    const { currentNovel } = get();
    if (!currentNovel) return;

    // 第八轮 P2：跨书守卫——加载中回书架再开另一本，旧书迟到的 loadChapters 结果
    // 带着旧 novelId 迟到并进新书，index 冲突、章号/进度错乱直到重开。novelId 缺省
    // 的调用形状照旧收（历史调用方不都带）。
    const incoming = chapters.filter((ch) => !ch.novelId || ch.novelId === currentNovel.id);
    if (incoming.length === 0) return;

    // 创建章节映射（id -> 章节）
    const chapterMap = new Map(currentNovel.chapters.map(c => [c.id, c]));

    // 更新或添加章节
    for (const ch of incoming) {
      const existing = chapterMap.get(ch.id);
      if (existing) {
        // 更新现有章节（保留标题，更新内容）
        chapterMap.set(ch.id, { ...existing, content: ch.content });
      } else {
        // 添加新章节
        chapterMap.set(ch.id, ch);
      }
    }

    // 转换为数组并排序
    const mergedChapters = Array.from(chapterMap.values())
      .sort((a, b) => a.index - b.index);

    set({
      currentNovel: {
        ...currentNovel,
        chapters: mergedChapters,
      },
    });
  },

  reloadReadingPositions: () => {
    const loaded = loadPositions();
    const current = get().readingPositions;
    // 按 updatedAt 合并，而不是让 store 无条件覆盖 loaded：
    // 修复技术债——若 store 中残留旧进度（早于服务器拉取的新数据），
    // 直接展开会用旧值覆盖刚同步的服务器进度。改为保留 updatedAt 更新的
    // 一方，并保留各自独有字段（scrollTop, chapterOffset）。
    const merged = { ...loaded };
    for (const [novelId, pos] of Object.entries(current)) {
      const loadedPos = loaded[novelId];
      if (!loadedPos || (pos.updatedAt || 0) >= (loadedPos.updatedAt || 0)) {
        merged[novelId] = { ...loadedPos, ...pos };
      }
    }
    set({ readingPositions: merged });
  },
}));
