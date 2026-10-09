/**
 * 二期挂点那一扇门的判据（`useCloudCellSync.ts`，文档 §34 口径 ⑩／㉞／㉝③）。
 *
 * 这一只门是产品代码里**唯一**能拿到写腿发射手的地方（名单由
 * `src/cloud/__tests__/cloud-enable-gate.test.ts` 那条静态判据钉住），所以它自己这两格必须有牙：
 *
 * 1. **闸在门里**（⑩／㉞）：云总开关关着时，八个调用点一起喊也不许排上一发。
 *    这一格判在门里而不是判在八个调用点上，是因为调用点拿的是 `scheduleCellPushGated` 这个名字，
 *    静态那条按名字扫的判据扫不到它们——门要是漏闸，全仓就再也没有第二道拦。
 * 2. **换书／关面板立刻补发**（与一期 `useCloudProgressSync` 同一根理由）：等满 8 秒防抖＝那一叠没上云。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const cell = vi.hoisted(() => ({ schedule: vi.fn(), flush: vi.fn(), pull: vi.fn() }));
const auth = vi.hoisted(() => ({ loadCloudConfig: vi.fn() }));
const store = vi.hoisted(() => ({ current: null as string | null }));

vi.mock("@/cloud/cell", () => ({
  scheduleCellPush: cell.schedule,
  flushCellPush: cell.flush,
  pullCloudCells: cell.pull,
}));
vi.mock("@/cloud/auth", () => ({ loadCloudConfig: auth.loadCloudConfig }));
vi.mock("@/stores/novel-store", () => ({
  useNovelStore: (sel: (s: { currentNovel: { id: string } | null }) => unknown) => sel({ currentNovel: store.current ? { id: store.current } : null }),
}));

import { scheduleCellPushGated, useCloudCellSync } from "../useCloudCellSync";

beforeEach(() => {
  vi.clearAllMocks();
  store.current = null;
  auth.loadCloudConfig.mockResolvedValue({ enabled: true });
});

describe("判据 N1｜那扇门自己带闸（⑩／㉞）", () => {
  it("开关关着＝一个字都不排", async () => {
    auth.loadCloudConfig.mockResolvedValueOnce({ enabled: false });
    await scheduleCellPushGated("book-1", "notes");
    expect(cell.schedule).not.toHaveBeenCalled();
  });

  it("开关开着＝按 (这本书, 这一类) 排上防抖", async () => {
    await scheduleCellPushGated("book-1", "summaries");
    expect(cell.schedule).toHaveBeenCalledTimes(1);
    expect(cell.schedule).toHaveBeenCalledWith("book-1", "summaries");
  });

  it("没有这一本书＝连配置都不读（笔记挂到 `undefined` 上会把另一本那叠盖掉）", async () => {
    await scheduleCellPushGated("", "notes");
    expect(auth.loadCloudConfig).not.toHaveBeenCalled();
    expect(cell.schedule).not.toHaveBeenCalled();
  });

  // 这一只手不判"配置读不出怎么办"：`loadCloudConfig` 自己把库的异常吞在里面并回 `enabled:false`
  // （`auth.ts:42-51`），拿 `mockRejectedValue` 演出来的是一支压根不存在的臂，判它＝给不会发生的场景加处理。
});

describe("判据 N2｜换书与关掉面板那两下要立刻补发（不等满 8 秒）", () => {
  it("从 A 换到 B＝把 A 欠的那两叠都发出去，B 不发明信", async () => {
    store.current = "A";
    const hook = renderHook(() => useCloudCellSync());
    store.current = "B";
    await act(async () => { hook.rerender(); });
    expect(cell.flush.mock.calls.map((c) => c[0])).toEqual(["A", "A"]);
    expect(cell.flush.mock.calls.map((c) => c[1])).toEqual(["notes", "summaries"]);
  });

  it("还停在同一本书＝一次都不补发（否则每次重渲染都上公网）", async () => {
    store.current = "A";
    const hook = renderHook(() => useCloudCellSync());
    await act(async () => { hook.rerender(); });
    expect(cell.flush).not.toHaveBeenCalled();
  });

  it("关掉这一面＝把当前这本欠的那两叠发出去（读者可能再也不回来）", async () => {
    store.current = "A";
    const hook = renderHook(() => useCloudCellSync());
    await act(async () => { hook.unmount(); });
    expect(cell.flush).toHaveBeenCalledWith("A", "notes");
    expect(cell.flush).toHaveBeenCalledWith("A", "summaries");
  });
});
