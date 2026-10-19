/**
 * `DataPage` 那块「为旧书补充识别标记」的契约（第五轮块 1；2026-10-16 拆页时从
 * `ApiSettings.test.tsx` 平移过来）。只判**这一页有没有把它挂上、把哪份列表交给它**——
 * 那只手自己的行为（云关也能补、五格各发、原文上云）在 `HashBackfill.test.tsx` 里判。
 * 挂载与内容分开判，红了才分得清是"没挂上"还是"挂上了但坏了"。
 *
 * 拆页后一个新形状要钉住：**这一页自己读 `loadAllNovelMeta`**（旧单页也是这样），
 * 闩（`seenTool`）只在真见过没指纹的书时才落。
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

const m = vi.hoisted(() => ({ hashbackfill: 0, storage: 0, exportPanel: 0 }));

vi.mock("../HashBackfill", () => ({
  HashBackfill: (props: { novels: unknown[] }) => {
    m.hashbackfill++;
    return <div data-hash-tool>{props.novels.length}</div>;
  },
}));
vi.mock("../StorageManager", () => ({
  StorageManager: () => { m.storage++; return <div data-testid="storage-manager" />; },
}));
vi.mock("../ExportPanel", () => ({
  ExportPanel: () => { m.exportPanel++; return <div data-testid="export-panel" />; },
}));

/** 拆页前这一屏不读本机书架；那一块出现之后它读了 ⇒ 整只换成桩，别拖 Dexie 进来 */
vi.mock("@/db/repositories", () => ({ loadAllNovelMeta: vi.fn() }));

import { DataPage } from "../pages/DataPage";
import { loadAllNovelMeta } from "@/db/repositories";
import type { NovelMeta } from "@/parsers/types";

const shelfBook = (over: Partial<NovelMeta>) => ({
  id: "n1", title: "老书", author: "", fileName: "老书.txt", fileFormat: "txt",
  totalChars: 3, chapterCount: 1, createdAt: 1, updatedAt: 2, ...over,
} as NovelMeta);

beforeEach(() => {
  m.hashbackfill = 0; m.storage = 0; m.exportPanel = 0;
  vi.mocked(loadAllNovelMeta).mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("本机数据页的三块", () => {
  it("存储管理与导出备份各挂一次（与云无关的两只手）", () => {
    render(<DataPage />);
    expect(m.storage).toBe(1);
    expect(m.exportPanel).toBe(1);
  });

  it("书架上有没指纹的书 ⇒ 那一块出现，并把本机那份列表交给它", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([shelfBook({})]);
    render(<DataPage />);
    expect(await screen.findByText("为旧书补充识别标记")).toBeInTheDocument();
    expect(m.hashbackfill, "挂的必须是真组件（这一页少了整功能是坏的形状）").toBe(1);
    // 交过去的正是本机那份列表（两处各读一次就会漂，所以列表由这一页读、组件只收）
    await screen.findByText("1");
  });

  it("对照臂：每本都有指纹 ⇒ 那一块压根不出现（新用户不该被多挂一张空卡片）", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([shelfBook({ contentHash: "a".repeat(64) })]);
    render(<DataPage />);
    // 先把异步那一步等落定，再断言"不在"——拿首帧当"没有"是空判（坑：判界面说没说先等任务落定）
    await waitFor(() => expect(vi.mocked(loadAllNovelMeta)).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText("为旧书补充识别标记")).toBeNull();
    expect(m.hashbackfill).toBe(0);
  });

  it("读库失败 ⇒ 三块照常在，指纹卡不出现（这一格是顺手的工具，不许把设置页顶掉）", async () => {
    vi.mocked(loadAllNovelMeta).mockRejectedValue(new Error("库被锁"));
    render(<DataPage />);
    await waitFor(() => expect(vi.mocked(loadAllNovelMeta)).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(m.storage).toBe(1);
    expect(m.exportPanel).toBe(1);
    expect(screen.queryByText("为旧书补充识别标记")).toBeNull();
  });
});
