/**
 * `SyncPage` 那块「两条腿」的契约（2026-10-16 拆页时从 `ApiSettings.test.tsx` 平移过来）。
 *
 * 换形状的地方：原来那枚「开启离线模式」点下去弹一堵五行字的 confirm 墙，而墙里最要紧的半句
 * （"云端照旧在传"）藏在中间；现在**两行各说各的**，暂停那一下**当场**在下面写一句＋一颗
 * 「连云端一起停」。口径一个字没变（离线只管后端那条腿）——**这些判据不是在放宽，是换形状**。
 *
 * `CloudSettings`（云端书库的开关/地址/钥匙/登录）搬进了同一页，它的行为在
 * `CloudSettings.test.tsx` 里判；这里用桩顶位（SyncPage 挂它一次这件事由
 * `SettingsScreen.test.tsx` 的"每页挂对组件"判）。
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, fireEvent, cleanup } from "@testing-library/react";

const m = vi.hoisted(() => ({
  resetCalls: 0,
  offlineAtReset: null as boolean | null,
  readOffline: null as null | (() => boolean),
}));

vi.mock("../CloudSettings", () => ({ CloudSettings: () => <div data-testid="cloud-settings" /> }));

// 云那枚总开关的保存手：只判这一页有没有「真的去关云」（`enabled: false`），落库不在这里判。
const mockSaveCloudConfig = vi.hoisted(() => vi.fn(async () => undefined));
// 管理块（件一）要的那份配置：这一页的判据不关心它，回一只关着的空配置让那块保持不渲染。
const mockLoadCloudConfig = vi.hoisted(() => vi.fn(async () => ({ baseUrl: "", publishableKey: "", enabled: false })));
vi.mock("@/cloud/auth", () => ({ saveCloudConfig: mockSaveCloudConfig, loadCloudConfig: mockLoadCloudConfig }));

vi.mock("@/sync/sync-client", () => ({
  syncClient: {
    isAutoOffline: false,
    resetAutoOffline: () => {
      m.resetCalls++;
      m.offlineAtReset = m.readOffline ? m.readOffline() : null;
    },
  },
}));

import { SyncPage } from "../pages/SyncPage";
import { useUIStore } from "@/stores/ui-store";
import { useCloudStatusStore } from "@/cloud/status";

/** 云那一格摆成"开着、已登录、通"（那两行与那颗一起停都据此出现） */
const setCloudReady = () => {
  useCloudStatusStore.setState({ gate: "ready", leg: "online", reason: null, lastOkAt: Date.now() - 5_000, pending: 0, failStreak: 0 } as never);
};

beforeEach(() => {
  m.resetCalls = 0;
  m.offlineAtReset = null;
  m.readOffline = () => useUIStore.getState().offlineMode;
  useUIStore.setState({ offlineMode: false });
  useCloudStatusStore.setState({ gate: "loading", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("两条腿那一格（后端 ／ 云）", () => {
  it("「暂停后端同步」不弹 confirm，直接置停；`resetAutoOffline` 恰好一次且**先于**翻档", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SyncPage />);
    fireEvent.click(screen.getByRole("button", { name: "暂停后端同步" }));
    expect(confirm, "现在不再拦一道墙：要说的那句话就写在卡片里").not.toHaveBeenCalled();
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(m.resetCalls).toBe(1);
    // 顺序反了的后果：先翻成离线、再清自动检测，检测那条路会立刻把它拨回去
    expect(m.offlineAtReset, "清理自动检测时，界面还得停在未翻档的那一侧").toBe(false);
  });

  it("「恢复后端同步」也不弹 confirm，直接放行", () => {
    useUIStore.setState({ offlineMode: true });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SyncPage />);
    fireEvent.click(screen.getByRole("button", { name: "恢复后端同步" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(useUIStore.getState().offlineMode).toBe(false);
  });

  it("后端停了、云还开着 ⇒ **当场**写一句点名云端的话 ＋ 那颗「连云端一起停」在", () => {
    useUIStore.setState({ offlineMode: true });
    setCloudReady();
    render(<SyncPage />);
    const hint = document.querySelector("[data-legs-hint]");
    expect(hint, "暂停之后要有那一句实话（把原来埋在 confirm 墙中间的那半句搬到明面上）").toBeTruthy();
    expect(hint?.textContent).toContain("云端");
    expect(screen.getByRole("button", { name: "连云端一起停" })).toBeTruthy();
  });

  it("对照臂：云压根没开 ⇒ 不出现「连云端一起停」（没东西可停）", () => {
    useUIStore.setState({ offlineMode: true });
    useCloudStatusStore.setState({ gate: "off", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 } as never);
    render(<SyncPage />);
    expect(document.querySelector("[data-legs-hint]")).toBeNull();
    expect(screen.queryByRole("button", { name: "连云端一起停" })).toBeNull();
  });

  it("「连云端一起停」＝把云那个总开关关掉（地址与钥匙留着）", async () => {
    useUIStore.setState({ offlineMode: true });
    setCloudReady();
    render(<SyncPage />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "连云端一起停" })); });
    expect(mockSaveCloudConfig).toHaveBeenCalledWith({ enabled: false });
  });

  it("云那一行自己会说状态与原因：故障时写的是云端那句原话", () => {
    useCloudStatusStore.setState({ gate: "ready", leg: "degraded", reason: "key_bad", lastOkAt: null, pending: 0, failStreak: 2 } as never);
    render(<SyncPage />);
    expect(document.querySelector("[data-cloud-leg]")?.textContent).toContain("故障");
    expect(document.querySelector("[data-cloud-leg-detail]")?.textContent).toContain("地址或 key 不对");
  });

  /**
   * 10-11 真浏览器实测：离线模式开着＋云端开着时，导一本书往外发 4 发（含一枚真上传），
   * 跳一章再多 2 发（`POST /cloud/rest/v1/cloud_data`）。这一项只管后端那一条腿，
   * 而卡片曾经写成"什么都不外发"。文案改了，判据立在这里（形状跟着卡片走）。
   */
  it("后端那一行的说明要点名云端这一腿，并且不许说成一切外发都停了", () => {
    useUIStore.setState({ offlineMode: true });
    const { container } = render(<SyncPage />);
    const line = screen.getByText(/^已开启。/);
    expect(line.textContent, "说明里得写出「云端」，不然读者会以为云也停了").toContain("云端");
    expect(container.textContent, "这一屏不许出现「只存本地」那种把云端算进去的说法").not.toMatch(/数据仅保存在本地/);
  });

  it("这一页把「云端书库」那块配置挂上（开关/地址/钥匙/登录都在那一块）", () => {
    render(<SyncPage />);
    expect(screen.getByTestId("cloud-settings")).toBeInTheDocument();
  });
});
