/**
 * Web Speech 那一档的状态机（TTSManager 里引擎=webspeech 时真正干活的那只手）。
 * 三条行为都有"用户会疼"的后果，此前没有判据：
 * ① 不支持时**必须报错**（静默不响＝点了播放没反应）；
 * ② `speak` 延迟 60ms 再交给系统（Chrome `cancel()` 后立刻 `speak()` 会被忽略）——
 *    而这段时间里按了停止，就不能再出声；
 * ③ `stop()` 要摘掉当前 utterance 的回调（Firefox/部分 WebView 对 cancel 补发 onend，
 *    留着会被当成"自然播完"→ 暂停后自动接着念下一段）；
 * ④ 段落追踪：同段内多个 boundary 不重复上报；跨段才上报；
 * ⑤ 系统不给 boundary（部分 Android）⇒ 1.5s 后按时间估算降级。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

class FakeUtterance {
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onboundary: ((e: { charIndex: number }) => void) | null = null;
  rate = 1; volume = 1; pitch = 1; lang = ""; voice: unknown = null;
  text: string;
  constructor(text: string) { this.text = text; }
}

const synth = {
  speaking: false,
  paused: false,
  speak: vi.fn(),
  cancel: vi.fn(),
  getVoices: vi.fn(() => [] as unknown[]),
};

async function makeEngine() {
  vi.resetModules();
  const mod = await import("../tts-manager");
  return new mod.WebSpeechTTSEngine();
}

beforeEach(() => {
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance as never);
  vi.stubGlobal("speechSynthesis", synth as never);
  synth.speak.mockReset();
  synth.cancel.mockReset();
  synth.speaking = false;
  synth.paused = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

const callbacks = () => ({ onPlay: vi.fn(), onEnd: vi.fn(), onError: vi.fn(), onParagraphChange: vi.fn() });

describe("WebSpeechTTSEngine 的状态机", () => {
  it("引擎不支持（没有 speechSynthesis）⇒ 立刻报「Web Speech API 不可用」，不装样子", async () => {
    vi.unstubAllGlobals();
    vi.resetModules();
    const mod = await import("../tts-manager");
    const eng = new mod.WebSpeechTTSEngine();
    const cb = callbacks();
    eng.speak("正文", 1, 1, 1, cb);
    expect(cb.onError).toHaveBeenCalledWith("Web Speech API 不可用");
    expect(cb.onPlay).not.toHaveBeenCalled();
  });

  it("speak 延迟 60ms 才交给系统（Chrome cancel→speak 竞态）；这期间 stop 了就不能再出声", async () => {
    vi.useFakeTimers();
    const eng = await makeEngine();
    const cb = callbacks();
    eng.speak("第一段", 1, 1, 1, cb);
    expect(synth.speak, "立刻 speak 会被 Chrome 丢掉，必须等一拍").not.toHaveBeenCalled();
    vi.advanceTimersByTime(59);
    expect(synth.speak).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(synth.speak).toHaveBeenCalledTimes(1);

    // 停止发生在 60ms 窗口内 ⇒ 定时器到点也不许再念（utterance 已被 null）
    synth.speak.mockClear();
    eng.speak("第二段", 1, 1, 1, cb);
    eng.stop();
    vi.advanceTimersByTime(100);
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it("stop() 摘掉旧回调：cancel 补发的 onend 不许被当成自然播完", async () => {
    vi.useFakeTimers();
    const eng = await makeEngine();
    const cb = callbacks();
    eng.speak("正文", 1, 1, 1, cb);
    vi.advanceTimersByTime(61);
    // 抓住交给系统的那只 utterance（stop 之后再触发它的 onend）
    const u = (synth.speak.mock.calls[0] as unknown as [FakeUtterance])[0];
    eng.stop();
    expect(u.onend).toBeNull();
    expect(u.onstart).toBeNull();
    expect(u.onerror).toBeNull();
    expect(synth.cancel).toHaveBeenCalled();
  });

  it("段落追踪：同段内多个 boundary 只报一次，跨段才再报", async () => {
    vi.useFakeTimers();
    const eng = await makeEngine();
    const cb = callbacks();
    // 两段：breaks=[0,10]（字符 0=第0段起点，10=第1段起点），indices=[0,1]
    eng.speak("一二三四五六七八九十甲乙丙", 1, 1, 1, cb, [0, 10], [0, 1]);
    vi.advanceTimersByTime(61);
    const u = (synth.speak.mock.calls[0] as unknown as [FakeUtterance])[0];
    u.onboundary?.({ charIndex: 3 });
    u.onboundary?.({ charIndex: 7 });
    expect(cb.onParagraphChange.mock.calls, "同段内不重复上报").toEqual([[0]]);
    u.onboundary?.({ charIndex: 12 });
    expect(cb.onParagraphChange.mock.calls).toEqual([[0], [1]]);
  });

  it("系统不给 boundary ⇒ 1.5s 后按时间估算降级，段落照样上报", async () => {
    vi.useFakeTimers();
    const eng = await makeEngine();
    const cb = callbacks();
    // 默认 4 字/秒：第 1 段 0–59 字、第 2 段从 60 字起 ⇒ 约 15 秒后应跨段
    const text = "甲".repeat(120);
    eng.speak(text, 1, 1, 1, cb, [0, 60], [0, 1]);
    vi.advanceTimersByTime(61);
    // 1.5s 检测窗过去仍没有 boundary ⇒ 降级定时器接管
    vi.advanceTimersByTime(1600);
    expect(cb.onParagraphChange).not.toHaveBeenCalled(); // 第 0 段内
    vi.advanceTimersByTime(15_000);
    expect(cb.onParagraphChange).toHaveBeenCalledWith(1);
  });

  it("describeSpeech 在不支持时说清「这档不支持」，不抛", async () => {
    vi.unstubAllGlobals();
    vi.resetModules();
    const mod = await import("../tts-manager");
    const eng = new mod.WebSpeechTTSEngine();
    expect(eng.describeSpeech()).toContain("不支持");
  });
});
