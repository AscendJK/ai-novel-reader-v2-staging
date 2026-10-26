/**
 * 浏览器推理 worker 池的加载与崩溃自愈回归测试（批次 5b：R-67 / R-43）
 *
 * R-67（P0，perf 提交引入）：transferFilesToWorker 只读 ttsWorkers[index]，
 *   从不 createWorker → 槽位恒为 undefined → 首次 loadModel 抛 "Worker #0 不存在"
 *   → TTSManager 静默降级到 Web Speech，浏览器离线推理整条路径死掉。
 * R-43：全池崩溃时若无排队任务（最后一个在飞任务崩完的瞬间），旧自愈条件
 *   taskQueue.length > 0 不成立 → 永不重建；30s 节流又直接 return 不留重试，
 *   结果是"报错 3 次后只能刷新页面"。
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

// ── Worker mock：init→ready，generate→result（可按实例关闭自动应答模拟在飞）──
class MockWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  autoRespond = true;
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
      if (!this.autoRespond) return; // 模拟 wasm 同步推理仍在跑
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

import { loadModel, generateAudio, generateAudioFull, isModelLoaded, resetWorker, setWorkerPoolSize, dispose, resetRebuildThrottle } from "../zipvoice-engine";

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
  resetWorker(); // 回到干净池状态（模块级状态跨用例残留）
});

afterEach(() => {
  resetWorker();
  vi.useRealTimers();
});

describe("浏览器推理 worker 池", () => {
  it("R-67: loadModel 必须真正创建 worker 并就绪，generateAudio 能拿到音频", async () => {
    await loadModel();
    expect(mockWorkers).toHaveLength(1);
    expect(mockWorkers[0].initCount).toBe(1);
    expect(isModelLoaded()).toBe(true);

    const received: Float32Array[] = [];
    await generateAudio("从前有座山", { voice: "45" }, (a) => { received.push(a); });
    expect(received[0]?.length).toBe(24000);
  }, 20000);

  it("两 worker 池崩一个：剩下那个照常生成，不许把整池判成未加载", async () => {
    setWorkerPoolSize(2);
    await loadModel();
    expect(mockWorkers).toHaveLength(2);

    mockWorkers[0].fireError("one worker crashed");
    expect(isModelLoaded(), "死的是 #0，不是整池；全局旗标不许被一格带走").toBe(true);

    const received: Float32Array[] = [];
    await generateAudio("还活着", { voice: "45" }, (a) => { received.push(a); });
    expect(received[0]?.length).toBe(24000);
    expect(mockWorkers[0].generateCount, "失效槽位不许再收任务").toBe(0);
    expect(mockWorkers[1].generateCount, "存活 worker 必须接住这一发").toBe(1);
  }, 20000);

  it("R-43: 最后一个在飞任务崩溃 → 立即重建；冷却内再崩 → 重试定时器到点重建；期间用户停止则撤表", async () => {
    vi.useFakeTimers();
    const loading = loadModel();
    await vi.advanceTimersByTimeAsync(20); // 放行 init→ready 的 0ms 定时器
    await loading;
    expect(isModelLoaded()).toBe(true);

    // ── 崩溃 #1：任务在飞、队列为空（旧代码此刻永不重建）──
    mockWorkers[0].autoRespond = false;
    const first = generateAudio("第一段").catch((e) => e);
    await vi.advanceTimersByTimeAsync(5);
    mockWorkers[0].fireError("jetsam killed");
    expect(await first).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(50);
    expect(mockWorkers).toHaveLength(2);
    expect(isModelLoaded()).toBe(true);

    // ── 崩溃 #2：仍在 30s 冷却内 → 不立即重建，但必须挂起重试定时器 ──
    mockWorkers[1].autoRespond = false;
    const second = generateAudio("第二段").catch((e) => e);
    await vi.advanceTimersByTimeAsync(5);
    mockWorkers[1].fireError("jetsam again");
    expect(await second).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockWorkers).toHaveLength(2);   // 节流生效：没有加载风暴
    expect(isModelLoaded()).toBe(false);

    await vi.advanceTimersByTimeAsync(30000);
    expect(mockWorkers).toHaveLength(3);   // 到点自愈，无需刷新页面
    expect(isModelLoaded()).toBe(true);

    // ── 崩溃 #3：又落进冷却窗口 → 挂起重试；此刻用户停止朗读，重试必须取消 ──
    mockWorkers[2].autoRespond = false;
    const third = generateAudio("第三段").catch((e) => e);
    await vi.advanceTimersByTimeAsync(5);
    mockWorkers[2].fireError("jetsam third");
    expect(await third).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(100);
    expect(mockWorkers).toHaveLength(3);   // 重试已挂起，尚未到点

    resetWorker();                         // 用户按停止
    await vi.advanceTimersByTimeAsync(60000);
    expect(mockWorkers).toHaveLength(3);   // 不得在后台拉起数百 MB 的整池
    expect(isModelLoaded()).toBe(false);
    vi.useRealTimers();
  }, 20000);
});

describe("任务队列、优先级与超时", () => {
  it("单 worker 忙时第二个排队，完成一个才派发下一个（FIFO）", async () => {
    await loadModel();
    const w = mockWorkers[0];
    w.autoRespond = false;

    const first = generateAudio("第一段");
    const second = generateAudio("第二段");
    expect(w.generateCount, "只有一个 worker，第二段不许同时开跑").toBe(1);
    expect(w.sentTexts).toEqual(["第一段"]);

    w.respond();
    await first;
    await Promise.resolve();
    expect(w.generateCount).toBe(2);
    expect(w.sentTexts).toEqual(["第一段", "第二段"]);

    w.respond();
    await second;
  }, 20000);

  it("priority 任务插到队首：现场生成先于后台预生成", async () => {
    await loadModel();
    const w = mockWorkers[0];
    w.autoRespond = false;

    const busy = generateAudio("在飞");
    const background = generateAudio("预生成");
    const live = generateAudio("现场", { priority: true });
    expect(w.sentTexts).toEqual(["在飞"]);

    w.respond();
    await busy;
    await Promise.resolve();
    expect(w.sentTexts[1], "现场生成排在预生成后面＝缓冲不足时一直不出声").toBe("现场");

    w.respond();
    await live;
    await Promise.resolve();
    expect(w.sentTexts[2]).toBe("预生成");
    w.respond();
    await background;
  }, 20000);

  it("生成超时 ⇒ reject；迟到的结果只许丢弃，不许误配给别的请求", async () => {
    vi.useFakeTimers();
    const loading = loadModel();
    await vi.advanceTimersByTimeAsync(20);
    await loading;
    const w = mockWorkers[0];
    w.autoRespond = false;

    const p = generateAudio("短句").catch((e) => e);
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("音频生成超时");

    // 超时后 worker 才回结果：请求已不在账上，只许丢
    const lateId = w.lastGenerateId;
    expect(() => w.respond(lateId)).not.toThrow();
    vi.useRealTimers();
  }, 20000);
});

describe("generateAudioFull 的拒绝", () => {
  it("清洗后没有可朗读内容 ⇒ 明确报错（预览不许静默跳句）", async () => {
    await loadModel();
    await expect(generateAudioFull("★★★★★★")).rejects.toThrow("文本为空");
  }, 20000);

  it("已释放 ⇒ 直接拒绝", async () => {
    dispose();
    await expect(generateAudioFull("你好")).rejects.toThrow("TTS 已释放");
  });
});

/**
 * R6D-2（第六轮复审）：worker 全崩后自动重建**不占 loadingPromise 锁**——重建进行中
 * 用户点播放 ⇒ loadModel 并发起跑，两边 `ttsWorkers = new Array(...)` 互相覆写，
 * 先前那轮的 worker 没人 terminate ⇒ ~400-500MB/个的孤儿进程直到刷新页面。
 * 修法口径：重建与 loadModel 走同一把锁——重建期间 loadModel 必须**等到**（返回同一个
 * promise），不许另起一轮。判定锚点：重建是串行逐槽 transfer（每槽一次 takeFilesForTransfer），
 * 若 loadModel 并发插进来，它会消耗下一次 take 并新建自己的池 ⇒ 总 transfer 次数超过
 * 重建自身需要的次数；互斥正确时，点播放只在重建完后补一轮池大小检查，不建新池。
 */
describe("R6D-2：自动重建与 loadModel 互斥（同一把 loadingPromise 锁）", () => {
  it("重建进行中点播放 ⇒ loadModel 等到重建完成才返回；重建的池不被第二场加载覆写（worker 总数＝池大小）", async () => {
    vi.useFakeTimers();
    resetRebuildThrottle(); // 前面用例的重建留了 lastRebuildAt ⇒ 不清会把这一崩挂进别人的冷却窗
    const loading = loadModel();
    await vi.advanceTimersByTimeAsync(20);
    await loading;
    expect(isModelLoaded()).toBe(true);
    const transfersAfterFirstLoad = mockWorkers.length;

    // 崩**之前**装闸：崩那一瞬 scheduleRebuild 同步启动重建（首建 lastRebuildAt=0、
    // Date.now 未被 fake ⇒ 冷却窗 wait<0 不挂表），重建的第一只 transfer（换桩后的
    // 第一发）必须卡在这里
    const ttsCache = await import("../tts-cache");
    let takeCount = 0;
    const gated = vi.mocked(ttsCache.takeFilesForTransfer);
    gated.mockImplementation((async () => {
      takeCount++;
      if (takeCount >= 1) {
        // 重建的第一只 transfer：挂住，模拟 380MB 现读现传还在跑
        await new Promise<void>(() => {}); // 永不落定，直到本用例结束
      }
      return { files: { "model.onnx": new ArrayBuffer(64) }, transferables: [new ArrayBuffer(64)] };
    }) as typeof ttsCache.takeFilesForTransfer);

    // ── 全池崩溃：最后一次在飞任务崩 ⇒ 同步启动重建（卡在闸上）──
    mockWorkers[0].autoRespond = false;
    const first = generateAudio("第一段").catch((e) => e);
    await vi.advanceTimersByTimeAsync(5);
    mockWorkers[0].fireError("jetsam killed");
    expect(await first).toBeInstanceOf(Error);
    // 排空微任务链：createWorker 要过 fetch→text 两个 await 才走到 new Worker 与 take
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const workersAtRebuild = mockWorkers.length;
    expect(workersAtRebuild, "重建已启动（新 worker 建出来了、正卡在喂文件那一步）").toBe(transfersAfterFirstLoad + 1);
    expect(takeCount, "重建的第一只 transfer 已进闸").toBe(1);

    // 重建进行中用户点播放 ⇒ loadModel 必须等，不许另起一轮建新池
    const secondLoad = loadModel();
    let secondSettled = false;
    void secondLoad.then(() => { secondSettled = true; });
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled, "重建没完，loadModel 不许先落定").toBe(false);
    expect(mockWorkers.length, "并发的 loadModel 不许建出自己的池（覆写重建正在填的数组＝孤儿 worker）").toBe(workersAtRebuild);
    expect(takeCount, "并发的 loadModel 不许消耗自己的 transfer（消耗了＝它在真建池；闸上那一发是重建的）").toBe(1);
    vi.useRealTimers();
  }, 20000);
});
