import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useRef } from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ChapterContent } from "../ChapterContent";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useTTSStore } from "@/stores/tts-store";
import { useRAGStore } from "@/stores/rag-store";
import { SUPPRESS_RELEASE_MS } from "@/hooks/useContinuousScroll";
import type { Novel } from "@/parsers/types";

/**
 * 跳章/翻章那四发「静默 500ms 后放行」的 setTimeout（AudioPlayer 上/下章 + 底栏上/下章）
 * 从前是裸的：组件卸载（退出阅读页／换书重挂）后它们照响，release 打进已卸载组件的
 * hook refs 里。收进 ref 数组随卸载清理（第八轮 P2）。
 *
 * 只桩 useContinuousScroll（用 suppressIO/release 的桩观察放行时刻，SUPPRESS_RELEASE_MS
 * 用真值）；AudioPlayer 桩掉（真实现要 Web Audio）。判两条：对照臂（不卸载照常放行，
 * 没有它「定时器整个坏了」也会绿）＋卸载臂（组件死后不许放行）。
 */

const cap = vi.hoisted(() => ({
  suppressCalls: [] as string[],
  releaseCalls: [] as string[],
}));

vi.mock("@/hooks/useContinuousScroll", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useContinuousScroll")>();
  return {
    ...actual,
    useContinuousScroll: () => {
      const containerRef = useRef<HTMLDivElement>(null);
      const topSentinelRef = useRef<HTMLDivElement>(null);
      const bottomSentinelRef = useRef<HTMLDivElement>(null);
      return {
        containerRef,
        topSentinelRef,
        bottomSentinelRef,
        loadedChapters: [],
        scrollToChapter: () => {},
        isLoadingMore: false,
        suppressIO: (chapterId: string) => {
          cap.suppressCalls.push(chapterId);
          return () => {
            cap.releaseCalls.push(chapterId);
          };
        },
      };
    },
  };
});

vi.mock("@/components/tts/AudioPlayer", () => ({
  AudioPlayer: () => <div data-testid="audio-player" />,
}));

vi.mock("@/db/repositories", () => ({
  loadChapters: vi.fn().mockResolvedValue([]),
}));

function novelOf(chapterCount: number): Novel {
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    id: `ch-${i + 1}`,
    title: `第${i + 1}章`,
    index: i,
    content: `第${i + 1}章的正文。`,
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

function mount(chapterId: string) {
  useNovelStore.setState({ currentNovel: novelOf(3), selectedChapterId: chapterId });
  return render(
    <ChapterContent
      summaryOpen={false}
      hasSummary={false}
      immersive={false}
      onToggleImmersive={() => {}}
    />,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  useUIStore.setState({
    fontSize: 16, fontWeight: 400, lineHeight: 1.8, paragraphSpacing: 12,
    fontFamily: "serif", readingMode: "scroll", autoSwitchPageMode: false,
    autoReadEnabled: false, autoReadInterval: 5, autoReadSpeed: 2, offlineMode: false,
  });
  useRAGStore.setState({ indexLoadingKeys: new Set() });
  useTTSStore.setState({ playing: false, paused: false, generating: false, currentChapterIndex: -1, currentParagraph: -1 });
  cap.suppressCalls = [];
  cap.releaseCalls = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("跳章 release 定时器随卸载清理（第八轮 P2）", () => {
  it("对照臂：不卸载，静默窗走完照常放行", async () => {
    mount("ch-1");
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "第2章" }));
    expect(cap.suppressCalls, "点了下一章要先抑制检测").toEqual(["ch-2"]);
    expect(cap.releaseCalls, "静默窗内不许提前放行").toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(SUPPRESS_RELEASE_MS + 100);
    });
    expect(cap.releaseCalls, "静默窗结束要放行（没有这一臂，卸载那条会连着「定时器整个坏了」一起绿）").toEqual(["ch-2"]);
  });

  it("卸载清掉还没响的 release：组件死后不许放行", async () => {
    const { unmount } = mount("ch-1");
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "第2章" }));
    expect(cap.releaseCalls).toEqual([]);
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(SUPPRESS_RELEASE_MS + 100);
    });
    expect(cap.releaseCalls, "卸载要清掉 release 定时器，不许打进已卸载组件的 hook refs").toEqual([]);
  });
});
