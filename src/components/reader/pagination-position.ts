import type { PageRange } from "@/hooks/usePagination";

/**
 * 模式互换时的章内位置搬运（第八轮 P2：以前翻页→滚动恢复到章顶、滚动→翻页落在切换前
 * 残留的旧页码上——两个方向都把"正在读哪一段"丢了）。
 *
 * 两个方向共用同一个近似：分页的测量容器与正文同字号同行高同段距，段落顶的容器内偏移
 * ≈ 该段在滚动模式下的「章内像素偏移」（章节元素若带标题块会有一个标题高的系统差，
 * 落进哪一段就算哪一段，不承诺像素级精确）。量不到（容器没挂上／页越界）一律返回
 * null，调用方退回旧行为（回章顶／维持现状），不许拿半截测量猜。
 */

/** 某页首段在测量容器内的偏移（章内像素）。 */
export function pageStartOffset(page: PageRange, measure: HTMLElement): number | null {
  const first = measure.children[0] as HTMLElement | undefined;
  const target = measure.children[page.startIndex] as HTMLElement | undefined;
  if (!first || !target) return null;
  return target.getBoundingClientRect().top - first.getBoundingClientRect().top;
}

/**
 * 章内像素偏移 → 应落在哪一页（双页模式对齐到跨页首页；偏移越过末页页首时钳在末页）。
 * 取「页首 ≤ 偏移」的最后一页：偏移落在某页中段时，该页页首已在它上方。
 */
export function pageAtOffset(
  pages: PageRange[],
  offset: number,
  measure: HTMLElement,
  isDouble: boolean,
): number | null {
  const first = measure.children[0] as HTMLElement | undefined;
  if (!first) return null;
  const base = first.getBoundingClientRect().top;
  let target: number | null = null;
  for (let i = 0; i < pages.length; i += 1) {
    const child = measure.children[pages[i].startIndex] as HTMLElement | undefined;
    if (!child) break;
    // 0.5px 容差与 usePagination 的浮点容差同尺
    if (child.getBoundingClientRect().top - base > offset + 0.5) break;
    target = isDouble ? i - (i % 2) : i;
  }
  return target;
}
