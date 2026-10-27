/**
 * 第七轮制作人拍板：AI 分析面板收成**单实例**＋响应式布局。
 *
 * 旧形状常驻挂两份 SummaryPanel（桌面侧栏一份＋移动整屏一份，后者 display:none 藏着
 * 保任务），两份各有各的 state：手机竖屏问的问答，横屏（≥768px 切到桌面那份）后从
 * 界面上消失——数据在 store、视图在另一个实例里。
 *
 * 判据（三格，全部是"状态跨视口连续"这一个不变量的面）：
 * ①同一时刻 DOM 里**恰好一份**面板实例；
 * ②窄屏发的提问（桩里写入实例 state）→ 模拟断点翻宽 → 同一实例还在、状态还在，
 *   且它现在挂在桌面侧栏容器里；
 * ③对照臂：任务在跑时跨断点，实例不重挂（taskId 不变＝没卸载过）。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import type { Novel } from "@/parsers/types";

const cap = vi.hoisted(() => ({
  nav: [] as unknown[],
  content: [] as unknown[],
  panel: [] as { value?: string; onValueChange?: (v: string) => void; memo: string }[],
  novel: { current: null as unknown },
  tasks: { current: [] as unknown[] },
}));

vi.mock("@/stores/summary-store", () => ({
  useSummaryStore: (sel: (s: { summaries: unknown[] }) => unknown) => sel({ summaries: [] }),
}));
vi.mock("@/stores/novel-store", () => ({
  useNovelStore: (sel: (s: { currentNovel?: unknown; selectedChapterId?: unknown }) => unknown) =>
    sel({ currentNovel: cap.novel.current, selectedChapterId: "ch-1" }),
}));
const capNovel = cap.novel as { current: unknown };
vi.mock("@/stores/ai-task-store", () => ({
  useAiTaskStore: (sel: (s: { tasks: unknown[] }) => unknown) => sel({ tasks: cap.tasks.current }),
}));
const capTasks = cap.tasks as { current: unknown[] };

vi.mock("@/components/reader/ChapterNav", () => ({
  ChapterNav: (p: unknown) => { cap.nav.push(p); return <div data-testid="chapter-nav" />; },
}));
vi.mock("@/components/reader/ChapterContent", () => ({
  ChapterContent: (p: unknown) => {
    cap.content.push(p);
    return <div data-testid="chapter-content" />;
  },
}));

// 真组件是 lazy 的：桩保留同样的具名导出。memo 字段＝实例身份（同字符串＝没重挂）
vi.mock("@/components/summary/SummaryPanel", () => {
  // 实例身份用模块级 ref：真「重挂」= useRef 所属组件实例重建，这里用 DOM 节点身份
  // 代替——同一节点被 React 复用（reconcile）则引用不变；卸载重挂必然换新节点。
  // （mock 收到几次 props 不是重挂证据：React 每次渲染都会重调函数组件。）
  let domRef: { el: HTMLElement | null } = { el: null };
  return {
    SummaryPanel: (p: { value?: string; onValueChange?: (v: string) => void }) => {
      cap.panel.push({ value: p.value, onValueChange: p.onValueChange });
      return (
        <div data-testid="summary-panel" data-value={(p.value as string | undefined) ?? "(不受控)"} ref={(el) => {
          if (el && domRef.el !== el) { domRef.el = el; cap.panel.push({ value: p.value, onValueChange: p.onValueChange, memo: `mounted-${cap.panel.length}` }); }
        }}>
          <button data-testid="ask" onClick={() => p.onValueChange?.("qa-asked")} />
        </div>
      );
    },
  };
});

vi.mock("lucide-react", () => {
  const icon = (name: string) => () => <svg data-icon={name} />;
  return Object.fromEntries(
    ["PanelRightOpen", "PanelRightClose", "Loader2", "List", "FileText", "BookOpen", "MessageSquare", "StickyNote", "Search", "X"].map((n) => [n, icon(n)]),
  );
});

const NOVEL = {
  id: "novel-1", title: "测试书", author: null, fileName: "t.txt", fileFormat: "txt",
  totalChars: 100, chapterCount: 1, createdAt: 1, updatedAt: 1, chapters: [],
} as unknown as Novel;

/** jsdom 没有 matchMedia：一只可拨的桩，宽度旋钮握在测试手里 */
let narrow = true;
const mediaListeners = new Set<(e: { matches: boolean }) => void>();
function setNarrow(v: boolean) {
  narrow = v;
  for (const fn of [...mediaListeners]) fn({ matches: !narrow });
}
beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => ({
      matches: q.includes("min-width") ? !narrow : narrow,
      media: q,
      addEventListener: (_: string, fn: (e: { matches: boolean }) => void) => mediaListeners.add(fn),
      removeEventListener: (_: string, fn: (e: { matches: boolean }) => void) => mediaListeners.delete(fn),
      addListener: (fn: (e: { matches: boolean }) => void) => mediaListeners.add(fn),
      removeListener: (fn: (e: { matches: boolean }) => void) => mediaListeners.delete(fn),
    }),
  });
});

const { ReadingPanel } = await import("../ReadingPanel");

const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const instances = () => screen.queryAllByTestId("summary-panel");
const desktopSlot = () => document.querySelector("[data-sidebar='summary-panel'] [data-summary-slot]");
const mobileSlot = () => document.querySelector("[data-mobile-ai-panel] [data-summary-slot]");

beforeEach(() => {
  cap.nav.length = 0;
  cap.content.length = 0;
  cap.panel.length = 0;
  capNovel.current = NOVEL;
  capTasks.current = [];
  narrow = true;
});

afterEach(() => { setNarrow(true); });

describe("AI 面板单实例＋响应式（制作人拍板）", () => {
  /** 经底栏「问答」那枚真出口把面板打开（移动面板的既有入口） */
  async function openPanel() {
    render(<ReadingPanel />);
    await flush();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "问答" })); });
    await flush();
  }

  it("同一时刻 DOM 里恰好一份面板实例（旧形状两份常驻）", async () => {
    await openPanel();
    console.log("DBG instances-after-open:", instances().length, "panel-calls:", cap.panel.length, "mobile-open:", !!document.querySelector("[data-mobile-ai-panel]"), "slot:", !!mobileSlot());
    setNarrow(false); // 宽屏也要看过一眼
    await flush();
    expect(instances().length, "两份常驻＝状态分家，收成一份").toBe(1);
  });

  it("窄屏交互 → 断点翻宽：同一实例存活、状态还在、人已挂到桌面侧栏", async () => {
    await openPanel();
    const before = cap.panel.at(-1)!;
    // 窄屏里发一次"提问"（onValueChange 挂到 ReadingPanel 的单一状态上）
    await act(async () => { fireEvent.click(screen.getByTestId("ask")); });
    expect(before.onValueChange).toBeTruthy();

    // 横屏：断点翻宽
    setNarrow(false);
    await flush();

    expect(instances().length).toBe(1);
    expect(cap.panel.filter((p) => p.memo).at(-1)!.memo, "实例不许重挂（重挂＝状态丢失的根）").toBe(before.memo);
    expect(cap.panel.at(-1)!.value, "窄屏里发的交互必须活着跨过断点").toBe("qa-asked");
    // CSS 形态方案：面板 absolute 盖进桌面侧栏区域（不在其 DOM 子树内），
    // 用几何关系判定「呈现在桌面形态」——宿主不带移动整屏的 fixed 定位
    const host = instances()[0].closest("[data-summary-host]") as HTMLElement;
    expect(host.className, "翻宽后必须是桌面形态（absolute 侧栏宽），不是 fixed 整屏").toContain("absolute");
    expect(host.className).not.toContain("fixed top-0 left-0 right-0 h-dvh");
  });

  it("对照臂：翻窄回去，实例回到移动整屏容器且依旧没有重挂", async () => {
    await openPanel();
    const before = cap.panel.at(-1)!;
    setNarrow(false);
    await flush();
    setNarrow(true);
    await flush();
    expect(cap.panel.filter((p) => p.memo).at(-1)!.memo).toBe(before.memo);
    const host = instances()[0].closest("[data-summary-host]") as HTMLElement;
    expect(host.className, "翻窄后必须是移动形态（fixed 整屏）").toContain("fixed top-0 left-0 right-0 h-dvh");
  });
});
