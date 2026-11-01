/**
 * 范围总结空上下文照发（第八轮 P2）：范围里一章正文都没有（懒加载没跟上／失效进度／
 * 范围越界）时，旧形状照样组一条「实际提供原文 0 章」的空 prompt 打出去——AI 只能
 * 照着标题编，还白烧一发额度。修法：送出去的章数为 0 就地失败，把原因写进台账
 * （errorByNovel），一发 AI 都不打。
 *
 * 台架与 budget-scope 同形：registry 桩住 chat（观测面=它被没被调），loadChapters
 * 桩回空正文。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSummarizer } from "../useSummarizer";
import { useNovelStore } from "@/stores/novel-store";
import { useAPIStore } from "@/stores/api-store";
import { useAiTaskStore } from "@/stores/ai-task-store";
import { cancelAllAiTasks } from "@/lib/ai-task-queue";

const cap = vi.hoisted(() => ({
  chat: vi.fn(),
  loadChapters: vi.fn(),
}));

vi.mock("@/rag/index", () => ({
  buildIndex: vi.fn(async () => undefined),
  retrieveRelevantWithDetails: vi.fn(async () => ({ text: "", results: [], engine: "tfidf" })),
  getBGEMeta: () => null,
}));
vi.mock("@/sync/sync-client", () => ({ syncClient: { pushNow: vi.fn(async () => undefined) } }));
vi.mock("@/api/registry", () => ({ getProvider: () => ({ format: "openai", chat: cap.chat }) }));

const CHAPTERS = Array.from({ length: 10 }, (_, i) => ({
  id: `c${i}`, novelId: "n1", index: i, title: `第${i + 1}章`,
  content: `第${i + 1}章正文。`, startOffset: 0, endOffset: 0,
}));

vi.mock("@/db/repositories", () => ({
  loadNovel: vi.fn(async () => null),
  loadChapters: cap.loadChapters,
  saveSummary: vi.fn(async () => undefined),
  saveMap: vi.fn(async () => true),
  saveGraph: vi.fn(async () => true),
  deleteMap: vi.fn(async () => true),
}));

beforeEach(() => {
  cancelAllAiTasks();
  useAiTaskStore.setState({ tasks: [], errorByNovel: {} });
  useNovelStore.setState({
    currentNovel: {
      id: "n1", title: "测试书", author: "", fileName: "t.txt", fileFormat: "txt",
      totalChars: 20000, chapterCount: 10, createdAt: 1, updatedAt: 1, chapters: CHAPTERS,
    } as never,
  });
  useAPIStore.setState({
    providers: [{ id: "p1", format: "openai", name: "测试", apiKey: "sk-test", baseUrl: "https://example.test/v1", model: "m1" }],
    activeProviderId: "p1",
  });
  cap.chat.mockReset();
  cap.chat.mockResolvedValue({ content: "一段回答。", tokensUsed: { output: 5 } });
  cap.loadChapters.mockReset();
});

describe("范围总结空上下文（第八轮 P2）", () => {
  it("范围内一章正文都没有：不发 AI，把原因写进台账", async () => {
    cap.loadChapters.mockResolvedValue(CHAPTERS.map((c) => ({ ...c, content: "" })));

    const { result } = renderHook(() => useSummarizer());
    let out: Awaited<ReturnType<typeof result.current.generateRangeSummary>> = null;
    await act(async () => {
      out = await result.current.generateRangeSummary(2, 5);
    });

    expect(cap.chat, "空上下文不许照发").not.toHaveBeenCalled();
    expect(out).toBeNull();
    expect(
      useAiTaskStore.getState().errorByNovel["n1"],
      "失败原因要说清「范围内没有正文」，不是一句未知错误",
    ).toContain("没有可用章节正文");
  });

  it("对照臂：范围内有正文照常发（没有这一臂，上一条会连着「范围总结整个坏了」一起绿）", async () => {
    cap.loadChapters.mockResolvedValue(CHAPTERS.slice(1, 5));

    const { result } = renderHook(() => useSummarizer());
    let out: Awaited<ReturnType<typeof result.current.generateRangeSummary>> = null;
    await act(async () => {
      out = await result.current.generateRangeSummary(2, 5);
    });

    expect(cap.chat, "有正文要照常发一发").toHaveBeenCalledTimes(1);
    expect(out, "有正文的范围总结应当成功").not.toBeNull();
  });
});
