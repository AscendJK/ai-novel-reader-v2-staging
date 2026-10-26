/**
 * 摘要 Agent 的失败/降级链（章节批量与全书两类）。
 *
 * 这些格子坏了不报错，只是悄悄产出坏结果：
 *  - 目标章节找不到却回 success:true ⇒ 空摘要落库；
 *  - 连续失败不设上限 ⇒ 一次任务把整本几百章全打一遍；
 *  - 200 但空正文当成功 ⇒ 保存空白总结；
 *  - 用户取消被当成失败 ⇒ 已生成的部分丢失、还弹红字；
 *  - context_length 与普通错误同一句话 ⇒ 用户不知道该换长上下文模型。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  prepareEnv: vi.fn(),
  chatRetry: vi.fn(),
}));

vi.mock("../utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils")>();
  return { ...actual, prepareAgentContext: m.prepareEnv, chatWithContextRetry: m.chatRetry };
});

import { summarizerAgent, globalSummarizerAgent } from "../summarizer";
import { APIError } from "@/api/error-handler";

const NOVEL = {
  id: "agent-n1", title: "测试书", author: "作者", fileName: "a.txt", fileFormat: "txt",
  totalChars: 100, chapterCount: 0, createdAt: 1, updatedAt: 1,
  chapters: [] as { id: string; title: string; content: string; index: number }[],
};

function makeNovel(count: number) {
  return {
    ...NOVEL,
    chapterCount: count,
    chapters: Array.from({ length: count }, (_, i) => ({
      id: `c${i + 1}`, title: `第${i + 1}章`, content: `第${i + 1}章正文。`.repeat(50), index: i,
    })),
  };
}

const BUDGET = { contextWindow: 100_000, maxOutputTokens: 4096 };

beforeEach(() => {
  vi.clearAllMocks();
  m.prepareEnv.mockResolvedValue({
    success: true, novel: makeNovel(3), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
  });
  m.chatRetry.mockResolvedValue({ content: "一段总结", tokensUsed: { output: 10 } });
});

describe("章节总结", () => {
  it("chapterIds 一个都不在书里 ⇒ 明确失败，不发模型请求", async () => {
    m.prepareEnv.mockResolvedValue({
      success: true, novel: makeNovel(2), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
    });

    const out = await summarizerAgent.run({ novelId: "agent-n1", chapterIds: ["不存在"] });

    expect(out.success).toBe(false);
    expect(out.error).toBe("未找到指定章节");
    expect(m.chatRetry).not.toHaveBeenCalled();
  });

  it("连续三章失败 ⇒ 提前终止，不把后面几十章继续打一遍", async () => {
    m.prepareEnv.mockResolvedValue({
      success: true, novel: makeNovel(6), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
    });
    m.chatRetry.mockRejectedValue(new Error("boom"));

    const out = await summarizerAgent.run({ novelId: "agent-n1" });

    expect(m.chatRetry, "第 4 章起就不该再发").toHaveBeenCalledTimes(3);
    expect(out.success).toBe(false);
    expect(out.error).toBe("boom");
    expect((out.data as { summaries: unknown[] }).summaries).toHaveLength(3);
    // R6B-3：提前终止丢下的那几章不许无声无息——记进 metadata.omittedChapters
    //（字段语义＝"该次分析根本没送到模型的章节数"，范围总结那条腿已在用同一枚），
    // 否则界面只看见"3 章失败"，剩余几章被静默跳过这件事没人知道。
    expect(out.metadata?.omittedChapters, "连续失败终止时剩余章数必须上账").toBe(3);
  });

  it("API 200 但空正文 ⇒ 落「生成失败」占位、按失败计，不许当成功", async () => {
    m.prepareEnv.mockResolvedValue({
      success: true, novel: makeNovel(1), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
    });
    m.chatRetry.mockResolvedValue({ content: "   ", tokensUsed: {} });

    const out = await summarizerAgent.run({ novelId: "agent-n1" });

    expect(out.success).toBe(false);
    expect(out.error).toBe("API 返回了空内容");
    const summaries = (out.data as { summaries: { content: string }[] }).summaries;
    expect(summaries[0].content).toContain("总结生成失败: API 返回了空内容");
  });

  it("一章失败、别的成功 ⇒ 整体算成功，失败那章保留原因", async () => {
    m.prepareEnv.mockResolvedValue({
      success: true, novel: makeNovel(3), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
    });
    let n = 0;
    m.chatRetry.mockImplementation(async () => {
      n += 1;
      if (n === 2) throw new Error("第二章炸了");
      return { content: `总结${n}`, tokensUsed: { output: 1 } };
    });

    const out = await summarizerAgent.run({ novelId: "agent-n1" });

    expect(out.success).toBe(true);
    expect(out.error).toBeUndefined();
    const summaries = (out.data as { summaries: { content: string }[] }).summaries;
    expect(summaries).toHaveLength(3);
    expect(summaries[1].content).toBe("总结生成失败: 第二章炸了");
  });

  it("用户取消 ⇒ 已生成的部分照常返回，cancelled 标记、不写 aborted 失败条", async () => {
    m.prepareEnv.mockResolvedValue({
      success: true, novel: makeNovel(3), provider: {}, budget: BUDGET, modelName: "m", providerId: "p",
    });
    let n = 0;
    m.chatRetry.mockImplementation(async () => {
      n += 1;
      if (n === 2) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return { content: "第一章总结", tokensUsed: { output: 2 } };
    });

    const out = await summarizerAgent.run({ novelId: "agent-n1" });

    expect(out.cancelled).toBe(true);
    expect(out.success).toBe(true);
    const summaries = (out.data as { summaries: { content: string }[] }).summaries;
    expect(summaries).toHaveLength(1);
    expect(summaries[0].content).toBe("第一章总结");
  });
});

describe("全书总结", () => {
  it("空正文 ⇒ success:false + 明确原因", async () => {
    m.chatRetry.mockResolvedValue({ content: "", tokensUsed: {} });

    const out = await globalSummarizerAgent.run({ novelId: "agent-n1" });

    expect(out).toEqual({ success: false, error: "API 返回了空内容" });
  });

  it("context_length ⇒ 错误里带「上下文超限」与换长窗口的提示", async () => {
    m.chatRetry.mockRejectedValue(new APIError("太长", "context_length"));

    const out = await globalSummarizerAgent.run({ novelId: "agent-n1" });

    expect(out.success).toBe(false);
    expect(out.error).toContain("[context_length]");
    expect(out.error).toContain("支持更长上下文的模型");
  });

  it("普通异常 ⇒ 原话带出，不吞成「未知错误」", async () => {
    m.chatRetry.mockRejectedValue(new Error("厂商 502"));

    const out = await globalSummarizerAgent.run({ novelId: "agent-n1" });

    expect(out).toEqual({ success: false, error: "厂商 502" });
  });
});
