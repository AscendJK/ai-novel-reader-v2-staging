/**
 * 第七轮 P1#3：marker 缓存的失效判断只比数量。
 *
 * 懒加载补内容时数量会变（照旧刷新，没事）；但目录远跳的兜底加载会把窗口
 * **整体换成另一个等长窗口**（兜底加载恰 15 章，15→15）——数量相同、节点全换：
 * React 换 key 卸旧挂新，缓存的旧 marker 全部脱离文档，getBoundingClientRect
 * 全零，pickChapterInZone 的 `r.bottom > zoneTop` 恒假，检测从此拿不到任何真实
 * 章节（目录高亮/章题/上下章目标全部冻结），直到某次补载改变窗口长度才自愈。
 *
 * 判据：等长换窗后的下一次检测必须报出新窗口的章节。几何桩与 settle 档同款，
 * 但**脱离文档的节点必须量出全零 rect**（isConnected 检查）——那正是冻死检测的机制。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { useContinuousScroll } from "../useContinuousScroll";
import { loadChapters } from "@/db/repositories";

const loadChaptersMock = vi.hoisted(() => vi.fn(async () => [] as ReturnType<typeof mk>[]));
const addChaptersMock = vi.hoisted(() => vi.fn());
vi.mock("@/db/repositories", () => ({ loadChapters: loadChaptersMock }));
vi.mock("@/stores/novel-store", () => ({
  useNovelStore: Object.assign(
    (selector: (s: { addChapters: () => void }) => unknown) => selector({ addChapters: addChaptersMock }),
    { getState: () => ({ selectedChapterId: null, addChapters: addChaptersMock }), setState: () => {} },
  ),
}));
// hook 只把 novel-store 当 zustand hook 用（选 addChapters）；摊成可调用的假店即可
vi.mock("@/stores/novel-store", () => ({
  useNovelStore: Object.assign(
    (selector: (s: { addChapters: () => void }) => unknown) => selector({ addChapters: () => {} }),
    { getState: () => ({ selectedChapterId: null, addChapters: () => {} }), setState: () => {} },
  ),
}));

const CHAPTER_H = 1000;
const WINDOW_A = ["a-0", "a-1", "a-2"];
const WINDOW_B = ["b-0", "b-1", "b-2"];
const mk = (id: string, i: number) => ({ id, novelId: "novel-1", title: `章${i}`, index: i, content: `正文${i}`, startOffset: 0, endOffset: 10 });

let scrollTopValue = 0;
let frames: FrameRequestCallback[] = [];
let restoreGeometry: (() => void) | null = null;
const onChapterChange = vi.fn();

function installGeometry() {
  const origRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.getAttribute?.("data-testid") === "container") {
      return { top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    }
    const id = this.getAttribute?.("data-chapter-id");
    if (!id || !this.isConnected) return origRect.call(this);
    const idx = Number(id.split("-")[1]) || 0;
    const top = idx * CHAPTER_H - scrollTopValue;
    return { top, bottom: top + CHAPTER_H, left: 0, right: 800, width: 800, height: CHAPTER_H, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
  const origInto = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () {};
  const origScrollTo = (Element.prototype as unknown as { scrollTo?: unknown }).scrollTo;
  (Element.prototype as unknown as { scrollTo: () => void }).scrollTo = function () {};
  restoreGeometry = () => {
    Element.prototype.getBoundingClientRect = origRect;
    Element.prototype.scrollIntoView = origInto;
    (Element.prototype as unknown as { scrollTo: unknown }).scrollTo = origScrollTo;
  };
}

let control: { scrollToChapter: (id: string) => void } | null = null;

function Host({ ids, omit }: { ids: string[]; omit?: string }) {
  const chapters = ids.map(mk);
  const { containerRef, topSentinelRef, bottomSentinelRef, scrollToChapter } = useContinuousScroll({ novelId: "novel-1", chapters, onChapterChange, enabled: true });
  // effect 上报（render 期赋值会吃 react-hooks 纯度规则）
  useEffect(() => { control = { scrollToChapter }; });
  return (
    <div ref={containerRef} data-testid="container">
      <div ref={topSentinelRef} />
      <div ref={bottomSentinelRef} />
      {chapters.filter((c) => c.id !== omit).map((c) => (
        <section key={c.id} className="chapter-section" data-chapter-id={c.id} />
      ))}
    </div>
  );
}

async function stepFrames(n: number) {
  for (let i = 0; i < n; i++) {
    const batch = frames; frames = [];
    await act(async () => { batch.forEach((cb) => cb(16)); });
  }
}

/** scroll → rAF 节流（每 3 帧一次检测）：三连发滚动再走三帧 */
async function scrollAndDetect() {
  const container = document.querySelector("[data-testid=container]")!;
  for (let i = 0; i < 3; i++) {
    await act(async () => { container.dispatchEvent(new Event("scroll")); });
  }
  await stepFrames(3);
}

beforeEach(() => {
  frames = [];
  control = null;
  scrollTopValue = 0;
  onChapterChange.mockClear();
  loadChaptersMock.mockClear();
  loadChaptersMock.mockResolvedValue([]);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  restoreGeometry?.(); restoreGeometry = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  cleanup();
});

describe("等长换窗的 marker 缓存失效（P1#3）", () => {
  it("数量相同、节点全换：换窗后的检测必须报出新章节（旧形状冻在旧窗口上）", async () => {
    installGeometry();
    const { rerender } = render(<Host ids={WINDOW_A} />);
    await act(async () => { vi.advanceTimersByTime(700); }); // 越过恢复抑制窗（100ms+500ms）
    await stepFrames(8);   // 队列里可能排着恢复链自己的帧

    // 前提：检测管线在初始窗口是活的。恢复链把检测基线种成 a-0（不会上报事件），
    // 所以滚到第二张再检测，上报的应当是 a-1
    scrollTopValue = CHAPTER_H;
    onChapterChange.mockClear();
  loadChaptersMock.mockClear();
  loadChaptersMock.mockResolvedValue([]);
    await scrollAndDetect();
    expect(onChapterChange, "换窗前检测管线必须是活的").toHaveBeenLastCalledWith("a-1");

    // 目录远跳：React 换 key 整窗换节点，章数不变（3→3）
    rerender(<Host ids={WINDOW_B} />);
    scrollTopValue = CHAPTER_H;
    onChapterChange.mockClear();
  loadChaptersMock.mockClear();
  loadChaptersMock.mockResolvedValue([]);
    await scrollAndDetect();
    await stepFrames(8);

    expect(onChapterChange, "等长换窗后检测必须刷新缓存、报出新窗口的章节").toHaveBeenLastCalledWith("b-1");
  }, 20000);
});

// 第八轮 P2：跳章轮询有上限——目标章 DOM 永不出现（部分同步/body 行缺失）时，
// 60ms 常驻轮询整个会话＋控制台刷屏。到顶（500 帧 ≈30s）放弃并说清楚，重跳可重试。
it("第八轮 P2：跳章轮询 30s 上限，放弃后不再常驻定时器", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const origSIV = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () {}; // jsdom 没有；applyScroll 要用
  try {
    vi.mocked(loadChapters).mockResolvedValue([mk("never-x", 9)]);
    render(<Host ids={[...WINDOW_A, "never-x"]} omit="never-x" />);
    await stepFrames(2);

    act(() => { control?.scrollToChapter("never-x"); });
    await stepFrames(2); // 首帧轮询挂在 rAF 上（loadChapters 的 then 先于首帧落地）

    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); }); // 越过 30s 上限
    expect(warn.mock.calls.flat().join(" ")).toContain("放弃");
    const countAtCap = warn.mock.calls.filter((c) => String(c[0]).includes("跳章")).length;

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); }); // 再等 60s
    const countAfter = warn.mock.calls.filter((c) => String(c[0]).includes("跳章")).length;
    expect(countAfter, "上限后不许再轮询（60ms 常驻定时器＝整会话空转＋刷屏）").toBe(countAtCap);
  } finally {
    Element.prototype.scrollIntoView = origSIV;
    warn.mockRestore();
  }
});
