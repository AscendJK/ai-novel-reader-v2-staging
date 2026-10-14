/**
 * R4-1：范围总结与问答算预算时必须带上 provider 身份
 *
 * R3-20 把两张发现缓存（从 400 里学到的**真实上下文窗口**与**真实输出上限**）从"只按模型名"
 * 改成 `<ProviderConfig.id>\0<model>`，**写入侧全带身份**了——`agents/utils.ts` 四处都传
 * `env.providerId`，而 `ProviderConfig.id` 是必填。但 `useSummarizer` 这两处算预算的**读取**
 * 没带身份 ⇒ agent 路径学回来的值这两条路一条都读不到（读的是"没有身份"那张空表）。
 *
 * 后果：对"预算表里没有这个模型 / 表值猜大了"的用户，范围总结与问答照旧按默认 128000 装配，
 * 撞了 400 也学不回来——那正是 R3-20 系列要治的人群。**这是一处功能回退**：按模型名做键时
 * 这两处读得到。
 *
 * 判据的观测面：窗口一小，装配进 prompt 的内容就必须跟着少（问答裁历史、范围总结少带章）。
 * 夹具刻意用**表里没有的模型名**且**不填 contextWindow** —— 预算只可能来自发现缓存，
 * 于是"读没读到学到的值"直接决定装进去多少。
 *
 * 刀 KR4-1：把这两处的第 4 参摘掉 ⇒ 三条里那两条"学到了"的红（对照臂照旧绿）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSummarizer } from "../useSummarizer";
import { useNovelStore } from "@/stores/novel-store";
import { useAPIStore } from "@/stores/api-store";
import { cancelAllAiTasks } from "@/lib/ai-task-queue";
import { setDiscoveredContextWindow } from "@/api/token-manager";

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
  content: `第${i + 1}章正文。`.padEnd(2000, "字"), startOffset: 0, endOffset: 2000,
}));

vi.mock("@/db/repositories", () => ({
  loadNovel: vi.fn(async () => null),
  loadChapters: vi.fn(async (_id: string, start: number, count: number) => CHAPTERS.slice(start, start + count)),
  saveSummary: vi.fn(async () => undefined),
  saveMap: vi.fn(async () => undefined),
  saveGraph: vi.fn(async () => undefined),
  deleteMap: vi.fn(async () => undefined),
}));

/** 无窗口配置、模型名也不在预算表里 ⇒ 这一发的预算只可能来自发现缓存 */
function useProvider(id: string, model: string) {
  useAPIStore.setState({
    providers: [{ id, format: "openai", name: "无窗口配置", apiKey: "sk-test", baseUrl: "https://example.test/v1", model }],
    activeProviderId: id,
  });
}

/** 一条 300 字的中文消息 ≈ 300 tokens；三轮共 6 条 1800 tokens */
const turn = (i: number) => {
  const text = `第${i}轮的内容。`.padEnd(300, "字");
  return [{ role: "user" as const, content: text }, { role: "assistant" as const, content: text }];
};

beforeEach(() => {
  cancelAllAiTasks();
  useNovelStore.setState({
    currentNovel: {
      id: "n1", title: "测试书", author: "", fileName: "t.txt", fileFormat: "txt",
      totalChars: 20000, chapterCount: 10, createdAt: 1, updatedAt: 1, chapters: CHAPTERS,
    } as never,
  });
  chat.mockReset();
  chat.mockResolvedValue({ content: "一段回答。", tokensUsed: { output: 5 } });
});

describe("范围总结与问答算预算要认 provider 身份（R4-1）", () => {
  it("问答：agent 路径学回来的窗口必须作用到这一路", async () => {
    // 只有"带身份"的读取才看得到这一条；不带身份时预算落到默认 128000
    setDiscoveredContextWindow("scope-qa-model", 4096, "p-qa-learned");
    useProvider("p-qa-learned", "scope-qa-model");

    const { result } = renderHook(() => useSummarizer());
    let outcome: Awaited<ReturnType<typeof result.current.askCustomQuestion>> = null;
    await act(async () => {
      outcome = await result.current.askCustomQuestion("最后一个问题讲了什么", [1, 2, 3].flatMap(turn));
    });

    expect(outcome, "问答应当成功").not.toBeNull();
    expect(
      outcome!.droppedTurns,
      "学到了 4096 却按默认 128000 装配：历史一条都没裁（这一发读的是另一张表）",
    ).toBeGreaterThan(0);
  });

  it("对照臂：同一个模型名、没学到值的那一家按默认窗口走，历史装得下就不裁", async () => {
    // 与上一条**同模型名、不同 provider 身份**：那一份学到的东西不许漏到这里来
    useProvider("p-qa-nolearn", "scope-qa-model");

    const { result } = renderHook(() => useSummarizer());
    let outcome: Awaited<ReturnType<typeof result.current.askCustomQuestion>> = null;
    await act(async () => {
      outcome = await result.current.askCustomQuestion("最后一个问题讲了什么", [1, 2, 3].flatMap(turn));
    });

    expect(outcome, "问答应当成功").not.toBeNull();
    expect(outcome!.droppedTurns, "没学到值却裁了历史：裁的根据不是发现缓存").toBe(0);
  });

  it("范围总结：agent 路径学回来的窗口必须作用到这一路", async () => {
    setDiscoveredContextWindow("scope-range-model", 4096, "p-range-learned");
    useProvider("p-range-learned", "scope-range-model");

    const { result } = renderHook(() => useSummarizer());
    let out: Awaited<ReturnType<typeof result.current.generateRangeSummary>> = null;
    await act(async () => {
      out = await result.current.generateRangeSummary(1, 10);
    });

    expect(out, "范围总结应当成功").not.toBeNull();
    expect(
      out!.metadata?.omittedChapters ?? 0,
      "学到了 4096 却按默认 128000 装配：十章全塞进去了（这一发读的是另一张表）",
    ).toBeGreaterThan(0);
  });
});
