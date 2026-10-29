/**
 * 第八轮 P1#9：`askWithThinkingFallback` 只接了章节/范围/问答三条腿——全书总览
 * （`globalSummarizerAgent`）、人物分析、时间线三处裸调 `provider.chat`。思考吃满
 * 输出预算的厂商上这三项恒报「API 返回了空内容」，且空正文在流式腿是**抛错**
 * （`openai.ts` 空结果 APIError），不是回空串——桩必须 reject，参照
 * `summarizer-thinking.test.ts` 头注的同一把尺。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Novel } from "@/parsers/types";
import { APIError } from "@/api/error-handler";
import { globalSummarizerAgent } from "../summarizer";
import { characterAnalysisAgent, timelineAgent } from "../analyzers";

const repo = vi.hoisted(() => ({ loadNovel: vi.fn() }));
const chat = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({ config: undefined as unknown }));

vi.mock("@/db/repositories", () => ({ loadNovel: repo.loadNovel }));
vi.mock("@/api/registry", () => ({ getProvider: () => ({ format: "openai", chat }) }));
vi.mock("@/stores/api-store", () => ({
  useAPIStore: { getState: () => ({ getActiveProvider: () => store.config }) },
}));

const CONFIG = {
  id: "p1", format: "openai" as const, name: "t", apiKey: "k", baseUrl: "u",
  model: "sum-small-model", contextWindow: 128000, maxTokens: 4096,
};

const emptyBody = () => new APIError(
  "API 返回了空结果（流式响应无内容）。模型把输出预算花在了思考上（reasoning_tokens=3404）。",
  "server", 200, "data: {\"choices\":[]}",
);

function makeNovel(): Novel {
  const chapters = Array.from({ length: 3 }, (_, i) => ({
    id: `book-1-ch-${i + 1}`, novelId: "book-1", index: i, title: `第${i + 1}章 归程`,
    content: `第${i + 1}章正文：令狐冲在山道上回头看了一眼，洛阳的灯火已经远了。`.repeat(3),
    startOffset: 0, endOffset: 10,
  }));
  return {
    id: "book-1", title: "笑傲测试", author: "某作者", fileName: "f.txt", fileFormat: "txt",
    totalChars: chapters.reduce((s, c) => s + c.content.length, 0), chapterCount: chapters.length,
    createdAt: 1, updatedAt: 1, chapters,
  };
}

const thinkingOf = (at: number) => (chat.mock.calls[at][0] as { thinking?: boolean }).thinking;

beforeEach(() => {
  repo.loadNovel.mockReset();
  chat.mockReset();
  store.config = CONFIG;
  repo.loadNovel.mockResolvedValue(makeNovel());
});

describe.each([
  ["全书总览", () => globalSummarizerAgent.run({ novelId: "book-1", onStatus: vi.fn() } as never)],
  ["人物分析", () => characterAnalysisAgent.run({ novelId: "book-1", onStatus: vi.fn() } as never)],
  ["时间线", () => timelineAgent.run({ novelId: "book-1", onStatus: vi.fn() } as never)],
])("%s 的空正文重发", (label, run) => {
  it("第一发抛「空正文」⇒ 必须再发一发关掉思考，结果取第二发", async () => {
    chat
      .mockRejectedValueOnce(emptyBody())
      .mockResolvedValue({ content: "这次有正文了。", tokensUsed: { output: 12 } });

    const r = await run();

    expect(r.success, `${label}：第二发拿到正文就不该判失败`).toBe(true);
    expect(chat, "空正文之后必须重发一发").toHaveBeenCalledTimes(2);
    expect(thinkingOf(0), "第一发不许动思考：默认权留给厂商").toBeUndefined();
    expect(thinkingOf(1), "第二发要带 thinking:false").toBe(false);
  });

  it("对照臂：第一发就有正文 ⇒ 只发一发、不许动思考", async () => {
    chat.mockResolvedValue({ content: "直接就有正文。", tokensUsed: { output: 12 } });

    const r = await run();

    expect(r.success).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(thinkingOf(0)).toBeUndefined();
  });
});
