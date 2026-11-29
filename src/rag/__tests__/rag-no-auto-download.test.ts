/**
 * rag-no-auto-download（第八轮 P2 收尾）：用户清过缓存的书，书架自动下载腿不再
 * 悄悄下回来。模块四件事各自有臂：记名/查名/解名、按登录名分格（甲的账不管乙）、
 * collectCachedNovelIds 的两路来源（内存键集 ∪ IDB 行，坏键剔除）。
 * 接线面（书架腿跳过、构建/重导解禁、两个清空入口记名）在各组件的判据里钉。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  markNoAutoDownload,
  isNoAutoDownload,
  clearNoAutoDownload,
  collectCachedNovelIds,
} from "../rag-no-auto-download";
import { useRAGStore } from "@/stores/rag-store";

vi.mock("@/db/database", () => ({
  sharedDB: {
    ragCache: {
      toArray: vi.fn(async () => [{ novelId: "n-idb" }, { novelId: "" }, null, { novelId: "n-mem" }]),
    },
  },
}));

beforeEach(() => {
  localStorage.clear();
  useRAGStore.setState({ cachedKeys: new Set(["n-mem-bge", "n-mem-x", "badkey"]) });
});

describe("rag-no-auto-download", () => {
  it("记名 ⇒ 查名真；解名 ⇒ 查名假", () => {
    expect(isNoAutoDownload("n1")).toBe(false);
    markNoAutoDownload(["n1", "n2"]);
    expect(isNoAutoDownload("n1")).toBe(true);
    expect(isNoAutoDownload("n2")).toBe(true);
    clearNoAutoDownload("n1");
    expect(isNoAutoDownload("n1")).toBe(false);
    expect(isNoAutoDownload("n2"), "只解点名的那一本").toBe(true);
  });

  it("按登录名分格：甲清过的账不许管到乙头上", () => {
    localStorage.setItem("sync-username", "甲");
    markNoAutoDownload(["n1"]);
    expect(isNoAutoDownload("n1")).toBe(true);

    localStorage.setItem("sync-username", "乙");
    expect(isNoAutoDownload("n1"), "乙名下没有甲的记名").toBe(false);

    localStorage.setItem("sync-username", "甲");
    expect(isNoAutoDownload("n1"), "切回甲记名还在").toBe(true);
  });

  it("P3-1：真实 UUID + 含连字符的引擎名 ⇒ 剥出完整 novelId（旧 lastIndexOf 截成半截）", async () => {
    const UUID = "123e4567-e89b-12d3-a456-426614174000";
    const ENGINE = "Xenova/bge-small-zh-v1.5";
    vi.mocked((await import("@/db/database")).sharedDB.ragCache.toArray).mockResolvedValueOnce([]);
    useRAGStore.setState({ cachedKeys: new Set([`${UUID}-${ENGINE}`]), engine: ENGINE });

    expect(await collectCachedNovelIds()).toEqual([UUID]);
  });

  it("collectCachedNovelIds：内存键集 ∪ IDB 行，键尾引擎段剥掉、坏键剔除", async () => {
    const ids = await collectCachedNovelIds();
    expect(ids.sort()).toEqual(["n-idb", "n-mem"]);
  });
});
