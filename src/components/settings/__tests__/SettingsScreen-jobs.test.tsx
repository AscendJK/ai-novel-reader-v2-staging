/**
 * 设置页「切分类页」这条缝上的判据：导入/清理由用户点下去就交给浏览器库，
 * 切走不会让它停；`SettingsScreen` 却会把当前页整块卸载（`SettingsScreen.tsx:81-84`）。
 *
 * 各面板自己的行为在 `ExportPanel.test.tsx` / `StorageManager-panel.test.tsx` 里判；
 * 这一只只判**接线**：真的切一次 tab，状态与回执穿得过那次卸载与重挂载。
 * 其余五页与这一页里另外两块（存储管理、补指纹）换桩——它们与这条缝无关。
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";

const H = vi.hoisted(() => ({ importFromJSON: vi.fn(), loadAllNovelMeta: vi.fn() }));

vi.mock("../pages/ApiPage", () => ({ ApiPage: () => <div data-testid="pane-api" /> }));
vi.mock("../pages/SyncPage", () => ({ SyncPage: () => null }));
vi.mock("../pages/VoicePage", () => ({ VoicePage: () => null }));
vi.mock("../pages/SearchPage", () => ({ SearchPage: () => null }));
vi.mock("../pages/AboutPage", () => ({ AboutPage: () => null }));
vi.mock("../StorageManager", () => ({ StorageManager: () => <div data-testid="storage" /> }));
vi.mock("../HashBackfill", () => ({ HashBackfill: () => null }));
vi.mock("@/db/repositories", () => ({ loadAllNovelMeta: H.loadAllNovelMeta }));
vi.mock("@/lib/export", () => ({
  exportNovelAsJSON: vi.fn(),
  exportNovelAsTXT: vi.fn(),
  exportAllAsJSON: vi.fn(),
  importFromJSON: H.importFromJSON,
}));

import { SettingsScreen } from "../SettingsScreen";
import { __resetSettingsJobs } from "@/stores/settings-jobs-store";

const okResult = {
  novels: 1, chapters: 2, summaries: 0, notes: 0, maps: 0, graphs: 0,
  ignoredSettings: 0, failedSettings: 0, skippedNewer: 0,
};

const tab = (label: string) => screen.getByRole("button", { name: label });
const pickFile = () => {
  const input = screen.getByLabelText("选择备份文件") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [new File(["{}"], "backup.json")], configurable: true });
  fireEvent.change(input);
};

function gateImport() {
  let release = () => {};
  H.importFromJSON.mockImplementation(() => new Promise((resolve) => {
    release = () => resolve(okResult);
  }));
  return () => release();
}

beforeEach(() => {
  __resetSettingsJobs();
  H.importFromJSON.mockReset();
  H.loadAllNovelMeta.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("切分类页再切回来", () => {
  it("导入途中切到「API 配置」再回来：还是「导入中...」且按住——回来那次不会重开一遍", async () => {
    const release = gateImport();
    render(<SettingsScreen />);
    fireEvent.click(tab("本机数据"));
    pickFile();
    expect(screen.getByRole("button", { name: /导入中/ })).toBeDisabled();

    fireEvent.click(tab("API 配置"));
    expect(screen.queryByLabelText("选择备份文件"), "切走之后本机数据那一页必须真卸下").toBeNull();
    fireEvent.click(tab("本机数据"));

    expect(screen.getByRole("button", { name: /导入中/ }), "回来仍要认出那趟还在跑").toBeDisabled();
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByText(/导入成功：1 本小说/)).toBeTruthy());
    expect(H.importFromJSON).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /选择文件/ })).not.toBeDisabled();
  });

  it("跑完时人已经切走：回来后回执还在（这次导入真做过）", async () => {
    const release = gateImport();
    render(<SettingsScreen />);
    fireEvent.click(tab("本机数据"));
    pickFile();
    fireEvent.click(tab("API 配置"));
    await act(async () => { release(); });

    fireEvent.click(tab("本机数据"));
    expect(screen.getByText(/导入成功：1 本小说/)).toBeTruthy();
    // 重挂载那一份自己要读一次书架：等它落地，别把异步 setState 留到用例外面（act 警告）
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByRole("button", { name: /选择文件/ })).not.toBeDisabled();
  });
});
