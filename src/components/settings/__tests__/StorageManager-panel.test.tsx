/**
 * `StorageManager` 面板本体的直接判据（地板第 1 档·存储管理那一屏，277 行）
 *
 * 这一屏管的是"用户敢不敢点清理"：数字要准、口径要一致、点下去删了什么要说得出口。
 * 最贵的几处都在这里：
 * 1) **回执的归属**（`:94-96`）：动作自己报得出数量就用它那句，报不出才回落到「清理完成」。
 *    反过来（通用文案无条件覆盖）会把"清理残留"的 `已清理 N 个残留文件` 永远盖掉——真踩过。
 * 2) **三条清理腿不许串**（`:186-190`）：`rag-index` / `tts-cache` / `embedding-models` 各按
 *    `cat.id` 分岔；串了的后果是"点清索引，把 380MB 语音模型删了"。
 * 3) **TTS 那一腿的顺序与吞异常**（`:100-107`）：先停正在读的音、再删缓存、再释放内存里的 worker；
 *    manager 取不到（返回 null / 取的时候抛错）和 worker 释放失败都要**吃掉异常继续往下走**。
 * 4) **进度条的三档与封顶**（`:146-152`）：>95 红、>80 黄、否则主色；宽度封顶 100%；
 *    `quota === 0` 时占比取 0——不然除零会把 `NaN%` 写进 style。
 * 5) **busy 那一闸**（`:196`）：任何一发在跑时**所有**清理入口一起 disable（不只当前那枚），
 *    否则点第二发会并发删两类。**2026-10-22 审计 11**：`busyAction` 与回执已搬到模块级
 *    （`@/stores/settings-jobs-store`）——设置页切分类会整块卸载，状态留在组件里就丢了；
 *    另外"在飞→空闲"那一跳要由**活着的**这一份重新统计（`StorageManager.tsx:71-78`）。
 *
 * ## 本档刻意没判的四格（别让"这只有测试了"盖住）
 * ① 初始加载 effect 里的 `cancelled`（`:63`）判不到：卸载后组件不存在，"没有再 setState"
 *    在这一层没有可观察后果（React 18 也不告警）。
 * ② `formatBytes` 的进制与小数位归 `storage-stats` 自己那档判，这里只判"面板把哪个字节数交给它"。
 * ③ `refresh()` 失败那条腿不判：它现在自己 catch 住只 warn（失败时停在旧数字上、不顶掉回执），
 *    没有用户可见的出口可判。
 * ④ `CATEGORY_ICONS[未知 id]` 取到 undefined 就渲染空图标——没有可观察判断，不锁。
 *
 * **模块级状态**：任务状态在一个文件里跨用例活着，`beforeEach` 里的 `__resetSettingsJobs()`
 * 不是摆设——少了它，上一条用例的回执会漏进下一条。
 *
 * ## 变异台账见文件末尾
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, cleanup, within } from "@testing-library/react";
import { __resetSettingsJobs } from "@/stores/settings-jobs-store";
import type { StorageBreakdown, StorageCategory } from "@/lib/storage-stats";

// ---------------------------------------------------------------- 依赖桩
const H = vi.hoisted(() => ({
  breakdown: null as unknown,
  /** 非空时逐发取用（判「切回来之后才跑完」那一格：挂载与刷新各读到不同快照） */
  breakdownQueue: [] as unknown[],
  breakdownErr: null as Error | null,
  /** 非 null 时 getStorageBreakdown 挂在这只 promise 上（判「并发拿」用） */
  bdGate: null as Promise<void> | null,
  modelInfo: { modelFiles: new Map<string, { count: number; bytes: number }>(), orphanCount: 0, orphanBytes: 0 },
  downloaded: [] as string[],
  calls: [] as string[],
  /** TTS manager 三档：正常 / 没有活跃 manager / 取的时候抛错 */
  managerMode: "ok" as "ok" | "null" | "throw",
  orphan: 0,
  orphanErr: null as unknown,
  orphanGate: null as Promise<void> | null,
  delGate: null as Promise<void> | null,
  allGate: null as Promise<void> | null,
  confirmReturn: true,
  /** RAG 清理那一腿：清库失败 / 清完还能数到的行数 */
  ragErr: null as unknown,
  ragRows: 0,
}));

const stats = vi.hoisted(() => ({ breakdownCalls: 0, formatCalls: 0 }));

vi.mock("@/lib/storage-stats", async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import("@/lib/storage-stats");
  return {
    ...mod,
    getStorageBreakdown: async () => {
      stats.breakdownCalls += 1;
      if (H.bdGate) await H.bdGate;
      if (H.breakdownErr) throw H.breakdownErr;
      if (H.breakdownQueue.length > 0) return H.breakdownQueue.shift() as StorageBreakdown;
      return H.breakdown as StorageBreakdown;
    },
    formatBytes: (n: number) => {
      stats.formatCalls += 1;
      return mod.formatBytes(n);
    },
  };
});

vi.mock("@/rag/index", () => ({
  clearCache: vi.fn(() => {
    if (H.ragErr) return Promise.reject(H.ragErr);
    H.calls.push("rag");
  }),
}));
vi.mock("@/rag/rag-cache-utils", () => ({
  updateRagCacheSize: vi.fn(async () => { H.calls.push("rag-size"); }),
  ragCacheRowCount: vi.fn(async () => { H.calls.push("rag-rows"); return H.ragRows; }),
}));
// 第八轮复审补接（3f2e25b 漏网）：RAG 全量清空要按书记名，自动下载腿才不会把缓存填回来
const nodl = vi.hoisted(() => ({
  collect: vi.fn(async () => ["n1", "n2"]),
  mark: vi.fn(),
}));
vi.mock("@/rag/rag-no-auto-download", () => ({
  collectCachedNovelIds: nodl.collect,
  markNoAutoDownload: nodl.mark,
}));
vi.mock("@/tts/tts-cache", () => ({
  clearCache: vi.fn(async () => { H.calls.push("tts"); }),
  cleanupOrphanFiles: vi.fn(async () => {
    if (H.orphanGate) await H.orphanGate;
    if (H.orphanErr) throw H.orphanErr;
    return H.orphan;
  }),
}));
vi.mock("@/rag/model-loader", () => ({
  clearAllModelCache: vi.fn(async () => {
    if (H.allGate) await H.allGate;
    H.calls.push("models-all");
  }),
  deleteModelCache: vi.fn(async (key: string) => {
    if (H.delGate) await H.delGate;
    H.calls.push(`models-one:${key}`);
    return 1;
  }),
  getTransformersCacheInfo: vi.fn(async () => H.modelInfo),
}));
vi.mock("@/stores/rag-store", () => ({
  useRAGStore: (sel: (s: { downloadedModels: Set<string> }) => unknown) =>
    sel({ downloadedModels: new Set(H.downloaded) }),
}));
vi.mock("@/tts/tts-manager", () => ({
  getActiveTTSManager: vi.fn(() => {
    if (H.managerMode === "throw") throw new Error("引擎模块还没初始化");
    if (H.managerMode === "null") return null;
    return { stop: () => { H.calls.push("stop"); } };
  }),
}));
vi.mock("@/tts/zipvoice-engine", () => ({
  resetWorker: vi.fn(() => { H.calls.push("worker"); }),
}));

const cat = (over: Partial<StorageCategory>): StorageCategory => ({
  id: "user-data",
  label: "小说数据",
  description: "书架与章节正文",
  bytes: 1024,
  cleanable: false,
  ...over,
});

const bd = (over: Partial<StorageBreakdown> = {}): StorageBreakdown => ({
  support: true,
  usage: 1000,
  quota: 10000,
  elapsed: 12,
  categories: [
    cat({}),
    cat({ id: "rag-index", label: "RAG 索引缓存", description: "语义检索索引", bytes: 2048, cleanable: true }),
    cat({ id: "tts-cache", label: "TTS 语音模型", description: "离线朗读模型", bytes: 4096, cleanable: true }),
    cat({ id: "embedding-models", label: "嵌入模型", description: "模型文件", bytes: 8192, cleanable: true }),
    cat({ id: "config", label: "配置与设置", description: "阅读进度、API 配置", bytes: 512 }),
  ],
  ...over,
});

/** 分类行：label 那个 <p> 往上最近的带边框圆角容器就是这一行 */
const row = (label: string) => screen.getByText(label).closest("div.rounded-lg") as HTMLElement;
const cleanBtn = (label: string) => within(row(label)).getByRole("button", { name: "清理" });
/** 模型行：key 那个 <p> 的父级是内层 flex，再往上一级才是整行（删除按钮在行尾） */
const modelRow = (key: string) =>
  within(screen.getByText(key).parentElement!.parentElement as HTMLElement);
const bar = () => document.querySelector("div.w-full.h-2 > div") as HTMLElement | null;
const spin = (root: HTMLElement) => root.querySelector("svg.animate-spin");

/** 等初始加载那几只 Promise 落地（含动态 import 与 setState） */
async function settled() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  const { StorageManager } = await import("../StorageManager");
  return render(<StorageManager />);
}

beforeEach(async () => {
  // 模块级任务状态在一个文件里跨用例活着，不清就会串（同 `__resetTTSSettingsCache`）
  __resetSettingsJobs();
  // 模块桩在整个文件里只造一次，计数不清零会跨测试累加（踩过：1 次读成 3 次）
  const ml = await import("@/rag/model-loader");
  const z = await import("@/tts/zipvoice-engine");
  vi.mocked(ml.getTransformersCacheInfo).mockClear();
  vi.mocked(z.resetWorker).mockClear();
  stats.breakdownCalls = 0;
  stats.formatCalls = 0;
  H.breakdown = bd();
  H.breakdownQueue = [];
  H.breakdownErr = null;
  H.bdGate = null;
  H.modelInfo = { modelFiles: new Map([["bge-m3", { count: 4, bytes: 5000 }]]), orphanCount: 0, orphanBytes: 0 };
  H.downloaded = [];
  H.calls = [];
  H.managerMode = "ok";
  H.orphan = 0;
  H.orphanErr = null;
  H.orphanGate = null;
  H.delGate = null;
  H.allGate = null;
  H.confirmReturn = true;
  H.ragErr = null;
  H.ragRows = 0;
  nodl.collect.mockClear().mockResolvedValue(["n1", "n2"]);
  nodl.mark.mockClear();
  vi.spyOn(window, "confirm").mockImplementation(() => H.confirmReturn);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ================================================================ 加载与刷新
describe("初始加载：转圈、并发拿数、失败也要把转圈停下来", () => {
  it("首帧在统计中（数字没回来之前不摆空的分类行）", async () => {
    const { unmount } = await mount();
    expect(screen.getByText("正在统计存储占用...")).toBeTruthy();
    expect(screen.queryByText("RAG 索引缓存")).toBeNull();
    unmount();
  });

  it("拿数回来：分类行按 breakdown 画，转圈消失", async () => {
    await mount();
    await settled();
    expect(screen.getByText("RAG 索引缓存")).toBeTruthy();
    expect(screen.queryByText("正在统计存储占用...")).toBeNull();
  });

  it("占用与模型信息并发拿（排队等的话，第一只 DB 卡住整屏就黑着）", async () => {
    let release = () => {};
    H.bdGate = new Promise<void>((r) => { release = r; });
    const ml = await import("@/rag/model-loader");
    await mount();
    await settled();
    // 占用那一发还挂着，模型信息已经拿过了 →  Promise.all，不是先后 await
    expect(vi.mocked(ml.getTransformersCacheInfo)).toHaveBeenCalledTimes(1);
    expect(screen.getByText("正在统计存储占用...")).toBeTruthy();
    await act(async () => { release(); });
    H.bdGate = null;
  });

  it("统计失败：转圈停下、不画半截明细，也不把异常抛上屏", async () => {
    H.breakdownErr = new Error("配额 API 不可用");
    await mount();
    await settled();
    expect(screen.queryByText("正在统计存储占用...")).toBeNull();
    expect(screen.queryByText("RAG 索引缓存")).toBeNull();
  });

  it("刷新：两只各再拿一发；拿数期间按钮按住、明细不闪回转圈", async () => {
    await mount();
    await settled();
    const btn = screen.getByRole<HTMLButtonElement>("button", { name: /刷新/ });
    fireEvent.click(btn);
    expect(btn.disabled).toBe(true);
    expect(spin(btn)).toBeTruthy();
    // loading=true 但已有数字：不许把明细换成转圈（闪一下像数据没了）
    expect(screen.getByText("RAG 索引缓存")).toBeTruthy();
    expect(screen.queryByText("正在统计存储占用...")).toBeNull();
    await settled();
    expect(btn.disabled).toBe(false);
    expect(spin(btn)).toBeNull();
    expect(stats.breakdownCalls).toBe(2);
    const ml = await import("@/rag/model-loader");
    expect(vi.mocked(ml.getTransformersCacheInfo)).toHaveBeenCalledTimes(2);
  });
});

// ================================================================ 总览与进度条
describe("总览那一块：support 闸门、三档颜色、封顶、除零", () => {
  it("support 为假时整块不画（拿不到配额就别装成拿得到）", async () => {
    H.breakdown = bd({ support: false });
    await mount();
    await settled();
    expect(screen.queryByText(/浏览器存储用量/)).toBeNull();
    expect(bar()).toBeNull();
  });

  it("用量与配额都过 formatBytes（面板自己不做单位换算）", async () => {
    H.breakdown = bd({ usage: 1024, quota: 10240 });
    await mount();
    await settled();
    const line = screen.getByText(/浏览器存储用量/).parentElement as HTMLElement;
    // 顺序也要判：只查两个字符串在不在，用量与配额互换照样绿（K12 就是这样漏掉的）
    expect(line.textContent).toMatch(/1\.0 KB \/ 10\.0 KB/);
  });

  it("进度条宽度就是占比，颜色三档各判一次", async () => {
    H.breakdown = bd({ usage: 5000, quota: 10000 });
    const r1 = await mount();
    await settled();
    expect(bar()!.style.width).toBe("50%");
    expect(bar()!.className).toContain("bg-primary");
    r1.unmount();
    cleanup();

    H.breakdown = bd({ usage: 8500, quota: 10000 });
    const r2 = await mount();
    await settled();
    expect(r2.container.querySelector("div.w-full.h-2 > div")!.className).toContain("bg-amber-500");
    r2.unmount();
    cleanup();

    H.breakdown = bd({ usage: 9600, quota: 10000 });
    await mount();
    await settled();
    expect(bar()!.className).toContain("bg-destructive");
  });

  it("阈值边界：80% 还是主色、95% 还是黄色（> 不是 >=）", async () => {
    H.breakdown = bd({ usage: 8000, quota: 10000 });
    const r1 = await mount();
    await settled();
    expect(bar()!.className).toContain("bg-primary");
    r1.unmount();
    cleanup();

    H.breakdown = bd({ usage: 9500, quota: 10000 });
    await mount();
    await settled();
    expect(bar()!.className).toContain("bg-amber-500");
  });

  it("用量超过配额：宽度封顶 100%（不许把 >100% 写进 style）", async () => {
    H.breakdown = bd({ usage: 30000, quota: 10000 });
    await mount();
    await settled();
    expect(bar()!.style.width).toBe("100%");
  });

  it("配额为 0：占比取 0，不把 NaN% 上屏", async () => {
    H.breakdown = bd({ usage: 500, quota: 0 });
    await mount();
    await settled();
    expect(bar()!.style.width).toBe("0%");
    expect(bar()!.style.width).not.toContain("NaN");
  });
});

// ================================================================ 分类行
describe("分类行：明细怎么拼、只有可清理的才给出口", () => {
  it("每类一行：label、字节数、说明三件齐", async () => {
    await mount();
    await settled();
    expect(row("RAG 索引缓存").textContent).toContain("语义检索索引");
    expect(within(row("RAG 索引缓存")).getByText("2.0 KB").tagName).toBe("SPAN");
  });

  it("cleanable 为假不画清理出口（小说数据与配置不是这里能删的东西）", async () => {
    await mount();
    await settled();
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" })).toHaveLength(3);
    expect(within(row("小说数据")).queryByRole("button", { name: "清理" })).toBeNull();
    expect(within(row("配置与设置")).queryByRole("button", { name: "清理" })).toBeNull();
  });

  it("有 detail 就带括号，没有就不画空括号", async () => {
    H.breakdown = bd({
      categories: [cat({ id: "rag-index", label: "带明细的一类", description: "向量索引", detail: "3 本书", cleanable: true })],
    });
    const r1 = await mount();
    await settled();
    expect(screen.getByText("向量索引（3 本书）")).toBeTruthy();
    r1.unmount();
    cleanup();

    H.breakdown = bd({ categories: [cat({ id: "rag-index", label: "没明细的一类", description: "向量索引" })] });
    await mount();
    await settled();
    expect(screen.getByText("向量索引")).toBeTruthy();
    expect(screen.queryByText("（）")).toBeNull();
  });
});

// ================================================================ 三条清理腿
describe("三条清理腿各删各的：确认、分岔、顺序、并发闸", () => {
  it("点清理先问确认，取消就一个字节都不动", async () => {
    H.confirmReturn = false;
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(H.calls).toEqual([]);
    expect(screen.queryByText(/清理完成/)).toBeNull();
  });

  it("确认文案说的是这一腿的后果", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    const text = String(vi.mocked(window.confirm).mock.calls[0][0]);
    expect(text).toContain("重新构建索引");
    expect(text).toContain("不影响小说正文");
  });

  it("rag-index 那一腿：等清库落地、数一遍没剩行、再重算大小；不碰 TTS 与模型", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(H.calls).toEqual(["rag", "rag-rows", "rag-size"]);
    expect(H.calls).not.toContain("tts");
    expect(H.calls).not.toContain("models-all");
  });

  it("tts-cache 那一腿按顺序：先停正在读的音、再删缓存、再释放 worker", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("TTS 语音模型"));
    await settled();
    expect(H.calls).toEqual(["stop", "tts", "worker"]);
    // 这一腿的确认文案要说清"谁不受影响、要重下多少"——删 380MB 不能只说"确认清理"
    const text = String(vi.mocked(window.confirm).mock.calls[0][0]);
    expect(text).toContain("380MB");
    expect(text).toContain("服务端推理");
    expect(text).toContain("重新下载");
  });

  it("没有活跃 manager 也照删（不是正在朗读就不该拦住的）", async () => {
    H.managerMode = "null";
    await mount();
    await settled();
    fireEvent.click(cleanBtn("TTS 语音模型"));
    await settled();
    expect(H.calls).toEqual(["tts", "worker"]);
  });

  it("取 manager 时抛错也照删（异常不许把这一腿截断）", async () => {
    H.managerMode = "throw";
    await mount();
    await settled();
    fireEvent.click(cleanBtn("TTS 语音模型"));
    await settled();
    expect(H.calls).toEqual(["tts", "worker"]);
    expect(screen.getByText(/清理完成/)).toBeTruthy();
  });

  it("worker 释放失败也照删，回执仍算成功", async () => {
    const z = await import("@/tts/zipvoice-engine");
    vi.mocked(z.resetWorker).mockImplementationOnce(() => { throw new Error("模型没加载"); });
    await mount();
    await settled();
    fireEvent.click(cleanBtn("TTS 语音模型"));
    await settled();
    expect(H.calls).toContain("tts");
    expect(H.calls).not.toContain("worker");
    expect(screen.getByText("清理完成")).toBeTruthy();
  });

  it("embedding-models 那一腿删的是整类缓存（与这一行报的字节数同一口径）", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("嵌入模型"));
    await settled();
    expect(H.calls).toEqual(["models-all"]);
    expect(H.calls).not.toContain("rag");
    const text = String(vi.mocked(window.confirm).mock.calls[0][0]);
    expect(text).toContain("嵌入模型");
    expect(text).toContain("不影响小说正文");
  });

  it("任何一发在跑时所有清理入口一起按住，且只有跑的那一发出转圈", async () => {
    let release = () => {};
    H.orphanGate = new Promise<void>((r) => { release = r; });
    await mount();
    await settled();
    const btns = screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" });
    expect(btns).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }).every((b) => b.disabled)).toBe(true);
    expect(spin(row("嵌入模型"))).toBeNull();
    expect(spin(screen.getByText("TTS 残留文件清理").closest("div.rounded-lg") as HTMLElement)).toBeTruthy();
    await act(async () => { release(); });
    H.orphanGate = null;
    await settled();
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }).every((b) => !b.disabled)).toBe(true);
  });

  it("跑的那一枚出转圈，别只变灰（三处 spinner 各按自己的 busyAction）", async () => {
    let release = () => {};
    H.allGate = new Promise<void>((r) => { release = r; });
    await mount();
    await settled();
    fireEvent.click(cleanBtn("嵌入模型"));
    await act(async () => { await Promise.resolve(); });
    expect(spin(row("嵌入模型"))).toBeTruthy();
    expect(spin(row("RAG 索引缓存"))).toBeNull();
    expect(spin(row("TTS 语音模型"))).toBeNull();
    expect(spin(screen.getByText("TTS 残留文件清理").closest("div.rounded-lg") as HTMLElement)).toBeNull();
    await act(async () => { release(); });
    H.allGate = null;
    await settled();
    expect(spin(row("嵌入模型"))).toBeNull();
  });

  it("跑完要重新统计一次（不然屏上还留着删掉之前的字节数）", async () => {
    await mount();
    await settled();
    const before = stats.breakdownCalls;
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    await settled();
    expect(stats.breakdownCalls).toBe(before + 1);
    expect(stats.breakdownCalls).toBe(2);
  });

  it("每一腿的 busyAction 用自己的名字（单只模型那一行不算分类行的忙）", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("TTS 语音模型"));
    await settled();
    expect(spin(row("TTS 语音模型"))).toBeNull();
    expect(spin(row("RAG 索引缓存"))).toBeNull();
  });
});

// ================================================================ 回执口径
describe("回执：谁有信息谁说话", () => {
  it("动作报得出数量就用它那句（通用文案不许盖掉）", async () => {
    H.orphan = 3;
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getByText("已清理 3 个残留文件")).toBeTruthy();
    expect(screen.queryByText("清理完成")).toBeNull();
    // 这一发只删孤儿，确认框要许下"必需文件不动"
    expect(String(vi.mocked(window.confirm).mock.calls[0][0])).toContain("必需清单");
  });

  it("一个孤儿都没有也要回话，不许静默", async () => {
    H.orphan = 0;
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getByText("没有发现残留文件")).toBeTruthy();
  });

  it("动作报不出（返回 void）才回落到通用文案「清理完成」", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(screen.getByText("清理完成")).toBeTruthy();
  });

  it("失败要说「清理失败：原因」，并且不画成功样", async () => {
    H.orphanErr = new Error("存储被别的标签页锁住");
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    const p = screen.getByText(/清理失败/);
    expect(p.textContent).toContain("存储被别的标签页锁住");
    expect(p.className).toContain("text-destructive");
    expect(p.className).not.toContain("text-green-600");
  });

  it("抛的不是 Error 也要把原因说出口（String 兜底，不许只剩「清理失败：」）", async () => {
    H.orphanErr = "磁盘只读";
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getByText(/清理失败/).textContent).toBe("清理失败：磁盘只读");
  });

  it("失败之后所有入口要放开（不然整屏出口永久按住）", async () => {
    H.orphanErr = new Error("炸了");
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }).every((b) => !b.disabled)).toBe(true);
  });

  it("下一次动作开始时清掉上一条回执（在飞的那一发不许顶着旧数字）", async () => {
    H.orphan = 2;
    await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await settled();
    expect(screen.getByText("已清理 2 个残留文件")).toBeTruthy();

    let release = () => {};
    H.orphanGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await act(async () => { await Promise.resolve(); });
    // 这一发还没跑完：旧那句还在的话读者会以为"已经删完 2 个"
    expect(screen.queryByText(/已清理/)).toBeNull();
    await act(async () => { release(); });
    H.orphanGate = null;
    await settled();
    expect(screen.getAllByText("已清理 2 个残留文件")).toHaveLength(1);
  });
});

// ================================================================ 底层失败不许报成成功
describe("清理腿底层失败：不许报成「清理完成」", () => {
  it("索引缓存清完还剩行 ⇒ 清理失败，并说清还剩几条", async () => {
    H.ragRows = 3;
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    const p = screen.getByText(/清理失败/);
    expect(p.textContent).toContain("还剩 3 条");
    expect(screen.queryByText("清理完成"), "库里还有索引却说清理完成＝用户以为空间释放了").toBeNull();
    expect(p.className).toContain("text-destructive");
  });

  it("清索引那一发直接抛 ⇒ 要上屏（以前没 await，异常成了没人接的 Promise）", async () => {
    H.ragErr = new Error("数据库被锁住");
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(screen.getByText(/清理失败/).textContent).toContain("数据库被锁住");
    expect(screen.queryByText("清理完成")).toBeNull();
  });

  it("清干净（0 行）才轮到重算大小、报「清理完成」", async () => {
    H.ragRows = 0;
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(screen.getByText("清理完成")).toBeTruthy();
    expect(H.calls).toEqual(["rag", "rag-rows", "rag-size"]);
  });
});

// ================================================================ RAG 清空的按书记名
// 第八轮复审补接：3f2e25b 只给 RAGSettings 接了记名，StorageManager 只改了确认框文案——
// 「这些书也不会再被自动下载回来」从这只入口说出去，行为却没跟上。这三条臂把话和事钉齐。
describe("RAG 清空的按书记名：确认框许的愿要真做得到", () => {
  it("清干净＝记名：collect 在清库之前拿键集，mark 在行数判定之后拿同一份清单", async () => {
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    const ragMod = await import("@/rag/index");
    const rowsFn = await import("@/rag/rag-cache-utils");
    expect(nodl.mark, "清出来的书要被记名，不然书架腿把缓存原样填回").toHaveBeenCalledWith(["n1", "n2"]);
    // invocationCallOrder 是全文件单调计数：前面用例早已动过 clearCache/ragCacheRowCount，
    // 这里必须各取**末次**（本用例这一发）来比，取 [0] 会比到上一用例的旧次序
    const collectAt = nodl.collect.mock.invocationCallOrder.at(-1)!;
    const clearAt = vi.mocked(ragMod.clearCache).mock.invocationCallOrder.at(-1)!;
    const rowsAt = vi.mocked(rowsFn.ragCacheRowCount).mock.invocationCallOrder.at(-1)!;
    const markAt = nodl.mark.mock.invocationCallOrder.at(-1)!;
    expect(collectAt, "键集要在清库之前收集（清完就没得collect了）").toBeLessThan(clearAt);
    expect(rowsAt, "先数行确认清干净，才轮到记名（没清干净不许记）").toBeLessThan(markAt);
    // 确认文案里那句承诺（行为就是被这句话钉住的）
    expect(String(vi.mocked(window.confirm).mock.calls[0][0])).toContain("不会再被自动下载回来");
  });

  it("没清干净（还剩行）不记名：清失败的事不许记成做过了", async () => {
    H.ragRows = 3;
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(nodl.collect).toHaveBeenCalledTimes(1);
    expect(nodl.mark, "库里还有索引却记了名＝标记说的是没发生过的事").not.toHaveBeenCalled();
  });

  it("collect 那一发自己抛：清理腿报失败，mark 不许执行", async () => {
    nodl.collect.mockRejectedValueOnce(new Error("键集收集失败"));
    await mount();
    await settled();
    fireEvent.click(cleanBtn("RAG 索引缓存"));
    await settled();
    expect(screen.getByText(/清理失败/).textContent).toContain("键集收集失败");
    expect(nodl.mark).not.toHaveBeenCalled();
    expect(H.calls, "collect 在最前面，它炸了后面一步都不许走").toEqual([]);
  });
});

// ================================================================ 切页再回来
describe("设置页切走再回来：清理不会变成「没发生过」", () => {
  // 切分类页 = 整块卸载（`SettingsScreen.tsx:81-84`），可清理还在跑。状态留在组件里的话：
  // 切回来转圈没了、回执没了，出口还亮着——同一类东西能被点第二遍。
  it("清理途中被卸载再挂回来：那一行还在转圈、所有出口仍按住", async () => {
    let release = () => {};
    H.orphanGate = new Promise<void>((r) => { release = r; });
    const first = await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await act(async () => { await Promise.resolve(); });

    first.unmount();
    cleanup();
    await mount();
    await settled();

    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }).every((b) => b.disabled)).toBe(true);
    expect(spin(screen.getByText("TTS 残留文件清理").closest("div.rounded-lg") as HTMLElement)).toBeTruthy();
    await act(async () => { release(); });
    H.orphanGate = null;
    await settled();
    expect(screen.getByText("没有发现残留文件")).toBeTruthy();
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "清理" }).every((b) => !b.disabled)).toBe(true);
  });

  it("跑完时人不在这一页：切回来回执还在（这次清理真做过）", async () => {
    let release = () => {};
    H.orphanGate = new Promise<void>((r) => { release = r; });
    H.orphan = 4;
    const first = await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await act(async () => { await Promise.resolve(); });
    first.unmount();
    cleanup();
    await act(async () => { release(); });

    await mount();
    await settled();
    expect(screen.getByText("已清理 4 个残留文件")).toBeTruthy();
  });

  it("切回来之后才跑完：这一屏的数字要按删之后重算（挂载时读到的是删之前那份）", async () => {
    let release = () => {};
    H.orphanGate = new Promise<void>((r) => { release = r; });
    const ragRow = (bytes: number) => bd({
      categories: [cat({ id: "rag-index", label: "RAG 索引缓存", description: "语义检索索引", bytes, cleanable: true })],
    });
    // 挂载① → 挂载②（切回来）→ 跑完那一发刷新，各取一份快照
    H.breakdownQueue = [ragRow(2048), ragRow(1024), ragRow(0)];
    const first = await mount();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: /清理残留/ }));
    await act(async () => { await Promise.resolve(); });
    first.unmount();
    cleanup();
    await mount();
    await settled();
    // 新挂载那一份拿到的是删除前的快照（1.0 KB）
    expect(row("RAG 索引缓存").textContent).toContain("1.0 KB");
    await act(async () => { release(); });
    H.orphanGate = null;
    await settled();
    await settled();
    // 跑完那一发刷新必须落在这只**活着的**组件上
    expect(row("RAG 索引缓存").textContent).toContain("0 B");
  });
});

// ================================================================ 已下载模型
describe("已下载模型那一块：一只一行、缺文件要明说", () => {
  it("一只都没下载：整块不画", async () => {
    await mount();
    await settled();
    expect(screen.queryByText("已下载的嵌入模型")).toBeNull();
  });

  it("下载了几只就几行，报的是各自的模型 key", async () => {
    H.downloaded = ["bge-m3", "bge-small"];
    await mount();
    await settled();
    expect(screen.getByText("已下载的嵌入模型")).toBeTruthy();
    expect(screen.getByText("bge-m3")).toBeTruthy();
    expect(screen.getByText("bge-small")).toBeTruthy();
  });

  it("缓存文件缺失要说出口（下载记录在、文件却没了）", async () => {
    H.downloaded = ["bge-m3", "vanished", "zero-count"];
    H.modelInfo = {
      modelFiles: new Map([
        ["bge-m3", { count: 4, bytes: 5000 }],
        ["zero-count", { count: 0, bytes: 0 }],
      ]),
      orphanCount: 0,
      orphanBytes: 0,
    };
    await mount();
    await settled();
    expect(modelRow("bge-m3").getByText("4 文件 · 4.9 KB")).toBeTruthy();
    expect(modelRow("vanished").getByText("缓存文件缺失")).toBeTruthy();
    // 有条目但一个文件都没有：也算缺失（不然读起来像"缓存着 0 个文件"）
    expect(modelRow("zero-count").getByText("缓存文件缺失")).toBeTruthy();
  });

  it("有文件但报不出字节：只说文件数，不编一个 0 B", async () => {
    H.downloaded = ["zero-bytes"];
    H.modelInfo = { modelFiles: new Map([["zero-bytes", { count: 2, bytes: 0 }]]), orphanCount: 0, orphanBytes: 0 };
    await mount();
    await settled();
    expect(modelRow("zero-bytes").getByText("2 文件").textContent).not.toContain("B");
  });

  it("单只模型的删除按 key 走，且先过确认框", async () => {
    H.downloaded = ["bge-m3"];
    await mount();
    await settled();
    fireEvent.click(modelRow("bge-m3").getByRole("button"));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(window.confirm).mock.calls[0][0])).toContain("bge-m3");
    await settled();
    expect(H.calls).toEqual(["models-one:bge-m3"]);
  });

  it("确认取消：单只也不许删", async () => {
    H.downloaded = ["bge-m3"];
    H.confirmReturn = false;
    await mount();
    await settled();
    fireEvent.click(modelRow("bge-m3").getByRole("button"));
    await settled();
    expect(H.calls).toEqual([]);
  });

  it("每只模型的删除键都带自己的名字，且不与分类行那枚「清理」撞名", async () => {
    // 现场：这枚按钮里只有一张 Trash2 图标，读屏念出来是"按钮"两个字，删的是哪只模型全靠猜。
    // 判据排成三格，各自有刀：① 名字里带自己的 key ② 名字里不许出现"清理"这个子串
    // （e2e 的 D9/D13 按 name 匹配，Playwright 默认子串，撞名会把它们指向错的按钮）
    // ③ 这名字真能被读屏取到（getByRole name）。M1 摘掉 aria-label → ① 红；
    // M2 换成「清理嵌入模型 X」→ 只有 ② 红；M3 写死不带 key → ① 红。
    H.downloaded = ["bge-m3", "bge-small"];
    await mount();
    await settled();
    const nameOf = (key: string) => {
      const b = modelRow(key).getByRole("button"); // modelRow 本身已是 within(...)，别再套一层
      return b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "";
    };
    expect(nameOf("bge-m3")).toContain("bge-m3");
    expect(nameOf("bge-small")).toContain("bge-small");
    expect(nameOf("bge-m3")).not.toContain("清理");
    expect(screen.getByRole("button", { name: "删除嵌入模型 bge-m3" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除嵌入模型 bge-small" })).toBeTruthy();
  });

  it("只有正在删的那只出转圈，别只按住不转", async () => {
    H.downloaded = ["bge-m3", "bge-small"];
    let release = () => {};
    H.delGate = new Promise<void>((r) => { release = r; });
    await mount();
    await settled();
    fireEvent.click(modelRow("bge-m3").getByRole("button"));
    await act(async () => { await Promise.resolve(); });
    expect(spin(modelRow("bge-m3").getByRole("button"))).toBeTruthy();
    expect(spin(modelRow("bge-small").getByRole("button"))).toBeNull();
    expect((modelRow("bge-small").getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { release(); });
    H.delGate = null;
    await settled();
    expect(H.calls).toEqual(["models-one:bge-m3"]);
    expect(spin(modelRow("bge-m3").getByRole("button"))).toBeNull();
  });
});

// ================================================================ 底部
describe("底部：统计耗时与那句「小说数据去书架删」", () => {
  it("拿得到数才报耗时", async () => {
    await mount();
    await settled();
    const p = screen.getByText(/统计耗时 12ms/);
    expect(p.textContent).toContain("小说数据在书架中删除");
  });

  it("没拿到数时那一格是空的（不许说「统计耗时 undefined」）", async () => {
    H.breakdownErr = new Error("炸");
    await mount();
    await settled();
    expect(screen.queryByText(/统计耗时/)).toBeNull();
  });
});

/* ================================================================ 变异台账

产品代码基线：src/components/settings/StorageManager.tsx，sha256 前 8 位 `3a71da12`（12987 字节），
全程一行未改。控制组 42 条全绿（无 act 警告）。每一刀 = 一次手改 + 一次全跑，跑完立刻按字节基线还原；
36 轮全部 markers=1、还原后 diff_lines=0、SHA 当场核回 `3a71da12`。

**2026-10-22 晚补注**：产品这一轮改了 RAG 那条腿（补 `await`＋行数闸，回执顺序跟着变），
`3a71da12` 已不对应当前代码；下表 42 条按当时那份代码留档。本轮新增的 3 条判据
（还剩行／清库抛／清干净才成功）与 K1/K2 两把刀记在 `docs/三端同步情形总表.md` §AC.6。

| 刀 | 改了什么 | 红了什么 |
| --- | --- | --- |
| K1 | `runCleanup` 的 `if (!window.confirm(...)) return` 只问不看结果 | 取消一个字节不动（分类 + 单只模型）2 条 |
| K2 | 回执改成无条件「清理完成」 | 谁有信息谁说话那一组 3 条（含在飞那条） |
| K3 | 摘掉取 manager 外层的 try/catch | 「取 manager 抛错也照删」 |
| K4 | `if (manager)` 改成 `manager!.stop()`（**等价变异**） | 0 红——K3 证明外层 try/catch 会吃掉 TypeError，这一格在这层没有可观察后果，故不判 |
| K5 | 把 `await clearTTSCache()` 挪到停音之前 | 「先停音、再删、再释放」的顺序 |
| K6 | 摘掉 `resetWorker()` 的 try/catch | 「worker 释放失败也照删」 |
| K7 | `cat.id === "rag-index"` 改调 `cleanTTS()` | 腿的副作用 + 确认文案 2 条 |
| K8 | 摘掉 `cat.cleanable &&` | 「非可清理不画出口」+ 并发闸计数 |
| K9 | 分类行 `disabled` 改成只按当前那枚 | 「所有入口一起按住」 |
| K10 | 模型行 `disabled` 同上 | 「别只按住不转」 |
| K11 | 分类行转圈条件写死 false | 「跑的那一枚出转圈」 |
| K12 | 总览把 usage 与 quota 互换（**0 红**） | 判据只看两个字符串在不在，不看顺序——覆盖洞，见下 |
| K12b | 同上，判据改成 `toMatch(/1\.0 KB \/ 10\.0 KB/)` 后重跑 | 「用量与配额都过 formatBytes」 |
| K13 | `usagePct > 95` 改 `>=` | 阈值边界那一格（95% 该黄） |
| K14 | `usagePct > 80` 改 `>=` | 阈值边界那一格（80% 该主色） |
| K15 | 去掉 `Math.min(usagePct, 100)` | 「宽度封顶 100%」 |
| K16 | `quota > 0` 改 `quota >= 0` | 「配额为 0 取 0，不上 NaN%」 |
| K17 | 总览的 `breakdown.support` 闸摘掉 | 「support 为假整块不画」 |
| K18 | `loading && !breakdown` 改成 `loading` | 「刷新期间明细不闪回转圈」 |
| K19 | 初始加载 `Promise.all` 改先后 `await` | 「两只 DB 并发拿」 |
| K20 | 没有 detail 也画括号 | 「不画空括号」 |
| K21 | 摘掉 `setMessage(null)` | 「在飞的那一发不许顶着旧数字」 |
| K22 | 非 Error 的抛值兜底改成写死「未知错误」 | 「String 兜底把原因说出口」 |
| K23 | 摘掉跑完的 `await refresh()` | 「跑完重新统计一次」 |
| K24 | `downloadedModels.size > 0` 改 `>= 0` | 「一只都没下载整块不画」 |
| K25 | `files && files.count > 0` 改 `files` | 「count===0 也算缓存文件缺失」 |
| K26 | 字节那段不再判 `bytes > 0`，硬拼 ` · 0 B` | 「报不出字节就只说文件数」 |
| K27 | 模型行转圈条件写死 false | 「只有正在删的那只出转圈」 |
| K28 | 清理残留那枚转圈写死 false | 「所有入口按住 + 跑的那枚转圈」 |
| K29 | `runCleanup` 的 id 从 `model-${key}` 改成 `model-x` | 同一判据的另一半：id 与 ternary 必须成对 |
| K30 | RAG 腿确认文案改成「确认清理？」 | 「确认文案说这一腿的后果」 |
| K31 | TTS 腿文案删掉 380MB / 服务端推理 / 重新下载 | 那一腿的顺序判据（同条带文案） |
| K32 | 嵌入模型腿文案改成「确认清理？」 | 整类删除那条的文案断言 |
| K33 | 清理残留文案删掉「必需清单」那句承诺 | 「动作报得出数量就用它那句」 |
| K34 | 摘掉 finally 里的 `setBusyAction(null)` | 6 条：失败后放开、三处转圈归属、在飞回执、按住与释放 |
| K35 | 底部那句不再判 `breakdown` 是否存在 | 「没拿到数那一格是空的」 |
| K36 | 初始加载的 `.catch` 不再 `setLoading(false)` | 「统计失败转圈也要停下」 |
| K37 | 摘掉模型删除键的 `aria-label` | 「名字里带自己的 key」（名字是空串） |
| K38 | `aria-label` 换成「清理嵌入模型 ${key}」 | 只有「名字里不许出现清理」这一格红 |
| K39 | `aria-label` 写死成「删除嵌入模型」不带 key | 「带自己的 key」这一格红 |
| K40 | 整只 `StorageManager` 退回审计 11 之前的形状（busy/回执在组件 state） | 「切走再回来」三条新判据全红：转圈没了／回执没了／数字停在删除前 |
| K41 | 摘掉"在飞→空闲"那一跳的 `refresh()` effect（`StorageManager.tsx:71-78`） | 「跑完要重新统计一次」＋「切回来之后才跑完：数字要重算」2 条 |

**K37~K39 那一轮先废了一次**：K38 第一跑红的是 `TypeError: Expected container to be an Element` ——
我把 `modelRow(key)` 当元素又套了一层 `within(...)`（它本身已经是 `within(...)` 的返回值）。
同一轮还改过一次判据顺序（原来 `getByRole(name)` 写在最前，K38 会被"找不到名字"抢先红掉，
归因不到「撞名」那一格）；顺序定成"先算名字、后按名字找"之后 K37/K38/K39 各红 1 条、红名各不相同。
基线 `3a71da12`/12987 B，产品改动只有一行 `aria-label`。
**顺带一条实测**：那四格老判据用的是 `modelRow(key).getByRole("button")`（只按 role 不按名字），
补名字不会打坏它们——加完 43 条全绿，这就是证据。

**K12 那一轮不是等价变异，是我漏判**：`{formatBytes(usage)} / {formatBytes(quota)}` 互换后两个字符串都还在，
`toContain` 两条各绿一次。把判据换成带顺序的正则重跑（K12b）才咬住。带斜杠的"A / B"式展示，判"在不在"等于没判。

**审计 11 那一轮（K40/K41）**：产品这一版把 `busyAction`／`message` 搬到 `@/stores/settings-jobs-store`，
并在"在飞→空闲"那一跳由活着的实例重读一次占用。新基线 sha256 前 8 位 `a9c83183`（以备份还原后
`sha256sum` 为准）；K40 的"整只退回"是**粗刀**（一次性换掉四处状态读写），归因为"状态必须活在组件外"；
更细的"哪一跳丢了刷新"归 K41。两把都实跑、还原后 sha 一致。

## 刻意没判的（与文件头同一份账）
① `cancelled`（卸载后不再 setState）② `formatBytes` 的进制与小数位 ③ `refresh()` 失败那条腿
（现在自己 catch 住只 warn，失败时停在旧数字上、不顶掉回执）④ `CATEGORY_ICONS` 未知 id 渲染空图标。
*/
