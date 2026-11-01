// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

// 这些模块在 import 期会拉起 embedding/下载逻辑，测试里全部换成空壳
vi.mock("@/rag/model-loader", () => ({
  ALL_ENGINES: [],
  downloadModel: vi.fn(),
  getMirrorOptions: () => [],
}));
vi.mock("@/rag/index", () => ({ clearCache: vi.fn() }));
vi.mock("@/rag/rag-cache-utils", () => ({ updateRagCacheSize: vi.fn(), ragCacheRowCount: vi.fn(async () => 0) }));

// 跨标签通知必须走共享 broadcast 单例：mock 掉它并捕获订阅，用来抓"又手写一个
// BroadcastChannel"的回归（R-75 的病因就是收发两端通道名/载荷格式都不一致）
const subscriptions = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@/lib/broadcast", () => ({
  broadcast: {
    on: (type: string, handler: () => void) => {
      subscriptions.set(type, handler);
      return () => { subscriptions.delete(type); };
    },
    send: vi.fn(),
    close: vi.fn(),
  },
}));

import { RAGSettings } from "@/components/settings/RAGSettings";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";

function setMobile(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  // 口径修正（2026-09-22 地板重算时量出来的）：**RAGSettings 不按 JS 断点分支**——以前那套
  // `useMediaQuery("(max-width: 767px)")` 早就不在这只组件里了，而那只 hook 全仓零引用、
  // 已随本次清理删掉（`src/hooks/useMediaQuery.ts`）。所以这条用例的"手机宽度"那一半
  // **没有判别力**（改宽度不改 DOM）：留这段 helper 只是让 jsdom 里的 matchMedia 有确定行为。
  // 真要钉"自检入口在手机上摸得到"，那属于窄屏浏览器层（G 组）的活。
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = max ? width <= Number(max) : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
  window.dispatchEvent(new Event("resize"));
}

describe("RAGSettings 的调试模式入口", () => {
  beforeEach(() => {
    subscriptions.clear();
    vi.stubGlobal("BroadcastChannel", class {
      onmessage: ((e: MessageEvent) => void) | null = null;
      postMessage() {}
      close() {}
    });
    useUIStore.setState({ debugMode: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("手机宽度下也渲染调试模式开关（自检入口在手机上必须能打开）", () => {
    setMobile(390);
    render(<RAGSettings />);
    const toggle = screen.getByRole("button", { name: "已关闭" });
    fireEvent.click(toggle);
    expect(useUIStore.getState().debugMode).toBe(true);
    setMobile(1280);
  });

  it("通过共享 broadcast 订阅“模型下载完成”，另一标签下载后本页刷新", () => {
    useRAGStore.setState({ downloadedModels: new Set(["Xenova/bge-small-zh-v1.5"]) });
    const before = useRAGStore.getState().downloadedModels;

    render(<RAGSettings />);

    const notify = subscriptions.get("model-download-complete");
    expect(notify).toBeTypeOf("function"); // 收发不同通道/比字符串的那个 bug 会红在这里
    notify!();

    const after = useRAGStore.getState().downloadedModels;
    expect(after).not.toBe(before); // 换了引用才会触发重渲染，内容仍来自原集合
    expect([...after]).toEqual([...before]);
  });
});

describe("「当前」那枚徽章的主色从哪儿来", () => {
  it("引擎列表里那枚「当前」：主色来自 Badge 的 default 底，不靠调用点再手写一份", () => {
    // 与 ApiSettings 同一格冗余（`RAGSettings.tsx` 的 `<Badge className="text-xs bg-primary">`）。
    // 删掉之前先记下：base 的 bg-primary 被这一份盖着，摘 base 那一刀在这两处 0 红。
    useRAGStore.setState({ engine: "tfidf" });
    render(<RAGSettings />);
    const cls = (screen.getByText("当前") as HTMLElement).className.split(/\s+/);
    expect(cls).toContain("bg-primary");
    expect(cls).toContain("text-xs");
  });
});

// 第七轮 P2：clearCache 对全站清空分支吞异常＋无条件把占用清成 0——旧形状按钮
// 未 await、失败静默、进度条说假话（StorageManager 同族已修，这只没修）
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));

// 第八轮 P2 收尾：清空入口要把「当时有缓存的书」记名（自动下载从此跳过）
const nodl = vi.hoisted(() => ({
  collect: vi.fn(async () => ["n1", "n2"]),
  mark: vi.fn(),
}));
vi.mock("@/rag/rag-no-auto-download", () => ({
  collectCachedNovelIds: nodl.collect,
  markNoAutoDownload: nodl.mark,
  isNoAutoDownload: () => false,
  clearNoAutoDownload: vi.fn(),
}));

describe("清除全部缓存的回执真话（P2）", () => {
  it("清库没清干净（行还在）⇒ toast 当场说，不许装成功", async () => {
    vi.stubGlobal("confirm", () => true);
    const { clearCache } = await import("@/rag/index");
    const { ragCacheRowCount } = await import("@/rag/rag-cache-utils");
    const { showToast } = await import("@/lib/toast-store");
    vi.mocked(clearCache).mockResolvedValue(undefined);
    vi.mocked(ragCacheRowCount).mockResolvedValue(3);

    render(<RAGSettings />);
    fireEvent.click(screen.getByRole("button", { name: "清除全部缓存" }));
    await waitFor(() => {
      expect(showToast, "还剩 3 行必须说出来").toHaveBeenCalledWith(expect.stringContaining("还剩 3 行"), "warn");
    });
    vi.unstubAllGlobals();
  });

  it("清除全部＝记名：collect 出来的书要被 mark，且 collect 在清库之前（键集要清前的）", async () => {
    vi.stubGlobal("confirm", () => true);
    const { clearCache } = await import("@/rag/index");
    const { ragCacheRowCount } = await import("@/rag/rag-cache-utils");
    const { showToast } = await import("@/lib/toast-store");
    vi.mocked(clearCache).mockClear().mockResolvedValue(undefined);
    vi.mocked(ragCacheRowCount).mockResolvedValue(0);
    nodl.collect.mockClear().mockResolvedValue(["n1", "n2"]);
    nodl.mark.mockClear();

    render(<RAGSettings />);
    fireEvent.click(screen.getByRole("button", { name: "清除全部缓存" }));
    await waitFor(() => expect(nodl.mark, "清出来的书要被记名").toHaveBeenCalledWith(["n1", "n2"]));
    expect(
      nodl.collect.mock.invocationCallOrder[0],
      "collect 必须在 clearCache 之前——键集是「清之前还有缓存的书」",
    ).toBeLessThan(vi.mocked(clearCache).mock.invocationCallOrder[0]);
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.stringContaining("不会再被自动下载"),
        expect.anything(),
      );
    });
    vi.unstubAllGlobals();
  });
});
