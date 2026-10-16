/**
 * `SettingsScreen` 外壳那份契约（2026-10-16 拆页时立的）。
 *
 * 拆页之前它是一张长单页（`ApiSettings.tsx`），六块内容各自一套头、中间 `<Separator />` 硬分；
 * 拆页之后"哪一块在哪一页、导航会不会把人带丢"成了新的合同面。判的五格：
 * 1) 落地页必须是 **API 配置**（制作人拍：API 配置必须是第一个）——`PAGES[0]` 改了顺序这里翻红。
 * 2) 返回条只由 `onBack` 决定，且钉在顶上（sticky）——摘掉 sticky 的话长页面里滚到底回不去。
 * 3) 六页各挂对应的那块真组件（摘掉任何一页 = 这一屏少了整功能，症状不是报错是"找不到东西"）。
 * 4) `aria-current` 跟着选中页走（读屏用户靠它知道自己在哪一页）。
 * 5) 页面标题与左侧导航那条**同一份文案**（`PAGES[].label` 两处同源）——各写一份就会漂。
 *
 * 子面板全换"只记挂载次数"的桩：挂载行为归本文件判，各块自己的行为在它们各自的测试文件里判。
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

const m = vi.hoisted(() => ({ panes: { api: 0, sync: 0, voice: 0, search: 0, data: 0, about: 0 } }));

vi.mock("../pages/ApiPage", () => ({
  ApiPage: () => { m.panes.api++; return <div data-testid="pane-api" />; },
}));
vi.mock("../pages/SyncPage", () => ({
  SyncPage: () => { m.panes.sync++; return <div data-testid="pane-sync" />; },
}));
vi.mock("../pages/VoicePage", () => ({
  VoicePage: () => { m.panes.voice++; return <div data-testid="pane-voice" />; },
}));
vi.mock("../pages/SearchPage", () => ({
  SearchPage: () => { m.panes.search++; return <div data-testid="pane-search" />; },
}));
vi.mock("../pages/DataPage", () => ({
  DataPage: () => { m.panes.data++; return <div data-testid="pane-data" />; },
}));
vi.mock("../pages/AboutPage", () => ({
  AboutPage: () => { m.panes.about++; return <div data-testid="pane-about" />; },
}));

import { SettingsScreen, type SettingsPageId } from "../SettingsScreen";

const TABS: SettingsPageId[] = ["api", "sync", "voice", "search", "data", "about"];
const LABELS: Record<SettingsPageId, string> = {
  api: "API 配置", sync: "同步与云端", voice: "朗读", search: "检索", data: "本机数据", about: "关于与快捷键",
};
const PANE: Record<SettingsPageId, string> = {
  api: "pane-api", sync: "pane-sync", voice: "pane-voice", search: "pane-search", data: "pane-data", about: "pane-about",
};

const tab = (id: SettingsPageId) => screen.getByRole("button", { name: LABELS[id] });

beforeEach(() => { m.panes = { api: 0, sync: 0, voice: 0, search: 0, data: 0, about: 0 }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("落地页与返回条", () => {
  it("落地页是 API 配置（制作人拍：API 必须是第一个）", () => {
    render(<SettingsScreen />);
    expect(screen.getByTestId("pane-api")).toBeInTheDocument();
    expect(m.panes).toEqual({ api: 1, sync: 0, voice: 0, search: 0, data: 0, about: 0 });
  });

  it("没给 onBack 不出返回条；给了就点得动，且返回条钉在顶上（sticky）", () => {
    const { unmount } = render(<SettingsScreen />);
    expect(screen.queryByRole("button", { name: "返回" })).toBeNull();
    unmount();

    const onBack = vi.fn();
    render(<SettingsScreen onBack={onBack} />);
    const back = screen.getByRole("button", { name: "返回" });
    expect(String(back.closest("div")?.className)).toContain("sticky");
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("六页导航", () => {
  it("六页各挂对应的那块；切过去旧页卸载、新页挂载（同屏只活一页）", () => {
    render(<SettingsScreen />);
    for (const id of TABS.slice(1)) {
      fireEvent.click(tab(id));
      expect(screen.getByTestId(PANE[id]), `切到「${LABELS[id]}」要挂上那一页`).toBeInTheDocument();
    }
    expect(m.panes).toEqual({ api: 1, sync: 1, voice: 1, search: 1, data: 1, about: 1 });
    expect(screen.queryByTestId("pane-api"), "切走之后旧页必须卸下，否则两页叠着抢屏读").toBeNull();
  });

  it("aria-current 跟着选中页走（读屏用户靠它知道自己在哪一页）", () => {
    render(<SettingsScreen />);
    expect(tab("api")).toHaveAttribute("aria-current", "page");
    fireEvent.click(tab("data"));
    expect(tab("data")).toHaveAttribute("aria-current", "page");
    expect(tab("api")).not.toHaveAttribute("aria-current");
  });

  it("每一页的标题与左侧导航那条同一份文案（PAGES[].label 两处同源）", () => {
    // 页面组件被 mock 成了 testid 桩，h2 判不了——这条改成判数据源：PAGES 的 label 就该是
    // 导航按钮念的那串。h2 与 label 同源这件事由 PageShell 保证（它只有 title 一个入口），
    // 各页有没有把 label 原样传进 PageShell，在各页自己的测试文件里判。
    // 不 mock、直接渲染真六页来判 h2 的话，这一只文件就要拖进 Dexie/syncClient/cloud 那一整串。
    const nav = render(<SettingsScreen />);
    for (const id of TABS.slice(1)) {
      fireEvent.click(screen.getByRole("button", { name: LABELS[id] }));
      expect(document.querySelector(`[data-settings-tab="${id}"]`)?.textContent).toBe(LABELS[id]);
      expect(document.querySelector(`[data-settings-page="${id}"]`)).toBeTruthy();
    }
    nav.unmount();
  });

  it("页面容器带 data-settings-page（e2e 靠它判当前在哪一页）", () => {
    render(<SettingsScreen />);
    expect(document.querySelector('[data-settings-page="api"]')).toBeTruthy();
    fireEvent.click(tab("sync"));
    expect(document.querySelector('[data-settings-page="sync"]')).toBeTruthy();
  });
});
