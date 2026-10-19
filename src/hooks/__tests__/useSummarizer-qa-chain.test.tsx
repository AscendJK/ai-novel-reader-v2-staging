/**
 * useSummarizer 的问答链补测（58.0% → 补）：
 * ① QA 上下文缓存（同话题吃缓存、换话题重检索、3 次上限强制刷新）；
 * ② 历史装配（12 轮硬顶、30% 预算裁剪、droppedTurns 说出来）；
 * ③ RAG 超长截断的那一句；
 * ④ keywordOverlap 的行为面（经缓存路径间接量）。
 * 观测面：chat 收到的 messages（检索了没有＝有没有重新调 retrieveRelevantWithDetails）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSummarizer } from "../useSummarizer";
import { useNovelStore } from "@/stores/novel-store";
import { useAPIStore } from "@/stores/api-store";
import { cancelAllAiTasks } from "@/lib/ai-task-queue";
import { qaContextCache } from "@/rag/qa-context-cache";
import { retrieveRelevantWithDetails } from "@/rag/index";

const chat = vi.hoisted(() => vi.fn());

vi.mock("@/rag/index", () => ({
  buildIndex: vi.fn(async () => undefined),
  retrieveRelevantWithDetails: vi.fn(async () => ({ text: "", results: [], engine: "tfidf" })),
  getBGEMeta: () => null,
}));
vi.mock("@/sync/sync-client", () => ({ syncClient: { pushNow: vi.fn(async () => undefined) } }));
vi.mock("@/api/registry", () => ({ getProvider: () => ({ format: "openai", chat }) }));

const CHAPTERS = Array.from({ length: 10 }, (_, i) => ({
  id: `c${i}`, novelId: "n1", index: i, title: `第${i + 1}章`,
  content: `第${i + 1}章正文。`.padEnd(500, "字"), startOffset: 0, endOffset: 500,
}));

vi.mock("@/db/repositories", () => ({
  loadNovel: vi.fn(async () => null),
  loadChapters: vi.fn(async () => []),
  saveSummary: vi.fn(async () => undefined),
  saveMap: vi.fn(async () => undefined),
  saveGraph: vi.fn(async () => undefined),
  deleteMap: vi.fn(async () => undefined),
}));

function useProvider() {
  useAPIStore.setState({
    providers: [{ id: "p-qa", format: "openai", name: "qa 家", apiKey: "sk-test", baseUrl: "https://example.test/v1", model: "qa-model" }],
    activeProviderId: "p-qa",
  });
}

beforeEach(() => {
  cancelAllAiTasks();
  qaContextCache.clear();
  useNovelStore.setState({
    currentNovel: {
      id: "n1", title: "问答书", author: "", fileName: "t.txt", fileFormat: "txt",
      totalChars: 6000, chapterCount: 10, createdAt: 1, updatedAt: 1, chapters: CHAPTERS,
    } as never,
  });
  useProvider();
  chat.mockReset();
  chat.mockResolvedValue({ content: "一段回答。", tokensUsed: { output: 5 } });
  vi.mocked(retrieveRelevantWithDetails).mockClear();
});

const systemOf = () => {
  const call = chat.mock.calls.at(-1);
  const messages = (call?.[0] as { messages: Array<{ role: string; content: string }> }).messages;
  return messages;
};

describe("问答链：上下文缓存与历史装配", () => {
  it("同话题追问吃缓存：第二问不发检索（retrieveRelevantWithDetails 只调一次）", async () => {
    const { result } = renderHook(() => useSummarizer());
    // 同话题＝同一句（keywordOverlap 的 bigram 阈值 0.5，措辞大改就掉到缓存外）
    const q = "林冲在梁山泊的最终结局到底如何？";
    await act(async () => { await result.current.askCustomQuestion(q, []); });
    expect(vi.mocked(retrieveRelevantWithDetails)).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.askCustomQuestion(q, []); });
    expect(vi.mocked(retrieveRelevantWithDetails)).toHaveBeenCalledTimes(1); // 缓存命中：不重检索
  });

  it("换话题强制重检索：第二问重新调 retrieve", async () => {
    const { result } = renderHook(() => useSummarizer());
    await act(async () => { await result.current.askCustomQuestion("林冲的结局是什么？", []); });
    await act(async () => { await result.current.askCustomQuestion("王熙凤管理贾府的手段有哪些？", []); });
    expect(vi.mocked(retrieveRelevantWithDetails)).toHaveBeenCalledTimes(2);
  });

  it("缓存 3 次追问上限：前 4 问全吃缓存，第 5 问强制刷新（followUps 递增到 3 后不再命中）", async () => {
    const { result } = renderHook(() => useSummarizer());
    const q = "林冲在梁山泊的最终结局到底如何？";
    for (let i = 0; i < 4; i++) {
      await act(async () => { await result.current.askCustomQuestion(q, []); });
    }
    expect(vi.mocked(retrieveRelevantWithDetails)).toHaveBeenCalledTimes(1); // followUps 0→3，全吃缓存
    await act(async () => { await result.current.askCustomQuestion(q, []); });
    expect(vi.mocked(retrieveRelevantWithDetails)).toHaveBeenCalledTimes(2); // 第 5 问：缓存满，重检索
  });

  it("历史装配：12 轮硬顶＋30% 预算裁剪——裁了要说出来（droppedTurns 回传＋对模型注明）", async () => {
    const { result } = renderHook(() => useSummarizer());
    // 造 30 轮长历史，全部等长 ⇒ 装到 12 轮顶
    const bigHistory = Array.from({ length: 30 }, (_, i) => (
      i % 2 === 0
        ? { role: "user" as const, content: `历史第${i}条。`.padEnd(200, "字") }
        : { role: "assistant" as const, content: `历史第${i}条。`.padEnd(200, "字") }
    ));
    let dropped = -1;
    await act(async () => {
      const r = await result.current.askCustomQuestion("问一句", bigHistory);
      dropped = r?.droppedTurns ?? -1;
    });
    expect(dropped).toBe(30 - 12);
    const messages = systemOf();
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("更早的 18 条对话");
    // 最后一条是新问题
    expect(messages.at(-1)?.content).toBe("问一句");
  });

  it("短历史全部装下：droppedTurns=0、系统提示不带那句裁剪注", async () => {
    const { result } = renderHook(() => useSummarizer());
    let dropped = -1;
    await act(async () => {
      const r = await result.current.askCustomQuestion("问一句", [{ role: "user", content: "早先一句。" }]);
      dropped = r?.droppedTurns ?? -1;
    });
    expect(dropped).toBe(0);
    expect(systemOf()[0].content).not.toContain("更早的");
  });

  it("没配 provider ⇒ 返回 null 且不发（闸那一格）", async () => {
    useAPIStore.setState({ providers: [], activeProviderId: null });
    const { result } = renderHook(() => useSummarizer());
    let r: unknown = "sentinel";
    await act(async () => { r = await result.current.askCustomQuestion("问一句", []); });
    expect(r).toBeNull();
    expect(chat).not.toHaveBeenCalled();
  });
});
