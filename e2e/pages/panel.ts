import type { Locator, Page } from "@playwright/test";

/**
 * AI 分析面板的定位符。
 *
 * 第七轮制作人拍板收成**单实例**后：面板本体全应用只有一份（`ReadingPanel.tsx` 根级
 * 末尾的 `[data-summary-host]`，桌面侧栏＝absolute 形态、移动整屏＝fixed 形态，只是
 * 同一节点的两种 CSS 呈现）——旧「分域」选择器失去意义（一份无所谓 strict violation），
 * 两域都指向同一个宿主选择器；`DESKTOP_PANEL`/`MOBILE_PANEL` 保留为容器定位符
 * （桌面侧栏容器仍是按钮的锚，移动容器只剩标题栏），各自的形态断言用
 * `PANEL_HOST` + class 判（见 g-narrow）。
 */
export const DESKTOP_PANEL = '[data-sidebar="summary-panel"]';
export const MOBILE_PANEL = '[data-mobile-ai-panel]';
/** 单实例面板本体（两种形态共用这一个定位符） */
export const PANEL_HOST = "[data-summary-host]";

export function panelIn(rootSelector: string) {
  const root = (page: Page): Locator => page.locator(rootSelector);
  return {
    root,
    text: (page: Page, part: string | RegExp): Locator => root(page).getByText(part),
    button: (page: Page, name: string | RegExp): Locator => root(page).getByRole("button", { name }),
    tab: (page: Page, name: string): Locator => root(page).getByRole("tab", { name: new RegExp(name) }),
  };
}

export const panel = panelIn(PANEL_HOST);
export const mobilePanel = panelIn(PANEL_HOST);
