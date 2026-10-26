/**
 * 问答页的范围总结表单与清缓存（`useQA` 里此前一次都没跑过的几只手）。
 *
 * 这些格子坏了不会报错：
 *  - 范围校验漏掉 ⇒ 发一个 0 章或 500 章的请求给 AI；
 *  - 成功不清输入 ⇒ 用户再点一次又把同一段总结生成一遍；
 *  - AbortError 当失败 ⇒ 用户主动取消后屏上留一条红字；
 *  - 清缓存只清屏不 clean store ⇒ 切走再切回来，旧对话又回来了。
 */
import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useQA } from "../useQA";

let seq = 0;
const novelId = () => `qa-range-${++seq}`;

type RangeResult = { id: string; title: string; content: string; tokensUsed: number; createdAt: number };

function setup(overrides: {
  generateRangeSummary?: ReturnType<typeof vi.fn>;
  askCustomQuestion?: ReturnType<typeof vi.fn>;
  chapterCount?: number;
} = {}) {
  const id = novelId();
  const generate = overrides.generateRangeSummary ?? vi.fn(async () => null);
  const ask = overrides.askCustomQuestion ?? vi.fn(async () => null);
  const clearQaCache = vi.fn();
  const hook = renderHook(() => useQA({
    novelId: id,
    chapterCount: overrides.chapterCount,
    askCustomQuestion: ask as never,
    generateRangeSummary: generate as never,
    clearQaCache,
  }));
  return { id, generate, ask, clearQaCache, hook };
}

describe("范围总结的表单闸", () => {
  it("R6B-2：上界超出本书章数 ⇒ 拒绝并说清总数，一发都不发", async () => {
    const { generate, hook } = setup({ chapterCount: 300 });
    act(() => { hook.result.current.setRangeFrom("900"); hook.result.current.setRangeTo("905"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });
    expect(generate, "越界还发给模型＝空 prompt 换垃圾卡片").not.toHaveBeenCalled();
    expect(hook.result.current.qaError).toContain("共 300 章");
  });
  it("起止不是数字 / 起 > 止 ⇒ 报「请输入有效的章节范围」，一发都不发", async () => {
    const { generate, hook } = setup();
    act(() => { hook.result.current.setRangeFrom("2"); hook.result.current.setRangeTo("1"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });

    expect(hook.result.current.qaError).toBe("请输入有效的章节范围");
    expect(generate).not.toHaveBeenCalled();
  });

  it("超过 20 章 ⇒ 拒绝；正好 20 章放行", async () => {
    const { generate, hook } = setup();

    act(() => { hook.result.current.setRangeFrom("1"); hook.result.current.setRangeTo("21"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });
    expect(hook.result.current.qaError).toBe("范围不能超过 20 章");
    expect(generate).not.toHaveBeenCalled();

    act(() => { hook.result.current.setRangeFrom("1"); hook.result.current.setRangeTo("20"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });
    expect(generate).toHaveBeenCalledWith(1, 20);
  });

  it("成功 ⇒ 结果进列表、起止清空、错误条清掉", async () => {
    const result: RangeResult = {
      id: "r1", title: "第 1-3 章", content: "范围总结", tokensUsed: 9, createdAt: 1,
    };
    const { hook } = setup({ generateRangeSummary: vi.fn(async () => result) });
    act(() => {
      hook.result.current.setRangeFrom("1");
      hook.result.current.setRangeTo("3");
      hook.result.current.setQaError("上一次的错误");
    });

    await act(async () => { await hook.result.current.handleRangeSummary(); });

    expect(hook.result.current.rangeResults[0]).toEqual(result);
    expect(hook.result.current.rangeFrom).toBe("");
    expect(hook.result.current.rangeTo).toBe("");
    expect(hook.result.current.qaError).toBeNull();
    expect(hook.result.current.qaLoading).toBe(false);
  });

  it("生成失败 ⇒ 原话进错误条，loading 归位，不留半截结果", async () => {
    const { hook } = setup({ generateRangeSummary: vi.fn(async () => { throw new Error("厂商炸了"); }) });
    act(() => { hook.result.current.setRangeFrom("1"); hook.result.current.setRangeTo("3"); });

    await act(async () => { await hook.result.current.handleRangeSummary(); });

    expect(hook.result.current.qaError).toBe("厂商炸了");
    expect(hook.result.current.rangeResults).toEqual([]);
    expect(hook.result.current.qaLoading).toBe(false);
  });

  it("提问在飞时范围总结也要被同一把闸挡住（一次只跑一个 AI 活儿）", async () => {
    let resolveAsk!: (v: null) => void;
    const pending = new Promise<null>((r) => { resolveAsk = r; });
    const { generate, hook } = setup({ askCustomQuestion: vi.fn(() => pending) });
    act(() => { hook.result.current.setCustomQuestion("先问一个"); });
    let asking!: Promise<void>;
    act(() => { asking = hook.result.current.handleSubmitQuestion(); });

    act(() => { hook.result.current.setRangeFrom("1"); hook.result.current.setRangeTo("3"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });
    expect(generate, "两道活儿共用一把闸，不许同时跑").not.toHaveBeenCalled();

    await act(async () => { resolveAsk(null); await asking; });
  });
});

describe("问答的取消与清缓存", () => {
  it("用户取消（AbortError）⇒ 不写错误条，已发出的用户消息留着", async () => {
    const abort = Object.assign(new Error("操作已取消"), { name: "AbortError" });
    const { hook } = setup({ askCustomQuestion: vi.fn(async () => { throw abort; }) });
    act(() => { hook.result.current.setCustomQuestion("会被取消的问题"); });

    await act(async () => { await hook.result.current.handleSubmitQuestion(); });

    expect(hook.result.current.qaError, "主动取消不是失败").toBeNull();
    expect(hook.result.current.qaLoading).toBe(false);
    expect(hook.result.current.qaMessages.map((m) => m.content)).toContain("会被取消的问题");
    expect(hook.result.current.qaMessages.some((m) => m.role === "assistant")).toBe(false);
  });

  it("清缓存 ⇒ 回调整一次，屏上消息/范围结果/错误条全清，store 也清（重挂不回魂）", async () => {
    const result: RangeResult = { id: "r1", title: "范围", content: "总结", tokensUsed: 1, createdAt: 1 };
    const id = novelId();
    const generate = vi.fn(async () => result);
    const clearQaCache = vi.fn();
    const props = { novelId: id, askCustomQuestion: vi.fn(async () => null), generateRangeSummary: generate, clearQaCache };
    const hook = renderHook(() => useQA(props));

    act(() => { hook.result.current.addMessage("user", "一条旧消息"); });
    act(() => { hook.result.current.setRangeFrom("1"); hook.result.current.setRangeTo("2"); });
    await act(async () => { await hook.result.current.handleRangeSummary(); });
    act(() => { hook.result.current.setQaError("旧错误"); });

    act(() => { hook.result.current.handleClearQaCache(); });
    expect(clearQaCache).toHaveBeenCalledTimes(1);
    expect(hook.result.current.qaMessages).toEqual([]);
    expect(hook.result.current.rangeResults).toEqual([]);
    expect(hook.result.current.qaError).toBeNull();

    hook.unmount();
    const remount = renderHook(() => useQA(props));
    expect(remount.result.current.qaMessages, "store 没清＝切走再切回来旧对话又出现").toEqual([]);
    expect(remount.result.current.rangeResults).toEqual([]);
  });
});
