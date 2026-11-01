import { describe, it, expect } from "vitest";
import { pageStartOffset, pageAtOffset } from "../pagination-position";
import type { PageRange } from "@/hooks/usePagination";

/**
 * 模式互换位置搬运的两个纯映射（第八轮 P2）。
 * 假几何与 `ChapterContent-internals` 的 `<p>` 桩同尺：top = idx × 64、高 30。
 */

function rect(top: number): DOMRect {
  return {
    top, left: 0, right: 100, bottom: top + 30, x: 0, y: top, width: 100, height: 30,
    toJSON: () => ({}),
  } as DOMRect;
}

function measureOf(tops: number[]): HTMLElement {
  const el = document.createElement("div");
  for (const top of tops) {
    const child = document.createElement("p");
    child.getBoundingClientRect = () => rect(top);
    el.appendChild(child);
  }
  return el;
}

const SIX = [0, 64, 128, 192, 256, 320];
const page = (start: number, end: number): PageRange => ({ startIndex: start, endIndex: end });

describe("pageStartOffset：页首段 → 章内像素偏移", () => {
  it("取该页首段的容器内偏移（以首段为基准）", () => {
    expect(pageStartOffset(page(2, 4), measureOf(SIX))).toBe(128);
    expect(pageStartOffset(page(0, 1), measureOf(SIX))).toBe(0);
  });

  it("页首段越界（章比页短）返回 null，调用方回章顶", () => {
    expect(pageStartOffset(page(9, 9), measureOf(SIX))).toBeNull();
  });
});

describe("pageAtOffset：章内像素偏移 → 页码", () => {
  const pages = [page(0, 1), page(2, 3), page(4, 5)];

  it("落在哪一页的范围内就回哪一页（页首 ≤ 偏移的最后一页）", () => {
    expect(pageAtOffset(pages, 0, measureOf(SIX), false)).toBe(0);
    expect(pageAtOffset(pages, 128, measureOf(SIX), false)).toBe(1);
    expect(pageAtOffset(pages, 191, measureOf(SIX), false)).toBe(1);
  });

  it("偏移超过末页页首时钳在末页（读到最后再切模式不许甩出界）", () => {
    expect(pageAtOffset(pages, 9999, measureOf(SIX), false)).toBe(2);
  });

  it("双页模式对齐到跨页首页（奇数单页归并到它左边那一张）", () => {
    expect(pageAtOffset(pages, 128, measureOf(SIX), true)).toBe(0);
    expect(pageAtOffset(pages, 256, measureOf(SIX), true)).toBe(2);
  });

  it("量不到（容器没挂上）返回 null，调用方维持现状", () => {
    expect(pageAtOffset(pages, 128, measureOf([]), false)).toBeNull();
  });
});
