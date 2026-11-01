/**
 * usePagination 测试
 * 通过 fake timers 控制 effect 中的异步流程
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { usePagination } from "../usePagination";

describe("usePagination result pages", () => {
  // 段落数组必须提在回调外面：hook 现在按「来源 paragraphs 的数组身份」判失效
  // （换章＝新数组），写在 renderHook 回调里的字面量每次渲染都是新数组，
  // 会被当成永远在换章、页数永远出不来
  const PARAS_SINGLE = ["段落1"];
  const PARAS_TWO = ["段落1", "段落2"];
  const PARAS_THREE = ["段落1", "段落2", "段落3"];
  const PARAS_LONG = ["很长的一段文字"];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("未启用时返回空页", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: PARAS_TWO,
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 400,
        contentHeight: 200,
        enabled: false,
      })
    );

    // 推进到 effect 执行（setTimeout + requestAnimationFrame）
    act(() => { vi.advanceTimersByTime(200); });

    expect(result.current.pages).toEqual([]);
    expect(result.current.totalPages).toBe(0);
  });

  it("空段落返回空页", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: [],
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 400,
        contentHeight: 200,
        enabled: true,
      })
    );

    act(() => { vi.advanceTimersByTime(200); });

    // measureRef.current 没有 children，doCalculate 返回空页
    expect(result.current.pages).toEqual([]);
  });

  it("无 contentWidth 时返回空页", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: PARAS_SINGLE,
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 0,
        contentHeight: 200,
        enabled: true,
      })
    );

    act(() => { vi.advanceTimersByTime(200); });

    // 无 contentWidth 时，effect 中的 check 会触发 setPages([])
    expect(result.current.pages).toEqual([]);
  });

  it("设置 DOM 后计算分页", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: PARAS_TWO,
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 400,
        contentHeight: 200,
        enabled: true,
      })
    );

    // 手动设置 measureRef 的 DOM
    const container = document.createElement("div");
    const child1 = document.createElement("div");
    child1.getBoundingClientRect = vi.fn(() => ({
      top: 0, bottom: 30, height: 30, width: 400, left: 0, right: 400, x: 0, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    const child2 = document.createElement("div");
    child2.getBoundingClientRect = vi.fn(() => ({
      top: 34, bottom: 64, height: 30, width: 400, left: 0, right: 400, x: 34, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    container.appendChild(child1);
    container.appendChild(child2);
    result.current.measureRef.current = container;

    // 推进 timers 触发 doCalculate
    act(() => { vi.advanceTimersByTime(200); });

    // 两段都在一页内（第2段底部 64 < 200）
    expect(result.current.totalPages).toBe(1);
    expect(result.current.pages[0]).toEqual({ startIndex: 0, endIndex: 1 });
  });

  it("多段落自动分页", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: PARAS_THREE,
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 400,
        contentHeight: 100,
        enabled: true,
      })
    );

    const container = document.createElement("div");
    // 第1段：top=0, height=60 → 底部 60 < 100，第一页
    const child1 = document.createElement("div");
    child1.getBoundingClientRect = vi.fn(() => ({
      top: 0, bottom: 60, height: 60, width: 400, left: 0, right: 400, x: 0, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    // 第2段：top=64, height=60 → 底部 124 > 100，分到下一页
    const child2 = document.createElement("div");
    child2.getBoundingClientRect = vi.fn(() => ({
      top: 64, bottom: 124, height: 60, width: 400, left: 0, right: 400, x: 64, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    // 第3段：top=128, height=60
    // 第二页 pageBottom = 64 + 100 = 164
    // 第3段底部 188 > 164，分到第三页
    const child3 = document.createElement("div");
    child3.getBoundingClientRect = vi.fn(() => ({
      top: 128, bottom: 188, height: 60, width: 400, left: 0, right: 400, x: 128, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    container.appendChild(child1);
    container.appendChild(child2);
    container.appendChild(child3);
    result.current.measureRef.current = container;

    act(() => { vi.advanceTimersByTime(200); });

    expect(result.current.totalPages).toBe(3);
    expect(result.current.pages[0]).toEqual({ startIndex: 0, endIndex: 0 });
    expect(result.current.pages[1]).toEqual({ startIndex: 1, endIndex: 1 });
    expect(result.current.pages[2]).toEqual({ startIndex: 2, endIndex: 2 });
  });

  it("单个段落超出一页（强制放在一页）", () => {
    const { result } = renderHook(() =>
      usePagination({
        paragraphs: PARAS_LONG,
        fontSize: 16,
        lineHeight: 1.5,
        fontWeight: 400,
        fontFamily: "sans-serif",
        paragraphSpacing: 4,
        contentWidth: 400,
        contentHeight: 50,
        enabled: true,
      })
    );

    const container = document.createElement("div");
    // 第1段高度 100 > 50，但只有一个段落，强制放在一页
    const child1 = document.createElement("div");
    child1.getBoundingClientRect = vi.fn(() => ({
      top: 0, bottom: 100, height: 100, width: 400, left: 0, right: 400, x: 0, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;

    container.appendChild(child1);
    result.current.measureRef.current = container;

    act(() => { vi.advanceTimersByTime(200); });

    // 单个段落即使超出一页也强制放在一页
    expect(result.current.totalPages).toBe(1);
    expect(result.current.pages[0]).toEqual({ startIndex: 0, endIndex: 0 });
  });

  it("换章（paragraphs 换新数组）后、重算完成前，旧页界立即失效不许顶在头上（第八轮 P2）", () => {
    const { result, rerender } = renderHook(
      (props: { paragraphs: string[] }) =>
        usePagination({
          paragraphs: props.paragraphs,
          fontSize: 16,
          lineHeight: 1.5,
          fontWeight: 400,
          fontFamily: "sans-serif",
          paragraphSpacing: 4,
          contentWidth: 400,
          contentHeight: 200,
          enabled: true,
        }),
      { initialProps: { paragraphs: ["章A一", "章A二"] } }
    );

    // 章 A：两段各高 30 → 一页
    const containerA = document.createElement("div");
    for (const top of [0, 34]) {
      const child = document.createElement("div");
      child.getBoundingClientRect = vi.fn(() => ({
        top, bottom: top + 30, height: 30, width: 400, left: 0, right: 400, x: 0, y: 0,
        toJSON: () => ({}),
      })) as unknown as () => DOMRect;
      containerA.appendChild(child);
    }
    result.current.measureRef.current = containerA;
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.totalPages).toBe(1);

    // 换章：paragraphs 换成新数组，100ms 防抖 + rAF 的重算窗还没走——
    // 旧章的页界此刻切片新章段落就是"按上一章的刀法切这一章"，必须当场按 0 页报
    rerender({ paragraphs: ["章B一", "章B二", "章B三", "章B四"] });
    expect(result.current.totalPages, "旧章的页数不许顶在新章头上").toBe(0);
    expect(result.current.pages).toEqual([]);

    // 章 B 重算完成：四段各高 90 → 两页（第 3 段起换页）
    const containerB = document.createElement("div");
    for (const top of [0, 94, 188, 282]) {
      const child = document.createElement("div");
      child.getBoundingClientRect = vi.fn(() => ({
        top, bottom: top + 90, height: 90, width: 400, left: 0, right: 400, x: 0, y: 0,
        toJSON: () => ({}),
      })) as unknown as () => DOMRect;
      containerB.appendChild(child);
    }
    result.current.measureRef.current = containerB;
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.totalPages).toBe(2);
    expect(result.current.pages[0]).toEqual({ startIndex: 0, endIndex: 1 });
    expect(result.current.pages[1]).toEqual({ startIndex: 2, endIndex: 3 });
  });

  it("从 enabled=false 切换到 enabled=true 时开始计算", () => {
    const { result, rerender } = renderHook(
      (props: { enabled: boolean }) =>
        usePagination({
          paragraphs: PARAS_SINGLE,
          fontSize: 16,
          lineHeight: 1.5,
          fontWeight: 400,
          fontFamily: "sans-serif",
          paragraphSpacing: 4,
          contentWidth: 400,
          contentHeight: 200,
          enabled: props.enabled,
        }),
      { initialProps: { enabled: false } }
    );

    // 初始：未启用，空页
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.pages).toEqual([]);

    // 设置 DOM
    const container = document.createElement("div");
    const child = document.createElement("div");
    child.getBoundingClientRect = vi.fn(() => ({
      top: 0, bottom: 30, height: 30, width: 400, left: 0, right: 400, x: 0, y: 0,
      toJSON: () => ({}),
    })) as unknown as () => DOMRect;
    container.appendChild(child);
    result.current.measureRef.current = container;

    // 切换到 enabled=true
    rerender({ enabled: true });
    act(() => { vi.advanceTimersByTime(200); });

    expect(result.current.totalPages).toBe(1);
  });
});