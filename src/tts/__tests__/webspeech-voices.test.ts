/**
 * B4：Web Speech 语音列表异步。
 *
 * `getVoices()` 在桌面 Chrome 首次调用常是空数组，列表要等 `voiceschanged`；
 * Android 部分版本则永远为空（但 speak 正常）。旧实现只有"等事件或 10s 超时"，
 * 没有判据——把 Android 早退删掉，手机端每次开读会白等 10 秒。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WebSpeechTTSEngine } from "../tts-manager";

let voices: SpeechSynthesisVoice[] = [];
const listeners = new Set<() => void>();

const fakeSpeech = {
  getVoices: () => voices,
  addEventListener: (type: string, fn: () => void) => {
    if (type === "voiceschanged") listeners.add(fn);
  },
  removeEventListener: (type: string, fn: () => void) => {
    if (type === "voiceschanged") listeners.delete(fn);
  },
};

const v = (uri: string, name = uri): SpeechSynthesisVoice =>
  ({ voiceURI: uri, name, lang: "zh-CN", localService: true, default: false }) as SpeechSynthesisVoice;

function fireVoicesChanged() {
  for (const fn of [...listeners]) fn();
}

beforeEach(() => {
  voices = [];
  listeners.clear();
  vi.stubGlobal("speechSynthesis", fakeSpeech);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("B4｜waitForVoices", () => {
  it("Android 不提供语音列表 ⇒ 立即返回当前列表，不许等 10 秒", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)" });
    vi.useFakeTimers();
    const engine = new WebSpeechTTSEngine();

    const result = await engine.waitForVoices();
    expect(result).toEqual([]);
    // 还在假时钟 0ms：只要没有 10s 定时器被创建，这个 await 就是即时完成的
    expect(vi.getTimerCount()).toBe(0);
  });

  it("列表已经在了 ⇒ 立即返回，不挂监听", async () => {
    voices = [v("v1", "晓晓")];
    const engine = new WebSpeechTTSEngine();
    const result = await engine.waitForVoices();
    expect(result.map((x) => x.voiceURI)).toEqual(["v1"]);
    expect(listeners.size).toBe(0);
  });

  it("首次为空 ⇒ 等 voiceschanged 后返回全量，并把待选音色选上", async () => {
    const engine = new WebSpeechTTSEngine();
    engine.setVoice("v2");
    const pending = engine.waitForVoices();

    voices = [v("v1", "晓晓"), v("v2", "云希")];
    fireVoicesChanged();
    const result = await pending;

    expect(result.map((x) => x.voiceURI)).toEqual(["v1", "v2"]);
    expect((engine as unknown as { voice: SpeechSynthesisVoice | null }).voice?.voiceURI,
      "列表异步回来时要把用户选的音色真正装上").toBe("v2");
    expect(listeners.size, "事件到了要摘监听").toBe(0);
  });

  it("一直没有 voiceschanged ⇒ 10 秒超时返回空列表，且清掉监听/轮询", async () => {
    vi.useFakeTimers();
    const engine = new WebSpeechTTSEngine();
    const pending = engine.waitForVoices();

    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled, "9.999 秒时还不许提前返回").toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual([]);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount(), "超时后轮询也要停").toBe(0);
  });
});
