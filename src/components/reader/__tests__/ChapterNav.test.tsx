import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ChapterNav } from "../ChapterNav";
import { useNovelStore } from "@/stores/novel-store";
import { loadChapters } from "@/db/repositories";
import { SUPPRESS_RELEASE_MS } from "@/hooks/useContinuousScroll";

// Mock loadChapters
vi.mock("@/db/repositories", () => ({
  loadChapters: vi.fn().mockResolvedValue([]),
}));

// Mock ScrollArea to just render children
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div data-testid="scroll-area" {...props}>{children}</div>,
}));

const mockNovel = {
  id: "novel-1",
  title: "测试小说",
  author: "作者",
  fileName: "test.txt",
  fileFormat: "txt" as const,
  totalChars: 10000,
  chapterCount: 3,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  chapters: [
    { id: "ch-1", title: "第一章", index: 0, content: "内容1", novelId: "novel-1", startOffset: 0, endOffset: 3 },
    { id: "ch-2", title: "第二章", index: 1, content: "", novelId: "novel-1", startOffset: 3, endOffset: 3 },
    { id: "ch-3", title: "第三章", index: 2, content: "", novelId: "novel-1", startOffset: 3, endOffset: 3 },
  ],
};

describe("ChapterNav", () => {
  // 本文件有几条用例会把 store 里的 action 换成桩；每条用例开始前换回真的，
  // 否则后面的用例会对着上一只桩断言（假绿同族）。
  const realAddChapters = useNovelStore.getState().addChapters;
  const realSetSelectedChapter = useNovelStore.getState().setSelectedChapter;

  beforeEach(() => {
    // jsdom 没有 scrollIntoView；组件的“选中后滚到当前章”会定时调它
    Element.prototype.scrollIntoView = vi.fn() as never;
    vi.mocked(loadChapters).mockResolvedValue([] as never);
    useNovelStore.setState({
      currentNovel: null,
      selectedChapterId: null,
      readingPositions: {},
      addChapters: realAddChapters,
      setSelectedChapter: realSetSelectedChapter,
    });
  });

  afterEach(() => {
    document.querySelector(".chapter-section")?.remove();
    vi.clearAllMocks();
  });

  it("没有小说时不渲染", () => {
    const { container } = render(<ChapterNav />);
    expect(container.innerHTML).toBe("");
  });

  it("有小说时显示章节列表", () => {
    useNovelStore.setState({ currentNovel: mockNovel, selectedChapterId: "ch-1" });
    render(<ChapterNav />);
    expect(screen.getByText("《测试小说》")).toBeDefined();
    expect(screen.getByText("共 3 章")).toBeDefined();
    expect(screen.getByText("第一章")).toBeDefined();
    expect(screen.getByText("第二章")).toBeDefined();
    expect(screen.getByText("第三章")).toBeDefined();
  });

  it("选中的章节高亮显示", () => {
    useNovelStore.setState({ currentNovel: mockNovel, selectedChapterId: "ch-2" });
    render(<ChapterNav />);
    const ch2Button = screen.getByText("第二章").closest("button")!;
    expect(ch2Button.className).toContain("bg-primary/10");
    expect(ch2Button.className).toContain("text-primary");
  });

  it("点击已加载的章节调用 setSelectedChapter", async () => {
    const setSelectedChapter = vi.fn();
    useNovelStore.setState({
      currentNovel: mockNovel,
      selectedChapterId: "ch-1",
      setSelectedChapter,
    });
    render(<ChapterNav />);
    fireEvent.click(screen.getByText("第一章"));
    expect(setSelectedChapter).toHaveBeenCalledWith("ch-1", undefined, true);
  });

  it("点击收起按钮切换为折叠状态", () => {
    useNovelStore.setState({ currentNovel: mockNovel, selectedChapterId: "ch-1" });
    render(<ChapterNav />);
    const collapseButton = screen.getByTitle("收起目录");
    fireEvent.click(collapseButton);
    // After collapse, chapter list should not be visible
    expect(screen.queryByText("第一章")).toBeNull();
    // Expand button should appear
    expect(screen.getByTitle("展开目录")).toBeDefined();
  });

  it("折叠后点击展开按钮恢复目录", () => {
    useNovelStore.setState({ currentNovel: mockNovel, selectedChapterId: "ch-1" });
    render(<ChapterNav />);
    // Collapse first
    fireEvent.click(screen.getByTitle("收起目录"));
    expect(screen.queryByText("第一章")).toBeNull();
    // Expand
    fireEvent.click(screen.getByTitle("展开目录"));
    expect(screen.getByText("第一章")).toBeDefined();
  });

  it("点未加载章节：按 index-10 起读 21 章，先抑制 IO 再滚，500ms 后释放", async () => {
    const addChapters = vi.fn();
    const setSelectedChapter = vi.fn();
    const release = vi.fn();
    const suppressIO = vi.fn(() => release);
    const scrollToChapter = vi.fn();
    const onPicked = vi.fn();
    const loaded = [{ ...mockNovel.chapters[1], content: "加载回来的正文" }];
    vi.mocked(loadChapters).mockResolvedValue(loaded as never);
    useNovelStore.setState({
      currentNovel: mockNovel, selectedChapterId: "ch-1", addChapters, setSelectedChapter,
    });

    render(
      <ChapterNav
        scrollControlRef={{ current: { scrollToChapter, suppressIO } }}
        onPicked={onPicked}
      />
    );
    fireEvent.click(screen.getByText("第二章"));

    await waitFor(() => expect(addChapters).toHaveBeenCalledWith(loaded));
    expect(loadChapters).toHaveBeenCalledWith("novel-1", 0, 21);
    expect(setSelectedChapter).toHaveBeenCalledWith("ch-2", undefined, true);
    expect(onPicked).toHaveBeenCalled();
    expect(suppressIO, "先抑制 IO，再滚；顺序反了会被 IO 把自己的选中顶掉").toHaveBeenCalledWith("ch-2");
    expect(scrollToChapter).toHaveBeenCalledWith("ch-2");
    await waitFor(() => expect(release).toHaveBeenCalled(), { timeout: SUPPRESS_RELEASE_MS + 1000 });
  });

  it("起读位置夹在 0：第 16 章从第 6 章（index 5）起读 21 章", async () => {
    const chapters = Array.from({ length: 20 }, (_, i) => ({
      id: `c-${i}`, novelId: "novel-20", index: i, title: `第${i + 1}章`,
      content: i === 0 ? "已加载" : "", startOffset: 0, endOffset: 3,
    }));
    vi.mocked(loadChapters).mockResolvedValue([] as never);
    useNovelStore.setState({
      currentNovel: { ...mockNovel, id: "novel-20", chapterCount: 20, chapters } as never,
      selectedChapterId: "c-0",
      addChapters: vi.fn(),
      setSelectedChapter: vi.fn(),
    });

    render(<ChapterNav />);
    fireEvent.click(screen.getByText("第16章"));

    await waitFor(() => expect(loadChapters).toHaveBeenCalledWith("novel-20", 5, 21));
  });

  it("没有 scrollControlRef 时：双 rAF 后滚到章节元素（兜底路不许哑掉）", async () => {
    const addChapters = vi.fn();
    vi.mocked(loadChapters).mockResolvedValue([] as never);
    useNovelStore.setState({
      currentNovel: mockNovel, selectedChapterId: null,
      addChapters, setSelectedChapter: vi.fn(),
    });
    const target = document.createElement("div");
    target.className = "chapter-section";
    target.dataset.chapterId = "ch-2";
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;
    document.body.appendChild(target);

    render(<ChapterNav />);
    fireEvent.click(screen.getByText("第二章"));

    await waitFor(() => expect(addChapters).toHaveBeenCalled());
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "instant", block: "start" }));
  });

  it("懒加载失败：loading 要复位（按钮能再点），失败不许当成功", async () => {
    const addChapters = vi.fn();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(loadChapters).mockRejectedValue(new Error("db down"));
    useNovelStore.setState({
      currentNovel: mockNovel, selectedChapterId: null,
      addChapters, setSelectedChapter: vi.fn(),
    });

    render(<ChapterNav />);
    fireEvent.click(screen.getByText("第二章"));

    await waitFor(() => expect(errSpy).toHaveBeenCalled());
    expect(addChapters).not.toHaveBeenCalled();
    expect(screen.getByText("第二章").closest("button")!.disabled, "loading 不复位＝这一章永远点不动").toBe(false);
  });

  it("点已加载章节：走 scrollControlRef，释放定时同样生效", async () => {
    const release = vi.fn();
    const suppressIO = vi.fn(() => release);
    const scrollToChapter = vi.fn();
    const onPicked = vi.fn();
    useNovelStore.setState({
      currentNovel: mockNovel, selectedChapterId: "ch-1",
      setSelectedChapter: vi.fn(), addChapters: vi.fn(),
    });

    render(
      <ChapterNav
        scrollControlRef={{ current: { scrollToChapter, suppressIO } }}
        onPicked={onPicked}
      />
    );
    fireEvent.click(screen.getByText("第一章"));

    expect(suppressIO).toHaveBeenCalledWith("ch-1");
    expect(scrollToChapter).toHaveBeenCalledWith("ch-1");
    expect(onPicked).toHaveBeenCalled();
    expect(loadChapters, "已加载的章节不该再读库").not.toHaveBeenCalled();
    await waitFor(() => expect(release).toHaveBeenCalled(), { timeout: SUPPRESS_RELEASE_MS + 1000 });
  });
});
