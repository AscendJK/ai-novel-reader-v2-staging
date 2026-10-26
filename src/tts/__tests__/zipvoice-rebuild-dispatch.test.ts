/**
 * 第七轮 P1#1：worker 崩溃自愈重建完成后的"派发排队任务"循环。
 *
 * 旧形状 `while (taskQueue.length > 0) { shift; dispatchTask }`：dispatchTask 在没有
 * 空闲 worker 时把任务**原样回队**（`zipvoice-engine.ts` dispatchTask 的排队支），
 * 于是队列任务数 > 空闲 worker 数时 shift→回队同步打转，主线程冻结——连停止按钮
 * 都点不动，只能杀标签页。默认配置即可达：池 1 + 预取 3（播放中常态"1 在飞 +
 * 2 排队"）+ worker 崩溃 → 重建完成那一刻。node 逐字仿真确证（100001 圈只派发 1 个）。
 *
 * 判据形状：重建完成（新 worker 就绪）之后探活定时器必须能点火（事件循环让出来了），
 * 且滞留队列的任务随后由 onWorkerIdle 接手跑完。
 * ⚠ 红态（旧形状）下本文件会真的冻结：vitest 的 testTimeout 在被冻的事件循环上
 * 不会响——红读数只能用外部 `timeout` 杀进程（exit 124）取。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../tts-cache", () => ({
  isCacheReady: vi.fn(async () => true),
  takeFilesForTransfer: vi.fn(async () => ({
    files: { "model.onnx": new ArrayBuffer(64), "tokens.txt": new ArrayBuffer(32) },
    transferables: [new ArrayBuffer(64), new ArrayBuffer(32)],
  })),
  downloadAndCache: vi.fn(async () => {}),
  TTSCacheIntegrityError: class TTSCacheIntegrityError extends Error {
    keys: string[];
    constructor(message: string, keys: string[]) { super(message); this.keys = keys; }
  },
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => { throw new Error("测试不应走网络"); }),
}));

// ── Worker mock：init→ready，generate 需手工 respond（本文件所有 worker 都关自动
// 应答——重建出来的 worker 也要可控，否则 B 派过去 5ms 就自动回话、C 立刻接手，
// "滞留任务由空闲回调接手"这一半就观察不到了）──
class MockWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  autoRespond = false;
  terminated = false;
  initCount = 0;
  generateCount = 0;
  sentTexts: string[] = [];
  lastGenerateId: number | undefined;
  private listeners = new Set<(e: MessageEvent) => void>();
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === "message") this.listeners.add(fn);
  }
  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === "message") this.listeners.delete(fn);
  }
  private emit(data: unknown) {
    const e = { data } as MessageEvent;
    this.onmessage?.(e);
    for (const fn of [...this.listeners]) fn(e);
  }
  postMessage(msg: { type: string; id?: number; text?: string }) {
    if (this.terminated) return;
    if (msg.type === "init") {
      this.initCount++;
      setTimeout(() => this.emit({ type: "sherpa-onnx-tts-ready" }), 0);
    } else if (msg.type === "generate") {
      this.generateCount++;
      this.sentTexts.push(msg.text ?? "");
      this.lastGenerateId = msg.id;
      if (!this.autoRespond) return;
      setTimeout(() => this.emit({ type: "sherpa-onnx-tts-result", id: msg.id, samples: new Float32Array(24000) }), 5);
    }
  }
  respond(id = this.lastGenerateId) {
    this.emit({ type: "sherpa-onnx-tts-result", id, samples: new Float32Array(24000) });
  }
  terminate() { this.terminated = true; }
  fireError(message: string) {
    this.onerror?.({ message, filename: "sherpa.worker.js", lineno: 1, colno: 1, error: null });
  }
}

const mockWorkers: MockWorker[] = [];
const globalAny = globalThis as Record<string, unknown>;

import { loadModel, generateAudio, isModelLoaded, setWorkerPoolSize, resetWorker, resetRebuildThrottle } from "../zipvoice-engine";

beforeEach(() => {
  mockWorkers.length = 0;
  globalAny.Worker = class extends MockWorker {
    constructor() { super(); mockWorkers.push(this); }
  };
  globalAny.fetch = vi.fn(async () => ({ ok: true, text: async () => "// worker code" }));
  if (typeof URL.createObjectURL !== "function") {
    const urlAny = URL as unknown as Record<string, unknown>;
    urlAny.createObjectURL = () => "blob:mock";
    urlAny.revokeObjectURL = () => {};
  }
  setWorkerPoolSize(1);
  resetRebuildThrottle();
  resetWorker();
});

afterEach(() => {
  resetWorker();
});

describe("重建完成后的派发让步（P1#1）", () => {
  it("队列长过空闲 worker：重建完成必须让出主线程，滞留任务由空闲回调接手跑完", async () => {
    await loadModel();
    expect(isModelLoaded()).toBe(true);
    const w0 = mockWorkers[0];
    w0.autoRespond = false;

    // 播放中常态：A 在飞，B/C 排队（预取 K=2 与在飞并存的最简形）
    const a = generateAudio("A").catch((e) => e);
    const b = generateAudio("B").catch((e) => e);
    const c = generateAudio("C").catch((e) => e);
    await Promise.resolve();
    await Promise.resolve();
    expect(w0.generateCount, "A 在飞").toBe(1);

    // worker 崩溃：A 被 reject，B/C 留在队列；alive=0 → 整池重建（demand=真）
    w0.fireError("jetsam killed");
    expect(await a).toBeInstanceOf(Error);

    // 探活：新 worker 就绪、重建的派发循环应当结束。旧形状在此同步打转，
    // 这个 1500ms 定时器永远不点火（红读数＝外部 timeout 杀进程）。
    await new Promise<void>((resolve) => { setTimeout(resolve, 1500); });
    expect(mockWorkers.length, "重建的池已经建出来").toBeGreaterThanOrEqual(2);

    // 滞留任务必须还活着：B 已派给新 worker，回话后 C 由 onWorkerIdle 接手
    const w1 = mockWorkers[1];
    expect(w1.generateCount, "B 已在重建后的 worker 上跑").toBe(1);
    w1.respond();
    await b;
    await Promise.resolve();
    expect(w1.generateCount, "C 由空闲回调接手").toBe(2);
    w1.respond();
    await c;
  }, 20000);
});
