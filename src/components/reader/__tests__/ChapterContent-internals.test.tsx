import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ChapterContent } from "../ChapterContent";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useTTSStore } from "@/stores/tts-store";
import { useRAGStore } from "@/stores/rag-store";
import { loadChapters } from "@/db/repositories";
import type { Novel } from "@/parsers/types";
import type { UseAutoReadOptions } from "@/hooks/useAutoRead";
import type { ShortcutBinding } from "@/hooks/useKeyboardShortcuts";

/**
 * `ChapterContent` 内部那几件事——浏览器档（`e2e/specs/b3-read-modes.spec.ts`）量不到的另一半。
 *
 * e2e 钉的是"看得见的翻页"：底栏标签、页码那一格、点三块屏幕各是什么。它量不到的是
 * 三样：**自动阅读的互斥**（开面板/展开右栏/换模式/TTS 开播都要停，而 hook 自己跨章不算），
 * **到底判定的前置条件**（分页没量出来时不许说"读完了"），**懒加载取窗口的参数**
 * （`max(0, i-10)` 起 21 章）。这些坏起来的形状是"自动阅读悄悄停不掉"或"下一章永远载不进来"，
 * 界面上第一眼都看不出来。
 *
 * 桩只放在三处接缝上：`useAutoRead`（把组件交出去的回调接住，由测试按时钟点它）、
 * `useKeyboardShortcuts`（同理，接住绑定表）、`AudioPlayer`（真实现要 Web Audio）。
 * 分页是真的：`getBoundingClientRect` 换成一套确定的假几何，让 `usePagination` 自己算页数。
 */

const cap = vi.hoisted(() => ({
  autoRead: null as UseAutoReadOptions | null,
  shortcuts: [] as ShortcutBinding[],
  wake: [] as { active: boolean; reason: string }[],
}));

/** 桩下来的"浏览器动了没有"：判的是组件请求动到哪，不是浏览器真动到哪 */
const scrolledIntoView: HTMLElement[] = [];
const scrollRequests: { el: HTMLElement; top: number | null }[] = [];

vi.mock("@/hooks/useAutoRead", () => ({
  useAutoRead: (opts: UseAutoReadOptions) => {
    cap.autoRead = opts;
  },
}));

vi.mock("@/hooks/useKeyboardShortcuts", () => ({
  useKeyboardShortcuts: (bindings: ShortcutBinding[]) => {
    cap.shortcuts = bindings;
  },
}));

vi.mock("@/hooks/useScreenWakeLock", () => ({
  useScreenWakeLock: (active: boolean, reason: string) => {
    cap.wake.push({ active, reason });
  },
}));

vi.mock("@/components/tts/AudioPlayer", () => ({
  AudioPlayer: ({ chapterIndex }: { chapterIndex: number }) => (
    <div data-testid="audio-player">第 {chapterIndex} 章</div>
  ),
}));

vi.mock("@/db/repositories", () => ({
  loadChapters: vi.fn().mockResolvedValue([]),
}));

// ── 假几何：容器 600×500，每个 <p> 高 60、段间隔 4；滚动模式的章节盒各 2000 高 ──
// 分页真实依赖这两个数字：容器定 contentHeight，<p> 的 top 定切页位置；
// 章节盒的 top 定"章内偏移"（calcChapterOffset 判的就是它）。
const VIEW = { width: 600, height: 500 };
const PARA_HEIGHT = 60;
const PARA_STEP = 64;
const SECTION_STEP = 2000;

function rect(top: number, height: number, width: number): DOMRect {
  return {
    top, left: 0, right: width, bottom: top + height, x: 0, y: top, width, height,
    toJSON: () => ({}),
  } as DOMRect;
}

const realGetBoundingClientRect = Element.prototype.getBoundingClientRect;
/** 窄屏判据会把 `innerWidth` 改成 420，留一只初值好在 afterEach 里还原，别漏给同文件下一条 */
const realInnerWidth = window.innerWidth;
/** `setup.ts` 那只 `matchMedia` 桩恒回 `matches: false`（=鼠标），点按闸门的触摸那一支要靠它，得能换掉 */
const realMatchMedia = window.matchMedia;
const realScrollIntoView = Element.prototype.scrollIntoView;
const realScrollBy = Element.prototype.scrollBy;
const realScrollTo = Element.prototype.scrollTo;

function fakeGetBoundingClientRect(this: Element): DOMRect {
  const el = this as HTMLElement;
  // 翻页容器：ChapterContent 里唯一写了 touch-action:none 的那块
  if (el.style?.touchAction === "none") return rect(0, VIEW.height, VIEW.width);
  if (el.classList?.contains("chapter-section")) {
    const sibs = Array.from(el.parentElement?.children ?? []);
    const idx = sibs.filter((s) => s.classList.contains("chapter-section")).indexOf(el);
    // 真实几何是**视口坐标**：滚得越深，章节盒的 top 越往负走。组件算"章内偏移"用的
    // 正是 `elRect.top - containerRect.top + scrollTop`，桩要是直接给文档坐标就重复加了一次
    const box = el.closest(".chapter-scroll-container");
    return rect(Math.max(0, idx) * SECTION_STEP - (box?.scrollTop ?? 0), SECTION_STEP, VIEW.width);
  }
  if (el.tagName === "P") {
    let idx = 0;
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) idx++;
    return rect(idx * PARA_STEP, PARA_HEIGHT, VIEW.width - 48);
  }
  return rect(0, 0, 0);
}

/** 一章若干段：20 段按上面的几何切成 3 页（第 7、14 段各起新一页） */
function chapterOf(paragraphs: number): string {
  return Array.from({ length: paragraphs }, (_, i) => `第${i + 1}段 渡口那条船在天亮前解开缆。`).join("\n\n");
}

function novelOf(chapterCount: number, withContent: boolean[]): Novel {
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    id: `ch-${i + 1}`,
    title: `第${i + 1}章`,
    index: i,
    content: withContent[i] ? chapterOf(20) : "",
    novelId: "n1",
    startOffset: 0,
    endOffset: 0,
  }));
  return {
    id: "n1",
    title: "单元测试书",
    author: "作者",
    fileName: "unit.txt",
    fileFormat: "txt",
    totalChars: 1000,
    chapterCount,
    createdAt: 1,
    updatedAt: 1,
    chapters,
  } as unknown as Novel;
}

function mount(opts: {
  novel: Novel;
  chapterId: string;
  summaryOpen?: boolean;
}) {
  useNovelStore.setState({ currentNovel: opts.novel, selectedChapterId: opts.chapterId });
  return render(
    <ChapterContent
      summaryOpen={opts.summaryOpen ?? false}
      hasSummary={false}
      immersive={false}
      onToggleImmersive={() => {}}
    />,
  );
}

/** 推进到"容器尺寸量完 + 分页算完"（两个 effect 各排一次延时与帧） */
async function settle(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
}

const autoReadButton = () => screen.getByTitle("自动阅读（速度/间隔在字体面板中设置）");
const stopAutoReadButton = () => screen.getByTitle("停止自动阅读");
const fontPanelButton = () => screen.getByTitle("字体设置");
const pagingCanvas = () => document.querySelector<HTMLElement>('div[style*="touch-action"]')!;

/** `handlePageClick` 那两道点按手势的闸门：窄窗口 或 触摸设备（`tapGesturesEnabled`） */
function narrowScreen(): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
}

/** 拉宽到「桌面」那一档：旧口径（只看宽度）下点按整条不响应 */
function wideScreen(): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
}

/** 这根指针是手指（coarse）还是鼠标（fine）——点按闸门问的就是这一句 */
function pointerKind(kind: "coarse" | "fine"): void {
  window.matchMedia = ((query: string) => ({
    matches: query === "(pointer: coarse)" && kind === "coarse",
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

/** 点翻页容器上横向 clientX 那一处，再推进 ms 毫秒：刷掉 startTransition，又不越过那 100ms 防抖 */
async function tap(clientX: number, ms: number): Promise<void> {
  await act(async () => {
    fireEvent.click(pagingCanvas(), { clientX });
    vi.advanceTimersByTime(ms);
  });
}
const pageLabel = () => screen.getByText(/^\d+(-\d+)? \/ \d+$/);

/** 取组件交给 useAutoRead 的那份参数（每次渲染重记，拿到的就是当前这一次） */
const handed = () => {
  const opts = cap.autoRead;
  if (!opts) throw new Error("组件没把参数交给 useAutoRead");
  return opts;
};

const scrollBox = () => document.querySelector<HTMLElement>(".chapter-scroll-container")!;
const positions = () => useNovelStore.getState().readingPositions;

function seedPosition(novelId: string, pos: { chapterId: string; chapterIndex: number; scrollTop: number; chapterOffset: number }): void {
  useNovelStore.setState({ readingPositions: { ...positions(), [novelId]: pos } });
}

/** jsdom 里 `el.scrollTop = v` 写不进去（元素量不出可滚动尺寸，读回恒 0），所以钉在元素身上 */
function pinScrollTop(el: HTMLElement, value: number): void {
  Object.defineProperty(el, "scrollTop", { configurable: true, writable: true, value });
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function renameNovel(n: Novel, id: string): Novel {
  return { ...n, id, chapters: n.chapters.map((c) => ({ ...c, novelId: id })) } as Novel;
}

beforeEach(() => {
  Element.prototype.getBoundingClientRect = fakeGetBoundingClientRect;
  // jsdom 没实现这些：滚动模式一挂载就真会走到它们（恢复进度、跟随朗读）。
  // 只桩"浏览器会怎么动"，判的还是组件决定动到哪。
  scrolledIntoView.length = 0;
  scrollRequests.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledIntoView.push(this as HTMLElement);
  };
  Element.prototype.scrollTo = function (this: Element, arg?: ScrollToOptions | number | null) {
    const top = typeof arg === "object" && arg !== null ? (arg.top ?? null) : null;
    scrollRequests.push({ el: this as HTMLElement, top });
  } as typeof Element.prototype.scrollTo;
  Element.prototype.scrollBy = () => {};
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  // 默认那档假时钟不含 requestAnimationFrame（分页那圈是靠真实 16ms 混过去的），
  // 而"跳到朗读那一段所在的那一页"正是排在 rAF 上——不纳进来就推不动
  vi.useFakeTimers({
    toFake: [
      "setTimeout", "clearTimeout", "setInterval", "clearInterval",
      "setImmediate", "clearImmediate", "Date",
      "requestAnimationFrame", "cancelAnimationFrame", "performance",
    ],
  });
  useUIStore.setState({
    fontSize: 16, fontWeight: 400, lineHeight: 1.8, paragraphSpacing: 12,
    fontFamily: "serif", readingMode: "single", autoSwitchPageMode: false,
    autoReadEnabled: false, autoReadInterval: 5, autoReadSpeed: 2, offlineMode: false,
  });
  useRAGStore.setState({ indexLoadingKeys: new Set() });
  useTTSStore.setState({ playing: false, paused: false, generating: false, currentChapterIndex: -1, currentParagraph: -1 });
  cap.autoRead = null;
  cap.shortcuts = [];
  cap.wake = [];
  vi.mocked(loadChapters).mockReset().mockResolvedValue([]);
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = realGetBoundingClientRect;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: realInnerWidth });
  window.matchMedia = realMatchMedia;
  Element.prototype.scrollIntoView = realScrollIntoView;
  Element.prototype.scrollBy = realScrollBy;
  Element.prototype.scrollTo = realScrollTo;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("自动阅读的互斥：三停一不停", () => {
  it("打开字体面板 / 展开右栏 / 换阅读模式都算干扰，立刻停", async () => {
    const novel = novelOf(3, [true, true, true]);
    const { rerender } = mount({ novel, chapterId: "ch-1" });
    await settle();

    fireEvent.click(autoReadButton());
    expect(useUIStore.getState().autoReadEnabled).toBe(true);

    // ① 字体面板
    fireEvent.click(fontPanelButton());
    expect(useUIStore.getState().autoReadEnabled, "① 打开字体面板没让自动阅读停下来").toBe(false);
    expect(handed().enabled).toBe(false);

    // ② 右栏 AI 面板展开（prop 变化，不是组件自己的 state）
    useUIStore.getState().setAutoReadEnabled(true);
    rerender(
      <ChapterContent
        summaryOpen
        hasSummary={false}
        immersive={false}
        onToggleImmersive={() => {}}
      />,
    );
    expect(useUIStore.getState().autoReadEnabled, "② 展开右栏没让自动阅读停下来").toBe(false);

    // ③ 切换阅读模式
    useUIStore.getState().setAutoReadEnabled(true);
    useUIStore.getState().setReadingMode("scroll");
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(useUIStore.getState().autoReadEnabled, "③ 换阅读模式没让自动阅读停下来").toBe(false);
  });

  it("TTS 开播要停自动阅读：两个都在自动前进，不能同时跑", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    fireEvent.click(autoReadButton());
    expect(useUIStore.getState().autoReadEnabled).toBe(true);

    useTTSStore.setState({ playing: true });
    await act(async () => {
      vi.advanceTimersByTime(10);
    });
    expect(useUIStore.getState().autoReadEnabled).toBe(false);
  });

  it("hook 自己翻到下一章不算用户切章（不停），用户手动切章才算（停）", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    fireEvent.click(autoReadButton());

    // 由 hook 的回调驱动翻页：底栏那两个按钮按设计本来就会停，所以不能拿它们点
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        handed().onNextPage();
        vi.advanceTimersByTime(50);
      });
    }
    expect(pageLabel().textContent).toBe("1 / 3"); // 已经落到第二章第一页
    expect(useNovelStore.getState().selectedChapterId).toBe("ch-2");
    expect(useUIStore.getState().autoReadEnabled, "自动跨章不该被误判成手动切章").toBe(true);

    // 用户自己跳章：这才是要停的那一种
    useNovelStore.getState().setSelectedChapter("ch-3");
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(useUIStore.getState().autoReadEnabled).toBe(false);
  });

  it("屏幕常亮跟着自动阅读的开关走，理由写着「自动阅读」", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    expect(cap.wake.at(-1)).toEqual({ active: false, reason: "自动阅读" });

    fireEvent.click(autoReadButton());
    expect(cap.wake.at(-1)).toEqual({ active: true, reason: "自动阅读" });

    fireEvent.click(stopAutoReadButton());
    expect(cap.wake.at(-1)).toEqual({ active: false, reason: "自动阅读" });
  });

  it("滚动速度基准是「字号 × 行高倍数」，翻页模式才报 paginated", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    expect(handed().lineHeightPx).toBe(16 * 1.8);
    expect(handed().paginated).toBe(true);

    useUIStore.getState().setFontSize(20);
    await act(async () => {
      vi.advanceTimersByTime(10);
    });
    expect(handed().lineHeightPx).toBe(20 * 1.8);
  });
});

describe("到底判定", () => {
  it("分页还没量出来时不许说「已读到底」", async () => {
    mount({ novel: novelOf(1, [true]), chapterId: "ch-1" });
    // 不 settle：totalPages 仍是 0，safePage 恒为 0，此时少了前置条件就会误判到底
    expect(handed().isAtEnd()).toBe(false);

    await settle();
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        handed().onNextPage();
        vi.advanceTimersByTime(50);
      });
    }
    expect(pageLabel().textContent).toBe("3 / 3");
    expect(handed().isAtEnd()).toBe(true);
  });

  it("末章末页才算到底，中间章末页和末章首页都不算", async () => {
    mount({ novel: novelOf(2, [true, true]), chapterId: "ch-1" });
    await settle();
    expect(pageLabel().textContent).toBe("1 / 3");
    expect(handed().isAtEnd()).toBe(false);

    await toLastPage();
    expect(pageLabel().textContent).toBe("3 / 3");
    expect(handed().isAtEnd(), "本章翻到头，但后面还有章就不算读完").toBe(false);

    // 走底栏那枚跨章按钮（它会把页码归零，跟用户点到的东西是同一个）
    fireEvent.click(screen.getByRole("button", { name: "第2章" }));
    await settle();
    expect(pageLabel().textContent, "跨章要落回本章第一页").toBe("1 / 3");
    expect(handed().isAtEnd(), "末章第一页不算").toBe(false);
    await toLastPage();
    expect(pageLabel().textContent).toBe("3 / 3");
    expect(handed().isAtEnd()).toBe(true);
  });

  it("点目录换章（不经过底栏 goToChapter）也要落回本章第一页", async () => {
    mount({ novel: novelOf(2, [true, true]), chapterId: "ch-1" });
    await settle();
    await toLastPage();
    expect(pageLabel().textContent).toBe("3 / 3");

    // 目录（`ChapterNav`）走的是 `setSelectedChapter(id, undefined, true)` ＋ 自己滚过去，
    // 与底栏那枚跨章按钮**不是同一个入口**。分页渲染用的是**夹紧后**的页码，所以这里不归零，
    // 用户点第 2 章就会停在第 2 章的末页（2026-10-22 审计：旧判据只测了底栏那条替代路径）。
    await act(async () => {
      useNovelStore.getState().setSelectedChapter("ch-2", undefined, true);
    });
    await settle();
    expect(pageLabel().textContent, "点目录换章要落回本章第一页").toBe("1 / 3");
  });
});

describe("翻页手势", () => {
  it("滚轮：不到 30px 不算，300ms 内第二下不算，往回滚要回上一页", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    const canvas = pagingCanvas();

    fireEvent.wheel(canvas, { deltaY: 10 });
    expect(pageLabel().textContent, "轻划一下不该翻页").toBe("1 / 3");

    fireEvent.wheel(canvas, { deltaY: 120 });
    expect(pageLabel().textContent).toBe("2 / 3");

    fireEvent.wheel(canvas, { deltaY: 120 });
    expect(pageLabel().textContent, "300ms 内的连击要吞掉").toBe("2 / 3");

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.wheel(canvas, { deltaY: -120 });
    expect(pageLabel().textContent).toBe("1 / 3");
  });

  // 分页测量排在 100ms 防抖之后（`usePagination.ts:100`），窗内 `totalPages` 恒 0。
  // 渲染层此时把整章兜底成一页（`ChapterContent.tsx:627`），可导航那半没兜底：
  // `goNextPage` 见 `safePage(0) < totalPages-1(-1)` 不成立，就当"已在末页"跳进下一章。
  // CI 2026-09-29 第一次跑到这一格就撞上了（`B20` 点右缘后界面写着「第二章」）。
  it("页数还没量出来时点右缘：不许跳下一章，量完之后同一坐标要真翻页", async () => {
    narrowScreen();
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    expect(pageLabel().textContent, "未量出时那一格兜底成一页").toBe("1 / 1");

    // 600 宽容器里 560 → ratio 0.93 > 2/3；先推进 50ms 把 startTransition 刷出来，
    // 又不越过那 100ms 防抖——不然"没跳章"可能只是"还没刷"，判不到东西
    await tap(560, 50);
    expect(useNovelStore.getState().selectedChapterId, "测量窗内点右缘不该把人甩进下一章").toBe("ch-1");
    expect(pageLabel().textContent).toBe("1 / 1");
    // 护栏点了"不许跳"，底栏就不能再预告下一章——那枚按钮写着章题却按不动是第二句假话
    expect(screen.queryByRole("button", { name: "第2章" }), "窗内底栏不许写着下一章标题").toBeNull();
    expect(screen.getByRole("button", { name: "下一页" }).hasAttribute("disabled"), "窗内那一枚是活的下一页").toBe(false);

    // 对照：量完之后同一个坐标就是"下一页"（少了这一格，上面那条会连着"翻页整个坏了"一起绿）
    await settle();
    expect(pageLabel().textContent).toBe("1 / 3");
    await tap(560, 50);
    expect(pageLabel().textContent, "量出来之后同一坐标该翻到下一页").toBe("2 / 3");
  });

  it("页数还没量出来时点左缘：不许跳上一章，量完之后第一页往左才该回上一章", async () => {
    narrowScreen();
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-2" });

    await tap(40, 50); // ratio 0.067 < 1/3
    expect(useNovelStore.getState().selectedChapterId, "同一扇窗里的反向那一格").toBe("ch-2");
    expect(screen.getByRole("button", { name: "上一页" }), "窗内写着方向，不写章题").toBeTruthy();
    expect(screen.queryByRole("button", { name: "第1章" })).toBeNull();

    await settle();
    // 对照：量完之后本章第一页就该改口写上一章标题（少了这一格，"永远写上一页"也绿）
    expect(screen.getByRole("button", { name: "第1章" })).toBeTruthy();
    await tap(40, 50);
    expect(useNovelStore.getState().selectedChapterId, "量完之后本章第一页再往左就是上一章").toBe("ch-1");
  });

  it("点按翻页跟输入方式走：宽屏 + 手指照样翻页", async () => {
    // 旧口径只看宽度（`innerWidth >= 768` 就整条不响应），于是平板竖屏——iPad 正好 768 CSS px——
    // 用手指点两侧也不翻页。现在触摸设备任意宽度都接管。
    wideScreen();
    pointerKind("coarse");
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    expect(pageLabel().textContent, "样本没量出三页，后面两条判据会空转").toBe("1 / 3");

    await tap(560, 50); // ratio 0.93 > 2/3
    expect(pageLabel().textContent, "宽屏 + 手指：点右缘该翻到下一页").toBe("2 / 3");
    await tap(40, 50); // ratio 0.067 < 1/3
    expect(pageLabel().textContent, "宽屏 + 手指：点左缘该翻回上一页").toBe("1 / 3");
  });

  it("宽屏 + 鼠标：点两侧什么都不做（划选文字释放的那一下不算翻页）", async () => {
    // 这一格钉的是"放开触摸"这一刀没顺手把鼠标那半也放开。少了它，谓词写成恒真照样全绿，
    // 而桌面读者每选一次词就跳一页。
    // **左右各点一下再统一断言是假判据**：那两下正好抵消，恒真也绿（第一版就这么漏过去的）。
    wideScreen();
    pointerKind("fine");
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    expect(pageLabel().textContent).toBe("1 / 3");

    await tap(560, 50);
    expect(pageLabel().textContent, "桌面宽度 + 鼠标：点右缘不该翻页").toBe("1 / 3");

    // 往回那一发要先真的站到第 2 页：第 1 页点左缘本来就无事可做，判不出坏
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "下一页" }));
      vi.advanceTimersByTime(50);
    });
    expect(pageLabel().textContent).toBe("2 / 3");
    await tap(40, 50);
    expect(pageLabel().textContent, "桌面宽度 + 鼠标：点左缘不该翻回去").toBe("2 / 3");
  });

  it("空格翻页：字体面板开着、或焦点落在按钮上时让开", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    if (!cap.shortcuts.some((b) => b.key === " " && b.when)) throw new Error("空格绑定没带前置条件");
    // 必须每次现取：面板一开绑定表就换了一份新的（真监听器每次渲染重读 ref），
    // 抓住旧那份来判，判的就不是当前界面状态了
    const space = () => cap.shortcuts.find((b) => b.key === " ")!;

    expect(space().when!()).toBe(true);
    await act(async () => {
      space().action();
      vi.advanceTimersByTime(50);
    });
    expect(pageLabel().textContent).toBe("2 / 3");

    fireEvent.click(fontPanelButton());
    expect(space().when!(), "字体面板开着时空格该让给面板里的输入").toBe(false);
    fireEvent.click(fontPanelButton());
    expect(space().when!(), "关回面板又要能翻").toBe(true);

    screen.getByRole("button", { name: "上一页" }).focus();
    expect(document.activeElement?.tagName).toBe("BUTTON");
    expect(space().when!(), "焦点在按钮上时空格该归按钮").toBe(false);
  });

  it("横向滑动才算翻页，斜着滑不算", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    const canvas = pagingCanvas();

    const swipe = async (fromX: number, fromY: number, toX: number, toY: number) => {
      fireEvent.touchStart(canvas, { touches: [{ clientX: fromX, clientY: fromY }] });
      fireEvent.touchEnd(canvas, { changedTouches: [{ clientX: toX, clientY: toY }] });
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
    };

    await swipe(300, 200, 230, 210); // 横 70 / 纵 10 → 翻页
    expect(pageLabel().textContent).toBe("2 / 3");

    await swipe(300, 200, 240, 140); // 横 60 / 纵 60 → 斜着走，不算
    expect(pageLabel().textContent, "斜着滑不该翻页").toBe("2 / 3");

    await swipe(100, 200, 200, 200); // 往右横滑 100 → 上一页
    expect(pageLabel().textContent).toBe("1 / 3");

    await swipe(300, 200, 270, 200); // 只挪 30px，够不上一次滑动
    expect(pageLabel().textContent, "太短的滑动不该翻页").toBe("1 / 3");
  });
});

/** 从本章第一页翻到末页：末页那枚按钮才写着下一章的标题 */
async function toLastPage(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      handed().onNextPage();
      vi.advanceTimersByTime(50);
    });
  }
}

describe("章节装载", () => {
  it("目标章没正文时按「往前 10 章、共 21 章」取窗口，取到才切过去", async () => {
    const loaded = Array.from({ length: 15 }, () => true);
    const novel = novelOf(16, [...loaded, false]);
    mount({ novel, chapterId: "ch-15" });
    await settle();
    await toLastPage();
    expect(pageLabel().textContent).toBe("3 / 3");

    const before = vi.mocked(loadChapters).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "第16章" }));
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    // 目标 index=15 → start=max(0,15-10)=5，一次取 21 章
    expect(vi.mocked(loadChapters).mock.calls.slice(before).map((c) => c.slice(0, 3))).toEqual([
      ["n1", 5, 21],
    ]);
    expect(useNovelStore.getState().selectedChapterId).toBe("ch-16");
  });

  it("目标章已有正文就不查库", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    await toLastPage();
    fireEvent.click(screen.getByRole("button", { name: "第2章" }));
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(vi.mocked(loadChapters)).not.toHaveBeenCalled();
    expect(useNovelStore.getState().selectedChapterId).toBe("ch-2");
  });

  it("打开一本正文还没载进来的书（失效进度）：分页模式自己补回来，不许停在空白页", async () => {
    // 书架那边把进度里的章号交给 loadNovel 挑窗口；进度失效时那一窗可能整段落空
    // （DB 那一半在 `stale-progress-window.test.ts`）。这里判另一半：屏上这一章空了，
    // 分页模式要自己去取——修前只有"点上/下章"才补，打开就一直是空白页。
    const blank = novelOf(3, [false, false, false]);
    vi.mocked(loadChapters).mockResolvedValue(novelOf(3, [true, true, true]).chapters as never);
    mount({ novel: blank, chapterId: "ch-1" });
    expect(screen.queryByText(/渡口那条船/), "先确认屏上真是空的").toBeNull();
    expect(vi.mocked(loadChapters).mock.calls.map((c) => c.slice(0, 3))).toEqual([["n1", 0, 21]]);
    await settle();
    expect(screen.getAllByText(/渡口那条船/).length).toBeGreaterThan(0);
  });
  it("自愈那一发取回空的：不许就此永久放弃（下一趟还要再试一次）", async () => {
    // 空取回＝IDB 抖了一下、事务没起来。旧写法把"已试过"标记留在原地 ⇒ 这一章在本会话里永远空白，
    // 读者只能靠换一章再换回来碰运气（而换章那条路走的是 `goToChapter`，它也会写这枚标记）。
    const blank = novelOf(3, [false, false, false]);
    vi.mocked(loadChapters).mockResolvedValue([]);
    mount({ novel: blank, chapterId: "ch-1" });
    await settle();
    expect(vi.mocked(loadChapters).mock.calls.map((c) => c.slice(0, 3))).toEqual([["n1", 0, 21]]);

    // 任意一次 store 更新都会让这个 effect 再跑一遍：这里用"别的章补上了正文"当触发
    const before = vi.mocked(loadChapters).mock.calls.length;
    useNovelStore.getState().addChapters(novelOf(3, [false, false, true]).chapters.slice(2));
    await settle();
    expect(vi.mocked(loadChapters).mock.calls.length - before, "空取回要把「已试过」撤掉").toBe(1);
  });

  it("对照臂：真取回了行（哪怕这一章就是空的）就不再重复打库", async () => {
    // 判的是别把"空章节"变成打库风暴：取回的是行、正文仍是空 ⇒ 标记保留，同一次停留里不许多打
    const blank = novelOf(3, [false, false, false]);
    vi.mocked(loadChapters).mockResolvedValue(novelOf(3, [false, true, true]).chapters);
    mount({ novel: blank, chapterId: "ch-1" });
    await settle();
    const before = vi.mocked(loadChapters).mock.calls.length;
    useNovelStore.getState().addChapters(novelOf(3, [false, false, true]).chapters.slice(2));
    await settle();
    expect(vi.mocked(loadChapters).mock.calls.length).toBe(before);
  });
});

describe("阅读进度落盘", () => {
  it("头一发当场落，之后每 3 秒最多一次，攒下的那一次要补上", async () => {
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    const box = scrollBox();

    pinScrollTop(box, 500);
    fireEvent.scroll(box);
    expect(positions().n1.scrollTop, "第一次滚动要当场落盘").toBe(500);

    pinScrollTop(box, 2500);
    fireEvent.scroll(box);
    expect(positions().n1.scrollTop, "3 秒内的滚动不该每次都写盘").toBe(500);

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(positions().n1.scrollTop).toBe(2500);
    expect(positions().n1.chapterOffset, "章内偏移 = scrollTop − 章节盒顶部：第二章盒从 2000 起").toBe(500);
  });

  it("切到后台那一下当场落盘，不等剩下的 3 秒", async () => {
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    const box = scrollBox();

    pinScrollTop(box, 1200);
    fireEvent.scroll(box);
    pinScrollTop(box, 1800);
    fireEvent.scroll(box);
    expect(positions().n1.scrollTop).toBe(1200);

    setVisibility("hidden");
    expect(positions().n1.scrollTop, "切后台时必须把攒下的那一次写掉").toBe(1800);
  });

  it("回到前台：请求回到那一章那一格，不是回到顶", async () => {
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-2", chapterIndex: 1, scrollTop: 4000, chapterOffset: 200 });
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-2" });
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(700); // 让开机那趟恢复的静默窗走完，下面才只量"回前台"这一发
    });
    scrollRequests.length = 0;
    pinScrollTop(scrollBox(), 0);

    setVisibility("visible");
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(scrollRequests.length, "回前台要重发一次回位请求").toBeGreaterThan(0);
    // 第二章盒顶在 2000、章内偏移 200 → 该请求落到 2200（章顶在容器上方 200px）
    expect(scrollRequests[0].top).toBe(2200);
  });

  it("切书：上一本用「上次量自它」的那份收尾；攒着没落的那一发不许写到新书头上", async () => {
    const a = novelOf(3, [true, true, true]);
    const b = renameNovel(a, "n2");
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    seedPosition("n2", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 4000, chapterOffset: 3000 });
    mount({ novel: a, chapterId: "ch-1" });
    await settle();
    const box = scrollBox();

    pinScrollTop(box, 2500);
    fireEvent.scroll(box);
    expect(positions().n1.scrollTop).toBe(2500);
    pinScrollTop(box, 2800);
    fireEvent.scroll(box); // 3 秒内 → 攒着
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(positions().n1.scrollTop).toBe(2500);

    // 换书：这一刻容器已经是新书的 DOM，位置归零
    pinScrollTop(box, 0);
    useNovelStore.setState({ currentNovel: b, selectedChapterId: "ch-1" });
    await act(async () => {}); // 先把切书那次提交冲干净（含"取消攒下的保存"），再推时钟
    expect(positions().n1.scrollTop, "收尾要交回上一次量自旧书的那份，不许现场重新量").toBe(2500);

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(positions().n1.scrollTop).toBe(2500);
    expect(positions().n2.scrollTop, "攒着的那一发不能落到刚换上的新书头上").toBe(4000);
  });

  /**
   * 审计第 10 条：切书收尾要用"上次量自旧书"的那份测量，但那份测量可能早于用户随后的
   * **显式跳章**（节流窗内点过目录）。这时 store 里的章节已经换了、旧偏移不属于它：
   * 硬把偏移写回去会连章节一起拽回旧章（BC16/BC17 实测：点第 2 章回书架，架子退回第 1 章）。
   * 判据：不同源 ⇒ 跳过收尾，显式选择赢，章节与偏移都不许被旧测量改写。
   */
  it("切书收尾：旧测量与显式跳章不同源时跳过（显式选择赢）", async () => {
    const a = novelOf(3, [true, true, true]);
    const b = renameNovel(a, "n2");
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    seedPosition("n2", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    // 同文件上一条用例留下的"显式跳章"标记会跨用例生效（假钟同一时刻），先清掉
    useNovelStore.setState({ explicitSelection: null });
    mount({ novel: a, chapterId: "ch-1" });
    await settle();
    const box = scrollBox();

    // 滚到第二章深处：当场落盘，capture 的是 ch-2 / 500
    pinScrollTop(box, 2500);
    fireEvent.scroll(box);
    expect(positions().n1.chapterId).toBe("ch-2");

    // 3 秒节流窗内点目录回第一章（显式），紧接着切书
    useNovelStore.getState().setSelectedChapter("ch-1", 0, true);
    pinScrollTop(box, 0);
    useNovelStore.setState({ currentNovel: b, selectedChapterId: "ch-1" });
    await act(async () => {});

    const pos = positions().n1;
    expect(pos.chapterId, "旧测量把显式跳章拽回了第二章").toBe("ch-1");
    expect(pos.chapterIndex).toBe(0);
    expect(pos.chapterOffset, "显式跳章落点是章首，偏移必须是 0，不许留上一章的").toBe(0);
    expect(pos.scrollTop).toBe(0);
  });

  /** 对照臂：没有显式跳章、同源时收尾照旧写回测量值（章节与偏移同一份测量）。 */
  it("切书收尾：同源时照旧写回（章节与偏移同一份测量）", async () => {
    const a = novelOf(3, [true, true, true]);
    const b = renameNovel(a, "n2");
    useUIStore.getState().setReadingMode("scroll");
    seedPosition("n1", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    seedPosition("n2", { chapterId: "ch-1", chapterIndex: 0, scrollTop: 0, chapterOffset: 0 });
    // 同文件上一条用例留下的"显式跳章"标记会跨用例生效（假钟同一时刻），先清掉
    useNovelStore.setState({ explicitSelection: null });
    mount({ novel: a, chapterId: "ch-1" });
    await settle();
    const box = scrollBox();

    pinScrollTop(box, 2500);
    fireEvent.scroll(box);
    pinScrollTop(box, 0);
    useNovelStore.setState({ currentNovel: b, selectedChapterId: "ch-1" });
    await act(async () => {});

    const pos = positions().n1;
    expect(pos.chapterId).toBe("ch-2");
    expect(pos.chapterIndex).toBe(1);
    expect(pos.chapterOffset).toBe(500);
    expect(pos.scrollTop).toBe(2500);
  });
});

describe("朗读跟随", () => {
  it("翻页模式：跟到哪一段就翻到那一段所在的那一页", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    expect(pageLabel().textContent).toBe("1 / 3");

    // 两步走：setState 之后要先让 React 把 effect 跑完，再推时钟——跟随那一发是排在
    // requestAnimationFrame 上的，同一个 act 里先推时钟就永远推不到它
    await act(async () => {
      useTTSStore.setState({ playing: true, currentChapterIndex: 0, currentParagraph: 3 });
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(pageLabel().textContent, "第 4 段就在本页，不许乱跳").toBe("1 / 3");
    expect(
      document.querySelector("p.bg-primary\\/10")?.getAttribute("data-tts-paragraph"),
      "要跟的那一段得被标出来",
    ).toBe("3");

    await act(async () => {
      useTTSStore.setState({ currentParagraph: 15 });
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(pageLabel().textContent, "第 16 段落在本章第 3 页").toBe("3 / 3");
  });

  it("滚动模式：scrollIntoView 落在被读的那一段自己身上", async () => {
    useUIStore.getState().setReadingMode("scroll");
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-2" });
    await settle();
    scrolledIntoView.length = 0;

    useTTSStore.setState({ playing: true, currentChapterIndex: 1, currentParagraph: 2 });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    const el = scrolledIntoView.at(-1);
    expect(el?.getAttribute("data-tts-paragraph"), "要跟的是朗读的那一段").toBe("2");
    expect(el?.closest(".chapter-section")?.getAttribute("data-chapter-id"), "只能在本章里找那一段").toBe("ch-2");
  });
});

describe("播放栏", () => {
  it("翻页与滚动模式之间来回切，播放器不卸载", async () => {
    mount({ novel: novelOf(3, [true, true, true]), chapterId: "ch-1" });
    await settle();
    const first = screen.getByTestId("audio-player");
    expect(first.textContent).toBe("第 0 章");

    useUIStore.getState().setReadingMode("scroll");
    await settle();
    expect(screen.getByTestId("audio-player"), "切到滚动模式不该把播放器拆掉重建").toBe(first);

    useUIStore.getState().setReadingMode("double");
    await settle();
    expect(screen.getByTestId("audio-player")).toBe(first);
  });
});

/**
 * 模式互换的章内位置搬运（第八轮 P2）：以前翻页→滚动恢复到章顶、滚动→翻页落在切换前的
 * 旧页码上——两个方向都把"正在读哪一段"丢了。假几何下 20 段切 3 页（第 8 段＝idx 7 起第 2 页），
 * 每段 64px，所以第 2 页首段的章内偏移＝448：两个方向都以它为锚互验。
 */
describe("模式互换的章内位置搬运", () => {
  it("翻页→滚动：第 2 页切回滚动，恢复请求落在那一页首段的章内偏移（448），不是章顶", async () => {
    const novel = novelOf(3, [true, true, true]);
    mount({ novel, chapterId: "ch-1" }); // 默认 readingMode: single
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await act(async () => {}); // 冲一遍提交：翻页侧的捕获要在切换之前跑掉
    scrollRequests.length = 0;

    useUIStore.getState().setReadingMode("scroll");
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(700); // 恢复的静默窗走完，scrollTo 的纠正落笔
    });
    expect(scrollRequests.length, "切回滚动要发一次回位请求").toBeGreaterThan(0);
    expect(scrollRequests[0].top, "落点＝第 2 页首段（第 8 段）的章内偏移 7×64=448").toBe(448);
  });

  it("滚动→翻页：滚到章内 448px 再切分页，落在第 2 页，不是第 1 页", async () => {
    useUIStore.getState().setReadingMode("scroll");
    const novel = novelOf(3, [true, true, true]);
    mount({ novel, chapterId: "ch-1" });
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(1700); // 开机恢复的静默窗整个走完，别让它的纠正跟下面的定位打架
    });
    pinScrollTop(scrollBox(), 448);
    fireEvent.scroll(scrollBox());

    useUIStore.getState().setReadingMode("single");
    // 给足两次刷新边界：模式切换后容器量尺寸→重渲染→分页 100ms 防抖→rAF，链条比首挂载长一截
    await settle();
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(pageLabel().textContent, "章内 448px＝第 2 页（第 8 段起），不许落回第 1 页").toBe("2 / 3");
  });
});

