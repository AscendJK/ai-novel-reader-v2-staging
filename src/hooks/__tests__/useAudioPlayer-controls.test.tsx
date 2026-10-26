/**
 * 朗读控制面：暂停/续播、跳段、出错自动重试。
 *
 * 这些格子的共同点是「坏了不报错，只是悄悄不对」：
 *  - iOS 来电/锁屏后 `resume()` 被拒，旧代码照样把 UI 置成“在播”，实际无声且链已挂死；
 *  - 生成间隙 `isPlaying=false`，不把暂停意图传下去，下一段生成完会自己出声；
 *  - 服务端推理超时（`retryable=false`）再自动重试，只会把排队越拖越长；
 *  - 跳段用全量数组算出的绝对索引，恢复断点后 manager 里是切片数组，不减偏移会跳过头。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useAudioPlayer } from "../useAudioPlayer";
import { useTTSStore } from "@/stores/tts-store";

interface CapturedChunk {
  text: string;
  paragraphIndex: number;
  paragraphIndices: number[];
  paragraphBreaks: number[];
}

const h = vi.hoisted(() => {
  const state = {
    playing: false,
    paused: false,
    resumeResult: true,
    generation: 1,
    currentChunk: 0,
    pauseCalls: 0,
    seekCalls: [] as number[],
    replaceCalls: [] as number[],
  };
  const speakCalls: CapturedChunk[][] = [];
  let lastCallbacks: Record<string, unknown> = {};
  class MockTTSManagerImpl {
    setEngine() {}
    setVoice() {}
    setSpeed() {}
    setPlaybackRate() {}
    setPitch() {}
    setPrefetchCount() {}
    skipPrepare() {}
    prewarmZipVoiceAudio() {}
    async speak(chunks: CapturedChunk[], callbacks: Record<string, unknown>) {
      speakCalls.push(chunks);
      lastCallbacks = callbacks;
      (callbacks.onPlay as (() => void) | undefined)?.();
    }
    pause() { state.pauseCalls += 1; }
    async resume() { return state.resumeResult; }
    stop() {}
    destroy() {}
    getCurrentGenerationId() { return state.generation; }
    getCurrentChunkIndex() { return state.currentChunk; }
    seekToChunk(i: number) { state.seekCalls.push(i); }
    replaceChunksAndSeek(_chunks: CapturedChunk[], i: number) { state.replaceCalls.push(i); }
    isPlaying() { return state.playing; }
    isPaused() { return state.paused; }
  }
  return {
    state,
    speakCalls,
    callbacks: () => lastCallbacks,
    MockTTSManager: MockTTSManagerImpl,
  };
});

vi.mock("@/tts/tts-manager", () => ({ TTSManager: h.MockTTSManager }));
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));

import { showToast } from "@/lib/toast-store";

const USER = "bob";
const NOVEL = "novel-ctl";
const CHAPTER = 0;
const mediaHandlers: Record<string, (() => void) | null> = {};
const PARAGRAPHS = Array.from({ length: 9 }, (_, i) =>
  `第${i}段：这是一段用于测试朗读控制面的正文内容，长度刚好四十个字左右。`
);
const CONTENT = PARAGRAPHS.join("\n");

function setup() {
  return renderHook(() =>
    useAudioPlayer({ chapterContent: CONTENT, chapterIndex: CHAPTER, novelId: NOVEL })
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  h.speakCalls.length = 0;
  Object.assign(h.state, {
    playing: false, paused: false, resumeResult: true, generation: 1,
    currentChunk: 0, pauseCalls: 0, seekCalls: [], replaceCalls: [],
  });
  vi.mocked(showToast).mockClear();
  useTTSStore.getState().reset();
  useTTSStore.setState({
    playing: false, paused: false, generating: false,
    currentNovelId: null, currentChapterIndex: null,
    currentParagraph: 0, totalParagraphs: 0,
    autoNextChapter: false, engine: "webspeech",
  });
  for (const k of Object.keys(mediaHandlers)) delete mediaHandlers[k];
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      metadata: null,
      setActionHandler: (action: string, handler: (() => void) | null) => { mediaHandlers[action] = handler; },
    },
  });
  (globalThis as Record<string, unknown>).MediaMetadata = class {};
});

afterEach(() => {
  vi.useRealTimers();
  useTTSStore.getState().reset();
});

describe("暂停 / 续播", () => {
  it("resume 被浏览器拒绝 ⇒ 保持暂停并提示，绝不把 UI 置成正在播放", async () => {
    const hook = setup();
    // 挂载 effect 会先 reset 一次状态，所以暂停态要在挂载之后摆
    h.state.paused = true;
    h.state.resumeResult = false;
    act(() => { useTTSStore.setState({ paused: true }); });

    await act(async () => { await hook.result.current.togglePause(); });

    expect(useTTSStore.getState().paused, "UI 必须停在暂停态").toBe(true);
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("浏览器阻止了音频播放"),
      "warn",
    );
  });

  it("resume 成功 ⇒ 解除暂停", async () => {
    const hook = setup();
    h.state.paused = true;
    h.state.resumeResult = true;
    act(() => { useTTSStore.setState({ paused: true }); });

    await act(async () => { await hook.result.current.togglePause(); });

    expect(useTTSStore.getState().paused).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("生成间隙（isPlaying=false 但 generating=true）按暂停也要把意图传给引擎", async () => {
    const hook = setup();
    h.state.playing = false;
    act(() => { useTTSStore.setState({ generating: true }); });

    await act(async () => { await hook.result.current.togglePause(); });

    expect(h.state.pauseCalls, "不传下去，下一段生成完会自己出声").toBe(1);
    expect(useTTSStore.getState().paused).toBe(true);
  });
});

describe("出错自动重试", () => {
  it("可重试错误 ⇒ 2 秒后从当前 chunk 续上，并显示自动重试 1/3", async () => {
    vi.useFakeTimers();
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    // 挂载那一发 rAF 会清一次 error；先让它跑掉，否则会把刚写进去的错误抹掉
    await act(async () => { vi.advanceTimersByTime(50); });

    act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)("boom", { retryable: true }); });
    expect(hook.result.current.error).toContain("自动重试 1/3");
    expect(hook.result.current.retryCount).toBe(1);

    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(h.state.seekCalls).toEqual([0]);
  });

  it("retryable=false（服务端推理超时）⇒ 一次都不重试，直接把错误交给用户", async () => {
    vi.useFakeTimers();
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    await act(async () => { vi.advanceTimersByTime(50); });

    act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)("服务端推理超时", { retryable: false }); });
    await act(async () => { vi.advanceTimersByTime(10_000); });

    expect(h.state.seekCalls).toHaveLength(0);
    expect(hook.result.current.error).toBe("服务端推理超时");
    expect(showToast).toHaveBeenCalledWith("朗读出错: 服务端推理超时", "warn");
  });

  it("连续可重试错误最多三发：第四发不再排重试，改为报错", async () => {
    vi.useFakeTimers();
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    await act(async () => { vi.advanceTimersByTime(50); });

    for (let i = 1; i <= 3; i++) {
      act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)(`boom-${i}`, { retryable: true }); });
      expect(hook.result.current.retryCount).toBe(i);
      await act(async () => { vi.advanceTimersByTime(2000); });
    }
    expect(h.state.seekCalls).toHaveLength(3);

    act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)("boom-4", { retryable: true }); });
    await act(async () => { vi.advanceTimersByTime(10_000); });

    expect(h.state.seekCalls, "第四发不许再续").toHaveLength(3);
    expect(hook.result.current.error).toBe("boom-4");
    expect(showToast).toHaveBeenCalledWith("朗读出错: boom-4", "warn");
  });

  it("R6D-4：手动重试成功（onPlay 到达）⇒ 重试计数归零，下一次瞬时错误还能自动自愈", async () => {
    vi.useFakeTimers();
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    await act(async () => { vi.advanceTimersByTime(50); });

    // 吃满 3 次自动重试
    for (let i = 1; i <= 3; i++) {
      act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)(`boom-${i}`, { retryable: true }); });
      await act(async () => { vi.advanceTimersByTime(2000); });
    }
    // 用户点重试成功：onPlay 到达（真相射进来的那一刻）
    act(() => { (h.callbacks().onPlay as () => void)(); });
    expect(hook.result.current.retryCount, "成功之后计数必须归零").toBe(0);

    // 同一章内再来一次瞬时错误：必须还能自动重试（1/3），不许直接弹红
    act(() => { (h.callbacks().onError as (e: string, i: unknown) => void)("again", { retryable: true }); });
    expect(hook.result.current.error, "归零后下一发瞬时错误该走自动重试，不该直接弹红").toContain("自动重试 1/3");
  });
});

describe("空章早退（R6D-5）", () => {
  it("整章清洗后无一段可朗读 ⇒ 有看得见的提示，不许点了毫无反应", async () => {
    vi.spyOn(await import("@/tts/text-preprocess"), "prepareTextForTTS").mockReturnValue([]);
    vi.useFakeTimers();
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    vi.restoreAllMocks();
    expect(showToast, "空章早退不许静默").toHaveBeenCalledWith(
      expect.stringContaining("没有可朗读的内容"),
      "warn",
    );
    expect(useTTSStore.getState().generating, "生成态必须收掉，不许永远转圈").toBe(false);
  });
});

describe("管理器回调同步到 store", () => {
  it("引擎回退 ⇒ store 跟着换到新引擎，下载态收掉", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    act(() => { useTTSStore.setState({ engine: "server", modelDownloading: true }); });

    act(() => {
      (h.callbacks().onFallback as (from: string, to: string) => void)("server", "webspeech");
    });

    expect(useTTSStore.getState().engine).toBe("webspeech");
    expect(useTTSStore.getState().modelDownloading).toBe(false);
  });

  it("模型下载进度上屏；加载完成把 downloaded 置真、下载态归零", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });

    act(() => {
      (h.callbacks().onModelProgress as (p: number) => void)(42);
    });
    expect(useTTSStore.getState().modelDownloading).toBe(true);
    expect(useTTSStore.getState().modelDownloadProgress).toBe(42);

    act(() => { (h.callbacks().onModelLoaded as () => void)(); });
    expect(useTTSStore.getState().modelDownloaded).toBe(true);
    expect(useTTSStore.getState().modelDownloading).toBe(false);
  });

  it("onStop ⇒ 播放/生成状态归零，错误条清掉", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    act(() => {
      (h.callbacks().onError as (e: string, i: unknown) => void)("服务端超时", { retryable: false });
      useTTSStore.setState({ playing: true, generating: true });
    });
    expect(hook.result.current.error).toBe("服务端超时");

    act(() => { (h.callbacks().onStop as () => void)(); });

    expect(useTTSStore.getState().playing).toBe(false);
    expect(useTTSStore.getState().generating).toBe(false);
    expect(hook.result.current.error).toBeNull();
  });
});

describe("跳到指定段落", () => {
  it("正在播/已暂停 ⇒ 把原始段落号换算成 chunk，seek 到对应位置并立刻上报高亮", async () => {
    h.state.playing = true;
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    h.state.seekCalls.length = 0;

    act(() => { hook.result.current.seekToParagraph(5); });

    // 9 段按 4+4+1 合并，第 5 段在第二个 chunk
    expect(h.state.seekCalls).toEqual([1]);
    expect(useTTSStore.getState().currentParagraph).toBe(5);
  });

  it("续播后向前 seek：把全量 chunk 换回管理器，索引不再被钳到续播点", async () => {
    localStorage.setItem(`novel-reader-tts-position:${USER}`, JSON.stringify({ novelId: NOVEL, chapterIndex: CHAPTER, paragraph: 5 }));
    h.state.playing = true;
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    // 续播从第 5 段所在 chunk 开始 ⇒ 管理器里只有切片；向前 seek 到第 1 段（绝对 chunk 0）
    h.state.seekCalls.length = 0;
    h.state.replaceCalls.length = 0;

    act(() => { hook.result.current.seekToParagraph(1); });

    expect(h.state.replaceCalls, "切片里没有 chunk 0，必须换回全量再跳").toEqual([0]);
    expect(useTTSStore.getState().currentParagraph).toBe(1);
    // 换回全量之后偏移归零：再往后 seek 用绝对索引，不再减续播偏移
    act(() => { hook.result.current.seekToParagraph(5); });
    expect(h.state.seekCalls).toEqual([1]);
  });

  it("暂停中向前 seek：换 chunk 后仍保持暂停，不许自己出声", async () => {
    localStorage.setItem(`novel-reader-tts-position:${USER}`, JSON.stringify({ novelId: NOVEL, chapterIndex: CHAPTER, paragraph: 5 }));
    h.state.playing = false;
    h.state.paused = true;
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    act(() => { useTTSStore.setState({ paused: true }); });
    h.state.replaceCalls.length = 0;

    act(() => { hook.result.current.seekToParagraph(1); });

    expect(h.state.replaceCalls).toEqual([0]);
    expect(useTTSStore.getState().paused, "seek 只挪位置，不许把暂停态改成播放").toBe(true);
  });

  it("还没开播 ⇒ 不 seek，先把位置写进本机断点再开播", async () => {    const hook = setup();
    act(() => { hook.result.current.seekToParagraph(5); });
    await act(async () => { await Promise.resolve(); });

    expect(h.state.seekCalls).toHaveLength(0);
    expect(h.speakCalls.length).toBeGreaterThan(0);
    const saved = JSON.parse(localStorage.getItem(`novel-reader-tts-position:${USER}`) || "null");
    expect(saved).toMatchObject({ novelId: NOVEL, chapterIndex: CHAPTER, paragraph: 5 });
  });
});

describe("锁屏 / 通知栏", () => {
  it("暂停时按 play：只续播，不从整章重新 speak", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    h.speakCalls.length = 0;
    h.state.paused = true;
    h.state.playing = false;
    act(() => { useTTSStore.setState({ paused: true, playing: false, generating: false }); });

    await act(async () => {
      mediaHandlers.play?.();
      await Promise.resolve();
    });

    expect(useTTSStore.getState().paused).toBe(false);
    expect(h.speakCalls, "锁屏 play 不许重播整章").toHaveLength(0);
  });

  it("播放中按 pause 只暂停；已暂停再按 pause 不许自己出声", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.play(); });
    h.state.playing = true;
    h.state.paused = false;
    act(() => { useTTSStore.setState({ paused: false, playing: true, generating: false }); });

    act(() => { mediaHandlers.pause?.(); });
    expect(h.state.pauseCalls).toBe(1);
    expect(useTTSStore.getState().paused).toBe(true);

    h.state.paused = true;
    act(() => { mediaHandlers.pause?.(); });
    expect(h.state.pauseCalls, "已经暂停时 pause 不能是 toggle").toBe(1);
  });
});
