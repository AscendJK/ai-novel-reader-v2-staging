/**
 * 暂停/恢复状态机回归测试（批次 5a：R-41 / R-42）
 *
 * R-41：AudioContext 被浏览器挂起（iOS 来电/静音中断后 resume 被拒）时，
 *       resume() 仍创建 source → source.start() 静默失败（不出声也不触发 onended）
 *       → pendingPlayResolve 永不 resolve → 整条朗读链永久停摆。
 *       并发/连点 resume() 会叠出两个 source 混播。
 * R-42：Web Speech 暂停走 cancel()，Firefox/部分 WebView 会为 cancel 触发
 *       当前 utterance 的 onend → 被当成自然播完 → 暂停后继续朗读下一段。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TTSManager, type TTSChunk } from "../tts-manager";
import { generateAudio, loadModel, resetWorker } from "../zipvoice-engine";
import { cancelServerInference } from "../server-engine";

// ── 可控 AudioContext mock ──
type ResumeBehavior = "running" | "stay-suspended" | "reject" | "deferred";

const ctxState = {
  state: "running" as AudioContextState,
  resumeBehavior: "running" as ResumeBehavior,
  createSourceCalls: 0,
  resolveDeferredResume: null as (() => void) | null,
  /** 段落追踪靠 currentTime 推进；这里让测试自己拨表 */
  currentTime: 0,
  /** 一段音频自然播完要多久（默认 200ms 保持既有用例时序） */
  naturalEndMs: 200,
};

class MockSource {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  private naturalEnd: ReturnType<typeof setTimeout> | null = null;
  private ended = false;
  connect() { /* noop */ }
  private fireEnded() {
    if (this.ended) return;    // onended 每个 source 只触发一次（spec 行为）
    this.ended = true;
    this.onended?.();
  }
  start() {
    // 真实浏览器：context 处于 suspended 时 start() 不发声，也不会在
    // resume 之前触发 onended。此处如实建模，才能复现"链永久挂起"。
    if (ctxState.state !== "running") return;
    this.naturalEnd = setTimeout(() => this.fireEnded(), ctxState.naturalEndMs);
  }
  stop() {
    if (this.naturalEnd) clearTimeout(this.naturalEnd);
    setTimeout(() => this.fireEnded(), 0);
  }
}

class MockAudioBuffer {
  duration = 1;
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
  set currentTime(v: number) { ctxState.currentTime = v; }
  createBuffer() { return new MockAudioBuffer(); }
  createBufferSource() { ctxState.createSourceCalls++; return new MockSource(); }
  createGain() { return { connect: () => {}, gain: { value: 1 } }; }
  resume(): Promise<void> {
    if (ctxState.resumeBehavior === "running") { ctxState.state = "running"; return Promise.resolve(); }
    if (ctxState.resumeBehavior === "stay-suspended") return Promise.resolve(); // resolve 了但状态仍 suspended
    if (ctxState.resumeBehavior === "reject") return Promise.reject(new Error("NotAllowedError"));
    return new Promise<void>((resolve) => { ctxState.resolveDeferredResume = resolve; });
  }
  close() { ctxState.state = "closed"; return Promise.resolve(); }
};

// ── 可控 speechSynthesis mock（cancel 触发 onend = Firefox 行为）──
class MockUtterance {
  text: string;
  rate = 1; volume = 1; pitch = 1; lang = ""; voice = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error?: string }) => void) | null = null;
  onboundary: ((e: { charIndex?: number }) => void) | null = null;
  constructor(text: string) { this.text = text; }
}

const speechState = {
  spoken: [] as MockUtterance[],
  current: null as MockUtterance | null,
  cancelFiresOnEnd: true,
};

globalAny.SpeechSynthesisUtterance = MockUtterance;
globalAny.speechSynthesis = {
  getVoices: () => [{ voiceURI: "v1", lang: "zh-CN", name: "Mock", default: true, localService: true }],
  get speaking() { return speechState.current !== null; },
  get pending() { return false; },
  speak: (u: MockUtterance) => {
    speechState.spoken.push(u);
    speechState.current = u;
    setTimeout(() => { u.onstart?.(); }, 0);
  },
  cancel: () => {
    const u = speechState.current;
    speechState.current = null;
    if (u && speechState.cancelFiresOnEnd) setTimeout(() => u.onend?.(), 0);
  },
  pause: () => {},
  resume: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
};

// ── 音频生成：1 秒空音频，几乎瞬时 ──
vi.mock("../zipvoice-engine", () => ({
  isModelLoaded: () => true,
  loadModel: vi.fn(async () => {}),
  generateAudio: vi.fn(async (_t: string, _o: unknown, onChunk: (d: Float32Array) => void) => {
    await new Promise(r => setTimeout(r, 5));
    onChunk(new Float32Array(24000));
  }),
  resetWorker: vi.fn(),
}));

vi.mock("../server-engine", () => ({
  synthesizeServer: vi.fn(async () => ({ samples: new Float32Array(24000), sampleRate: 24000 })),
  cancelServerInference: vi.fn(async () => {}),
  // tts-manager 的错误分支用 `instanceof` 认它；桩里缺了这个类会在报错路径上
  // 再抛一个 TypeError，把真正的 onError 顶掉（这条是 B4 用例抓出来的）
  ServerInferenceTimeoutError: class ServerInferenceTimeoutError extends Error {},
}));

const chunks: TTSChunk[] = [
  { text: "第一段内容", index: 0, paragraphIndex: 0, paragraphIndices: [0], paragraphBreaks: [0] },
  { text: "第二段内容", index: 1, paragraphIndex: 1, paragraphIndices: [1], paragraphBreaks: [0] },
];

const flush = (ms: number) => new Promise(r => setTimeout(r, ms));

function makeCallbacks() {
  return {
    onPlay: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onStop: vi.fn(),
    onEnd: vi.fn(),
    onError: vi.fn(),
    onChunkStart: vi.fn(),
    onChunkEnd: vi.fn(),
    onParagraphChange: vi.fn(),
    onFallback: vi.fn(),
    onModelProgress: vi.fn(),
    onModelLoaded: vi.fn(),
    onPrepareProgress: vi.fn(),
    onBufferChange: vi.fn(),
    onGenerating: vi.fn(),
  };
}

beforeEach(() => {
  ctxState.state = "running";
  ctxState.resumeBehavior = "running";
  ctxState.createSourceCalls = 0;
  ctxState.resolveDeferredResume = null;
  ctxState.currentTime = 0;
  ctxState.naturalEndMs = 200;
  speechState.spoken = [];
  speechState.current = null;
  speechState.cancelFiresOnEnd = true;
  vi.clearAllMocks();
  // mock 工厂里的默认实现不会被 clearAllMocks 清掉；这里显式恢复，
  // 让"这一次让它失败"的用例不会把失败实现漏到下一支
  vi.mocked(loadModel).mockReset().mockResolvedValue(undefined);
  vi.mocked(generateAudio).mockReset().mockImplementation(async (_t, _o, onChunk) => {
    await new Promise(r => setTimeout(r, 5));
    onChunk?.(new Float32Array(24000));
  });
});

describe("R-41 Kokoro resume：AudioContext 挂起时必须放弃而非静默卡死", () => {
  it("R6D-3：resume 等待窗内按暂停 ⇒ 窗开之后不得出声（保持暂停，不建 source）", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    // 先正常暂停一次，再进 resume 等待窗（iOS 中断后按继续的那一形）
    manager.pause();
    await flush(10);
    ctxState.state = "suspended";
    ctxState.resumeBehavior = "deferred";
    const resuming = manager.resume();
    await flush(20);
    // 等待窗内用户**又**按了暂停：此刻没有 source 可停，pause() 只置 pauseRequested
    manager.pause();
    expect(manager.isPaused()).toBe(true);
    // 放行 resume：守卫缺席时这里会照常建 source 出声，UI 却停在暂停态
    ctxState.state = "running";
    ctxState.resolveDeferredResume?.();
    const ok = await resuming;
    expect(ok, "等待窗内的暂停要被如实消费（返回 false＝未恢复）").toBe(false);
    expect(ctxState.createSourceCalls, "窗开之后不许建新 source 出声").toBe(1);
    expect(manager.isPaused()).toBe(true);
    expect(cb.onResume).not.toHaveBeenCalled();
    manager.stop();
    await chain;
  });

  it("resume 被拒（context 仍 suspended）→ 不创建 source、保持暂停、返回 false；再次 resume 成功后继续朗读", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40); // 首段开播（mock 播 200ms）
    expect(cb.onPlay).toHaveBeenCalledTimes(1);
    expect(ctxState.createSourceCalls).toBe(1);

    manager.pause();
    await flush(10);
    expect(manager.isPaused()).toBe(true);

    // 模拟 iOS 音频中断后 resume 被拒：调用不报错但状态依旧 suspended
    ctxState.state = "suspended";
    ctxState.resumeBehavior = "stay-suspended";

    const sourcesBefore = ctxState.createSourceCalls;
    const ok = await manager.resume();
    expect(ok).toBe(false);
    expect(ctxState.createSourceCalls).toBe(sourcesBefore); // 关键：不得创建 source
    expect(manager.isPaused()).toBe(true);                   // 关键：不得谎报已恢复
    expect(cb.onResume).not.toHaveBeenCalled();

    // 用户点击页面后浏览器放行 → 第二次 resume 必须真正续播，链未损坏
    ctxState.state = "running";
    ctxState.resumeBehavior = "running";
    const ok2 = await manager.resume();
    expect(ok2).toBe(true);
    expect(ctxState.createSourceCalls).toBe(sourcesBefore + 1);
    expect(manager.isPaused()).toBe(false);

    await flush(300); // 首段从暂停点播完 → 推进到第二段
    expect(cb.onChunkEnd).toHaveBeenCalledWith(0, 2, 0);
    expect(cb.onEnd).not.toHaveBeenCalled(); // 第二段仍在读（未卡死）

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("resume() 整体 reject（NotAllowedError）→ 同样保持暂停，不留下挂死链", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    manager.pause();
    await flush(10);

    ctxState.state = "suspended";
    ctxState.resumeBehavior = "reject";
    expect(await manager.resume()).toBe(false);
    expect(manager.isPaused()).toBe(true);
    expect(ctxState.createSourceCalls).toBe(1);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("连点两下 resume → 只恢复一次，不叠两个 source 混播", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    manager.pause();
    await flush(10);
    expect(ctxState.createSourceCalls).toBe(1);

    // resume() 在飞行中（等待 ctx.resume 完成）——两次调用必须合并为一轮
    ctxState.state = "suspended";
    ctxState.resumeBehavior = "deferred";
    const p1 = manager.resume();
    const p2 = manager.resume();
    await flush(5);
    ctxState.state = "running";
    ctxState.resolveDeferredResume?.();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(ctxState.createSourceCalls).toBe(2); // 仅一个恢复用的 source

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  /**
   * R4-4：`playBuffer` 入口那次 resume 成功、紧接着浏览器又把 ctx 挂起 ⇒ `playOneBuffer`
   * 里那次 resume 被拒（resolve 了但状态仍 suspended）。旧形状里**报了错照样走 `onEnd`**：
   * 整章被"读"过去（每句都失败、每句都发一句错），而消息里那句「点一下页面任意处再继续」
   * 没有对应的停点 —— 同一件事在两层里两种行为（上面那条入口失败的路径是 `return`，会停）。
   */
  it("R4-4 报错那一层：没出声就得停下，不许照样推进下一句", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    // 制造那一形：`playBuffer` 入口看到 running（tryResumeContext 直接 true，不调 resume），
    // 紧接着 onPlay 里浏览器把 ctx 挂起 ⇒ `playOneBuffer` 里那次 resume 被拒。
    cb.onPlay.mockImplementation(() => {
      ctxState.state = "suspended";
      ctxState.resumeBehavior = "stay-suspended";
    });
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(120);

    expect(cb.onError, "这一句没出声必须报出来").toHaveBeenCalled();
    expect(String(cb.onError.mock.calls[0][0])).toContain("音频被浏览器按住");
    // R6D-6：这一类不许带 retryable——自动重试抓不到用户手势，三遍重试＝三遍全量重生成
    expect(cb.onError.mock.calls[0][1]).toEqual({ retryable: false });
    expect(cb.onChunkEnd, "报了错还照样推进：消息里那句『点一下再继续』没有对应的停点").not.toHaveBeenCalled();
    expect(cb.onEnd).not.toHaveBeenCalled();

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("暂停期间 stop() → 迟到的 resume 不得继续出声", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    manager.pause();
    await flush(10);

    ctxState.state = "suspended";
    ctxState.resumeBehavior = "deferred";
    const p = manager.resume();
    await flush(5);
    manager.stop();                       // 用户在 resume 飞行中按了停止
    ctxState.state = "running";
    ctxState.resolveDeferredResume?.();
    expect(await p).toBe(false);
    expect(ctxState.createSourceCalls).toBe(1); // 未新建播放源

    await chain;
    manager.destroy();
  }, 15000);
});

describe("R-42 Web Speech 暂停：cancel 触发的 onend 不得被当成播完", () => {
  it("pause() 后引擎补发 onend → 不推进 chunk、不朗读下一段、保持暂停", async () => {
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(150); // speak 内 60ms 延迟 + onstart
    expect(speechState.spoken.map(u => u.text)).toEqual(["第一段内容"]);
    expect(cb.onPlay).toHaveBeenCalled();

    manager.pause();
    await flush(150); // cancel → onend 已补发

    expect(speechState.spoken).toHaveLength(1);   // 关键：没有偷偷读第二段
    expect(cb.onChunkEnd).not.toHaveBeenCalled();
    expect(cb.onEnd).not.toHaveBeenCalled();
    expect(manager.isPaused()).toBe(true);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("pause → resume：从暂停处的那一段继续，而不是跳过或双重朗读", async () => {
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(150);
    manager.pause();
    await flush(150);

    const ok = await manager.resume();
    expect(ok).toBe(true);
    await flush(150);
    expect(speechState.spoken.map(u => u.text)).toEqual(["第一段内容", "第一段内容"]);
    expect(cb.onResume).toHaveBeenCalled();

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("cancel 不补发 onend 的浏览器（Chrome 行为）：暂停/恢复同样只推进一次", async () => {
    speechState.cancelFiresOnEnd = false;
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(150);
    manager.pause();
    await flush(80);
    expect(speechState.spoken).toHaveLength(1);
    const ok = await manager.resume();
    expect(ok).toBe(true);
    await flush(120);
    expect(speechState.spoken).toHaveLength(2);
    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);
});

/**
 * B4：Kokoro 加载/预生成失败时的降级与"不许干等"。
 *
 * 加载失败那一支旧代码已经会 onFallback，但没有任何判据：删掉降级、或者每段都
 * 重新 loadModel 一次，测试都还是绿的。预生成全失败则要立刻开播/报错，不许
 * 等到 60 秒无进展兜底才露头。
 */
describe("B4 Kokoro 失败路径", () => {
  it("zipvoice 模型加载失败 ⇒ 降级 Web Speech 并整章继续出声，模型只拉一次", async () => {
    vi.mocked(loadModel).mockRejectedValueOnce(new Error("wasm 加载失败"));
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});

    await flush(150);

    expect(cb.onFallback, "加载失败要明确告诉 UI 切走了引擎").toHaveBeenCalledWith("zipvoice", "webspeech");
    expect(speechState.spoken.map(u => u.text), "降级后整章要继续读，不是静静停住").toEqual(["第一段内容"]);
    expect(vi.mocked(loadModel), "降级后不该再反复拉几百 MB 的模型").toHaveBeenCalledTimes(1);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("zipvoice 停止 ⇒ 立刻 resetWorker（wasm 同步推理取消不了单次任务）", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);

    manager.stop();

    expect(vi.mocked(resetWorker), "不 terminate worker，CPU 会在后台把整章烧完").toHaveBeenCalled();
    await chain;
    manager.destroy();
  }, 15000);

  it("server 停止 ⇒ 取消服务端排队，且不误杀浏览器 worker", async () => {
    const manager = new TTSManager();
    manager.setEngine("server");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);

    manager.stop();

    expect(vi.mocked(cancelServerInference), "停止后服务器队列里的旧段必须作废").toHaveBeenCalled();
    expect(vi.mocked(resetWorker), "服务端推理不涉及浏览器 worker，不许顺手 terminate").not.toHaveBeenCalled();
    await chain;
    manager.destroy();
  }, 15000);

  it("播放中切音色：当前段不重启，旧预生成作废，下一段用新音色", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(2);
    vi.mocked(generateAudio).mockClear();
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(60);

    const before = vi.mocked(generateAudio).mock.calls.length;
    manager.setVoice("50");

    expect(vi.mocked(generateAudio).mock.calls.length, "切音色不许立刻重生成当前段").toBe(before);
    expect(cb.onBufferChange, "旧音色的预生成缓冲必须清空").toHaveBeenLastCalledWith(0);

    await flush(260); // 当前段 200ms 播完 → 下一段按新音色生成
    const fresh = vi.mocked(generateAudio).mock.calls.slice(before);
    expect(fresh.length, "下一段应当重新生成").toBeGreaterThan(0);
    expect(
      fresh.every((c) => (c[1] as { voice?: string }).voice === "50"),
      "下一段仍混进旧音色",
    ).toBe(true);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("server 切音色 ⇒ 取消服务端旧音色的排队请求", async () => {
    const manager = new TTSManager();
    manager.setEngine("server");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    vi.mocked(cancelServerInference).mockClear();

    manager.setVoice("50");

    expect(vi.mocked(cancelServerInference)).toHaveBeenCalledTimes(1);
    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("预生成 K 段全失败 ⇒ 立即开播并报错，不等 60s 无进展兜底", async () => {
    vi.mocked(generateAudio).mockRejectedValue(new Error("worker 挂了"));
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(2);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});

    await flush(400);

    expect(cb.onPrepareProgress).toHaveBeenLastCalledWith(0, 2);
    expect(cb.onError, "全失败要走错误回执，不许装成还在生成").toHaveBeenCalled();
    expect(cb.onPlay, "没有音频就不许报开播").not.toHaveBeenCalled();
    expect(cb.onChunkStart).toHaveBeenCalled(); // 失败后仍会尝试现场生成

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);
});

/**
 * A2：暂停中拖进度条。用户口径是"只挪位置、保持暂停"——旧实现 seekToChunk
 * 会清掉 userPaused 并立刻 speakNextChunk，UI 还显示暂停、声音已经出来。
 */
describe("A2 暂停中 seek：只挪位置，等 resume 才出声", () => {
  it("zipvoice：seek 后不生成/不播放，位置已挪；resume 从新位置开播", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    manager.pause();
    await flush(10);
    expect(manager.isPaused()).toBe(true);
    const sourcesBefore = ctxState.createSourceCalls;

    manager.seekToChunk(1);
    await flush(40);

    expect(manager.getCurrentChunkIndex()).toBe(1);
    expect(manager.isPaused(), "暂停意图不许被 seek 清掉").toBe(true);
    expect(ctxState.createSourceCalls, "暂停中 seek 不许偷偷开播").toBe(sourcesBefore);
    expect(cb.onChunkStart).not.toHaveBeenCalledWith(1, 2, 1);

    expect(await manager.resume()).toBe(true);
    expect(manager.isPaused()).toBe(false);
    await flush(40);
    expect(cb.onChunkStart).toHaveBeenLastCalledWith(1, 2, 1);
    expect(ctxState.createSourceCalls).toBe(sourcesBefore + 1);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("webspeech：seek 后不读新段；resume 才读，且读的是目标段", async () => {
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(150);
    manager.pause();
    await flush(150);
    const spokenBefore = speechState.spoken.length;

    manager.seekToChunk(1);
    await flush(150);

    expect(speechState.spoken, "暂停中 seek 不许出声").toHaveLength(spokenBefore);
    expect(manager.getCurrentChunkIndex()).toBe(1);
    expect(manager.isPaused()).toBe(true);

    expect(await manager.resume()).toBe(true);
    await flush(150);
    expect(speechState.spoken[speechState.spoken.length - 1]?.text).toBe("第二段内容");
    expect(cb.onChunkStart).toHaveBeenLastCalledWith(1, 2, 1);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  /**
   * 第七轮 P1#2：上一段播完、下一段还在预生成（分钟级窗口，zipvoice 常态）时
   * speakNextChunk 走 waitPrefetchDone 等待并已发 onGenerating(true)；此刻用户
   * 暂停再拖进度条 → seekToChunk 的 clearPrefetch 唤醒等待者，那条路径
   * `stopped → return` 早退——旧形状不发 onGenerating(false)，store.generating
   * 永久 true，播放栏卡死在"生成中"、播放键永久禁用（catch 分支发了，唯独这条漏了）。
   */
  it("P1#2：等预生成时暂停中 seek ⇒ onGenerating 必须收回 false，播放键不许卡死", async () => {
    // 持有器而非裸 let：TS 的控制流分析看不见闭包内的赋值，会把变量窄化成 null
    const gate: { release: (() => void) | null } = { release: null };
    vi.mocked(generateAudio).mockImplementation(async (t, _o, onChunk) => {
      if (String(t).includes("第二段")) {
        // 挂住不回：模拟 zipvoice 分钟级推理，等预生成的窗口要宽到能插进暂停+seek
        await new Promise<void>((r) => { gate.release = r; });
        onChunk?.(new Float32Array(24000));
        return;
      }
      await new Promise(r => setTimeout(r, 5));
      onChunk?.(new Float32Array(24000));
    });
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(1);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    // 等状态到位而不是死等毫秒：首段要"缓冲命中开播（200ms 自然播完）→ 进第二段等预生成"，
    // 开播前的引擎前摇有可变时长，固定 flush 会抢跑
    await vi.waitFor(() => expect(cb.onGenerating).toHaveBeenCalledWith(true), { timeout: 3000, interval: 20 });

    manager.pause();         // 暂停中……
    await flush(10);
    manager.seekToChunk(1);  // ……拖进度条（目标＝当前在生成的那段）
    await flush(40);

    expect(cb.onGenerating.mock.calls.at(-1),
      "seek 唤醒的早退必须收回生成中（旧形状 store.generating 永久 true）").toEqual([false]);

    manager.stop();
    await chain;
    manager.destroy();
    gate.release?.();
  }, 15000);
});

describe("Kokoro 调速与音量音高", () => {
  it("播放中改倍速 ⇒ 当前 chunk 用新参数重新生成，不混两套语速", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    const before = vi.mocked(generateAudio).mock.calls.length;

    manager.setPlaybackRate(1.5);
    await flush(60);

    expect(vi.mocked(generateAudio).mock.calls.length, "改倍速必须重生成当前 chunk").toBeGreaterThan(before);
    expect(manager.getCurrentChunkIndex()).toBe(0);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("暂停中改倍速 ⇒ 不擅自开播，只作废旧预生成", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    manager.pause();
    await flush(10);
    const before = vi.mocked(generateAudio).mock.calls.length;

    manager.setPlaybackRate(2);
    await flush(80);

    expect(vi.mocked(generateAudio).mock.calls.length, "暂停中 seek 会把会话直接播起来").toBe(before);
    expect(manager.isPaused()).toBe(true);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("音量/音高夹取后交给 Web Speech", async () => {
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    manager.setVolume(2);   // 夹到 1
    manager.setPitch(0.1);  // 夹到 0.5
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(90);

    const utterance = speechState.spoken.at(-1)!;
    expect(utterance.volume).toBe(1);
    expect(utterance.pitch).toBe(0.5);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);
});

describe("段落追踪与块级错误", () => {
  it("一个 chunk 内多段：按音频进度逐段上报，同一段不重复；暂停期间不推进", async () => {
    ctxState.naturalEndMs = 5000;
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chunk: TTSChunk = {
      text: "x".repeat(20), index: 0, paragraphIndex: 0,
      paragraphIndices: [0, 1], paragraphBreaks: [0, 10],
    };
    const chain = manager.speak([chunk], cb).catch(() => {});
    await flush(40);

    // 20 字 / 1 秒音频：0.2 秒≈第 4 字（第 1 段），0.8 秒≈第 16 字（第 2 段）
    ctxState.currentTime = 0.2;
    await flush(230);
    expect(cb.onParagraphChange).toHaveBeenLastCalledWith(0);
    ctxState.currentTime = 0.8;
    await flush(230);
    expect(cb.onParagraphChange).toHaveBeenLastCalledWith(1);

    const calls = cb.onParagraphChange.mock.calls.length;
    ctxState.currentTime = 1.2;
    await flush(230);
    expect(cb.onParagraphChange, "同一段反复上报＝每 200ms 刷一次 store").toHaveBeenCalledTimes(calls);

    manager.pause();
    ctxState.currentTime = 3.0;
    await flush(230);
    expect(cb.onParagraphChange, "暂停期间高亮不许继续走").toHaveBeenCalledTimes(calls);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);

  it("Web Speech 报错 ⇒ 交给 onError 一次，不推进 chunk", async () => {
    const manager = new TTSManager();
    manager.setEngine("webspeech");
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(90); // speak 有 60ms 的取消竞态延迟

    const utterance = speechState.spoken.at(-1)!;
    utterance.onerror?.({ error: "network" });

    expect(cb.onError).toHaveBeenCalledWith("network");
    expect(cb.onChunkEnd, "出错不是播完，不许推进下一段").not.toHaveBeenCalled();

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);
});

// 第八轮 P2：A2 盯的是「暂停后再 seek」；这一格是反序——seek 的 0ms 定时器已排进队，
// pause() 在定时器醒来前按下。旧形状 seekId++ 只写在 webspeech 的 else 分支里，
// zipvoice/server 的这枚定时器照常 speakNextChunk：UI 显示暂停、音频在响。
describe("第八轮 P2：seek 定时器醒来前暂停 ⇒ 不许开口（所有引擎都受 seekId 保护）", () => {
  it("zipvoice：seekToChunk 排进定时器后立刻 pause，定时器醒来不得生成/开播", async () => {
    const manager = new TTSManager();
    manager.setEngine("zipvoice");
    manager.setPrefetchCount(0);
    const cb = makeCallbacks();
    const chain = manager.speak(chunks, cb).catch(() => {});
    await flush(40);
    const sourcesBefore = ctxState.createSourceCalls;

    manager.seekToChunk(1);
    manager.pause();
    await flush(40);

    expect(manager.isPaused()).toBe(true);
    // onChunkStart 在 speakNextChunk 入口就喊（早于生成）——定时器醒来开走了它必然已喊出
    expect(cb.onChunkStart, "pause 不 bump seekId ⇒ 0ms 定时器醒来照常 speakNextChunk（UI 暂停而播放链在走）").not.toHaveBeenCalledWith(1, 2, 1);
    expect(ctxState.createSourceCalls, "也不许真的开播").toBe(sourcesBefore);

    manager.stop();
    await chain;
    manager.destroy();
  }, 15000);
});
