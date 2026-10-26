/**
 * 播放停摆兜底（A3）。
 *
 * 症状：`playOneBuffer` 只等 `source.onended`。系统把音频焦点拿走（来电／被别的 App 抢占／
 * 后台被冻结）时 `onended` 永远不来 ⇒ 链条卡在 await、`playing` 恒真、界面显示在播却一点声音没有，
 * 本会话只能刷新页面。这里钉的是"到点自己收口，并且不许把停摆当播完"。
 *
 * ⚠ 真机那一档（熄屏／锁屏／来电打断到底会不会走到这一形）台架量不到，仍在制作人那边。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TTSManager, type TTSChunk } from "../tts-manager";
import { generateAudio, loadModel, resetWorker } from "../zipvoice-engine";
import { cancelServerInference } from "../server-engine";

const ctxState = {
  state: "running" as AudioContextState,
  currentTime: 0,
  createSourceCalls: 0,
  /** true ⇒ start() 之后永远不触发 onended（就是被系统打断那一形） */
  stallForever: false,
  /** true ⇒ 音频钟冻住（用来量"定时器比音频钟早到"那一形） */
  audioFrozen: false,
  /** 自然播完要多久 */
  naturalEndMs: 200,
};

class MockSource {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ended = false;
  connect() { /* noop */ }
  private fireEnded() {
    if (this.ended) return;
    this.ended = true;
    this.onended?.();
  }
  start() {
    if (ctxState.stallForever) return; // 打断后既不出声，也不会有 onended
    this.timer = setTimeout(() => this.fireEnded(), ctxState.naturalEndMs);
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    setTimeout(() => this.fireEnded(), 0);
  }
}

class MockAudioBuffer {
  duration = 1; // 一句 1 秒；兜底 = 句长 + 20 秒宽限
  length = 24000;
  sampleRate = 24000;
  numberOfChannels = 1;
  getChannelData() { return new Float32Array(24000); }
  copyToChannel() { /* noop */ }
}

const globalAny = globalThis as Record<string, unknown>;
globalAny.AudioContext = class {
  destination = {};
  get state() { return ctxState.state; }
  get currentTime() { return ctxState.currentTime; }
  createBuffer() { return new MockAudioBuffer(); }
  createBufferSource() { ctxState.createSourceCalls++; return new MockSource(); }
  createGain() { return { connect: () => {}, gain: { value: 1 } }; }
  resume(): Promise<void> { ctxState.state = "running"; return Promise.resolve(); }
  close() { ctxState.state = "closed"; return Promise.resolve(); }
};

vi.mock("../zipvoice-engine", () => ({
  isModelLoaded: () => true,
  loadModel: vi.fn(async () => {}),
  generateAudio: vi.fn(async (_t: string, _o: unknown, onChunk: (d: Float32Array) => void) => {
    await new Promise((r) => setTimeout(r, 5));
    onChunk(new Float32Array(24000));
  }),
  resetWorker: vi.fn(),
}));

vi.mock("../server-engine", () => ({
  synthesizeServer: vi.fn(async () => ({ samples: new Float32Array(24000), sampleRate: 24000 })),
  cancelServerInference: vi.fn(async () => {}),
  ServerInferenceTimeoutError: class ServerInferenceTimeoutError extends Error {},
}));

const CHUNKS: TTSChunk[] = [
  { text: "第一段内容", index: 0, paragraphIndex: 0, paragraphIndices: [0], paragraphBreaks: [0] },
  { text: "第二段内容", index: 1, paragraphIndex: 1, paragraphIndices: [1], paragraphBreaks: [0] },
];

function makeCallbacks() {
  return {
    onPlay: vi.fn(), onPause: vi.fn(), onResume: vi.fn(), onStop: vi.fn(), onEnd: vi.fn(),
    onError: vi.fn(), onChunkStart: vi.fn(), onChunkEnd: vi.fn(), onParagraphChange: vi.fn(),
    onFallback: vi.fn(), onModelProgress: vi.fn(), onModelLoaded: vi.fn(),
    onPrepareProgress: vi.fn(), onBufferChange: vi.fn(),
  };
}

/** 句长 1 秒 + 宽限 20 秒；多给一点，兜的是"到期之后还要跑完那些微任务" */
const STALL_MS = 21_000;

beforeEach(() => {
  ctxState.state = "running";
  ctxState.currentTime = 0;
  ctxState.createSourceCalls = 0;
  ctxState.stallForever = false;
  ctxState.audioFrozen = false;
  ctxState.naturalEndMs = 200;
  vi.useFakeTimers();
  // 音频线程的钟：真浏览器里它跟着真实时间走，与被冻结/被拨快的 setTimeout 无关。
  // 假时钟下用它做对照，才能把"定时器早到"那一形与"真停摆"分开（兜底判的是这个钟，不是墙钟）。
  setInterval(() => {
    if (!ctxState.audioFrozen) ctxState.currentTime += 0.05;
  }, 50);
  vi.clearAllMocks();
  vi.mocked(loadModel).mockReset().mockResolvedValue(undefined);
  vi.mocked(generateAudio).mockReset().mockImplementation(async (_t, _o, onChunk) => {
    await new Promise((r) => setTimeout(r, 5));
    onChunk?.(new Float32Array(24000));
  });
  vi.mocked(resetWorker).mockReset();
  vi.mocked(cancelServerInference).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

function newManager() {
  const manager = new TTSManager();
  manager.setEngine("zipvoice");
  manager.setPrefetchCount(0);
  return manager;
}

describe("播放停摆兜底", () => {
  it("onended 永远不来 ⇒ 到点报一句实话，且不许把这当成播完", async () => {
    ctxState.stallForever = true;
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(300); // speak 内那 60ms 起播延迟 + 生成 5ms
    expect(cb.onPlay, "没开播，下面那一条就没测到东西").toHaveBeenCalled();
    expect(ctxState.createSourceCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(STALL_MS);

    expect(cb.onError.mock.calls.some((c) => String(c[0]).includes("朗读停住了")), `没报停摆：${JSON.stringify(cb.onError.mock.calls)}`).toBe(true);
    // R6D-6：停摆那一句也不许自动重试——文案教用户"按播放"，代码抢跑重试是两条指令
    const stallCall = cb.onError.mock.calls.find((c) => String(c[0]).includes("朗读停住了"));
    expect(stallCall?.[1]).toEqual({ retryable: false });
    expect(cb.onChunkEnd, "把停摆当播完＝静默少读一句").not.toHaveBeenCalled();
    expect(cb.onEnd, "整章没读完，不许报『读完了』").not.toHaveBeenCalled();
    expect(manager.isPlaying(), "停摆之后界面不许还显示在播").toBe(false);

    manager.stop();
    await chain;
    manager.destroy();
  });

  it("正常播完不误报：宽限期内到点的 onended 会把兜底摘掉", async () => {
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(30_000); // 两句各 200ms，宽限根本没机会响

    expect(cb.onError, JSON.stringify(cb.onError.mock.calls)).not.toHaveBeenCalled();
    expect(cb.onChunkEnd).toHaveBeenCalledTimes(2);
    expect(cb.onEnd).toHaveBeenCalledTimes(1);

    manager.stop();
    await chain;
    manager.destroy();
  });

  it("暂停期间不许响；恢复后按剩下的长度重新挂上", async () => {
    ctxState.stallForever = true;
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(300);
    ctxState.currentTime = 0.4; // 播到 0.4 秒才被系统打断
    manager.pause();
    expect(manager.isPaused(), "没真暂停，下面那条就不算测到").toBe(true);

    await vi.advanceTimersByTimeAsync(STALL_MS * 2);
    expect(cb.onError, "暂停期间没声音可等，兜底不该把暂停判成停摆").not.toHaveBeenCalled();

    expect(await manager.resume(), `paused 还在？${manager.isPaused()}`).toBe(true);
    expect(manager.isPlaying(), `resume 说成功了却没真播（isPaused=${manager.isPaused()} 建了几枚 source=${ctxState.createSourceCalls}）`).toBe(true);
    // 剩下的长度 = 1s − 0.4s，宽限照旧 20s ⇒ 应比"整句 + 宽限"早到
    await vi.advanceTimersByTimeAsync(20_500);
    expect(cb.onError, "恢复后没重新挂兜底").not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(cb.onError.mock.calls.some((c) => String(c[0]).includes("朗读停住了")), `恢复后没报停摆：${JSON.stringify(cb.onError.mock.calls)}`).toBe(true);

    manager.stop();
    await chain;
    manager.destroy();
  });

  it("stop() 之后兜底不再响（用户主动停止不该被报成故障）", async () => {
    ctxState.stallForever = true;
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(300);
    manager.stop();
    await vi.advanceTimersByTimeAsync(STALL_MS);

    expect(cb.onPlay, "没开播就 stop，这条就成了假判据").toHaveBeenCalled();
    expect(cb.onError, JSON.stringify(cb.onError.mock.calls)).not.toHaveBeenCalled();
    await chain;
    manager.destroy();
  });

  it("两把钟不同源（音频钟没跟上定时器）⇒ 撤掉这一记，不报故障也不当成读完", async () => {
    // F14 睡眠定时那条 e2e 就是这个形状：假时钟把 setTimeout 拨过去 9 分钟，
    // 而 headless 里音频线程的 currentTime 几乎没动。这时报"朗读停住了"是假故障。
    ctxState.stallForever = true;
    ctxState.audioFrozen = true;
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(STALL_MS * 6);
    expect(cb.onError, JSON.stringify(cb.onError.mock.calls)).not.toHaveBeenCalled();
    expect(cb.onEnd, "撤掉兜底不等于把这一句当成读完").not.toHaveBeenCalled();
    expect(manager.isPlaying(), "撤掉之后链条仍停在原地等 onended（用户按播放可继续）").toBe(true);

    manager.stop();
    await chain;
    manager.destroy();
  });

  it("音频上下文不在 running（被系统挂起／打断）⇒ 到期就直接报，不等音频钟", async () => {
    ctxState.stallForever = true;
    ctxState.audioFrozen = true;
    const manager = newManager();
    const cb = makeCallbacks();
    const chain = manager.speak(CHUNKS, cb).catch(() => {});
    await vi.advanceTimersByTimeAsync(300);
    ctxState.state = "closed"; // 真机上那一形叫 interrupted（Safari），台架里用任意"非 running"演
    await vi.advanceTimersByTimeAsync(STALL_MS);
    expect(cb.onError.mock.calls.some((c) => String(c[0]).includes("朗读停住了")), "上下文都没在跑还等音频钟").toBe(true);

    ctxState.state = "running";
    manager.stop();
    await chain;
    manager.destroy();
  });
});
