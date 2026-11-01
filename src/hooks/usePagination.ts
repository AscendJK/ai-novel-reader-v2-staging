import { useEffect, useRef, useState, useCallback } from "react";

export interface PageRange {
  startIndex: number;  // 起始段落索引
  endIndex: number;    // 结束段落索引（包含）
}

interface UsePaginationOptions {
  paragraphs: string[];
  fontSize: number;
  lineHeight: number;
  fontWeight: number;
  fontFamily: string;
  paragraphSpacing: number;
  contentWidth: number;
  contentHeight: number;
  enabled: boolean;
}

/**
 * 分页算法 Hook：通过隐藏测量容器计算段落高度，将内容分页。
 * 每页尽量多放段落，但确保最后一个段落底部不超出页面边界。
 */

/** 失效窗内对外报的空页（模块级常量：引用稳定，不搅动下游 effect 的依赖） */
const EMPTY_PAGES: PageRange[] = [];

export function usePagination(options: UsePaginationOptions) {
  const {
    paragraphs, fontSize, lineHeight, fontWeight, fontFamily,
    paragraphSpacing, contentWidth, contentHeight, enabled,
  } = options;

  const measureRef = useRef<HTMLDivElement>(null);
  // 「这几页是对哪一份 paragraphs 量的」与 pages 存进同一个 state，render 期一比即知失效。
  // 换章（paragraphs 换新数组）后、重算完成前（100ms 防抖 + rAF），旧页界切片新章段落就是
  // 按上一章的刀法切这一章；失效窗内 totalPages 按 0 报，落进组件的 pendingMeasure 护栏
  // （整章兜底成一页、跨章导航锁住），与"刚打开一章"同一形状（第八轮 P2）。
  // 改字号/窗宽只重排不换章：来源不变，防抖窗内沿用旧页界（重排映射由组件的 pageRemap 管）。
  const [computed, setComputed] = useState<{ source: string[] | null; pages: PageRange[] }>({
    source: null,
    pages: [],
  });

  // 实际的分页计算逻辑（source：计算所反映的那一份 paragraphs，见上）
  const doCalculate = useCallback((source: string[]) => {
    if (!measureRef.current || !contentWidth || !contentHeight) {
      setComputed({ source, pages: [] });
      return;
    }

    const children = Array.from(measureRef.current.children) as HTMLElement[];
    if (children.length === 0) {
      setComputed({ source, pages: [] });
      return;
    }

    // 测量每个段落的顶部位置和高度
    const rects: { top: number; height: number }[] = [];
    for (const child of children) {
      const rect = child.getBoundingClientRect();
      rects.push({ top: rect.top, height: rect.height });
    }

    // 以第一个段落为基准，转换为相对于容器的坐标
    const baseTop = rects[0].top;
    const positions = rects.map(r => ({ top: r.top - baseTop, height: r.height }));

    // 按页面高度切分（使用 0.5px 容差避免浮点精度问题）
    const result: PageRange[] = [];
    let pageStartIdx = 0;
    let pageBottom = contentHeight; // 当前页面的底部边界
    const TOLERANCE = 0.5; // 浮点精度容差

    for (let i = 0; i < positions.length; i++) {
      const paraBottom = positions[i].top + positions[i].height;

      // 段落底部超出当前页面边界（带容差）
      if (paraBottom > pageBottom + TOLERANCE) {
        // 如果这个段落不是页面的第一个段落，则把它放到下一页
        if (i > pageStartIdx) {
          result.push({ startIndex: pageStartIdx, endIndex: i - 1 });
          pageStartIdx = i;
          pageBottom = positions[i].top + contentHeight;
        } else {
          // 单个段落就超过一页，强制放在一页上
          result.push({ startIndex: i, endIndex: i });
          pageStartIdx = i + 1;
          pageBottom = positions[i].top + contentHeight;
        }
      }
    }

    // 最后一页
    if (pageStartIdx < positions.length) {
      result.push({ startIndex: pageStartIdx, endIndex: positions.length - 1 });
    }

    setComputed({ source, pages: result });
  }, [contentWidth, contentHeight]);

  // 延迟触发重新计算，避免频繁调整字体时每帧都测量所有段落
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled || !contentWidth || !contentHeight) {
      const raf = requestAnimationFrame(() => setComputed({ source: null, pages: [] }));
      return () => cancelAnimationFrame(raf);
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    timerRef.current = setTimeout(() => {
      rafRef.current = requestAnimationFrame(() => doCalculate(paragraphs));
    }, 100);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [doCalculate, enabled, paragraphs, fontSize, lineHeight, fontWeight, fontFamily, paragraphSpacing, contentWidth, contentHeight]);

  const stale = computed.source !== paragraphs;
  const pages = stale ? EMPTY_PAGES : computed.pages;
  return { pages, totalPages: stale ? 0 : computed.pages.length, measureRef };
}
