/**
 * TTS 断点恢复：判的是**真 hook**（旧文件自写了一份 save/load，产品逻辑删掉它照样绿）。
 *
 * 产品口径：断点按用户分键存（`novel-reader-tts-position:<user>`），老全局键只读不写；
 * 恢复时按原始段落号找 chunk，从那个 chunk 起播。这里钉五格：
 *   ① 新键里的段落 → 从包含它的 chunk 起播
 *   ② 新键没有 → 回退老全局键（老断点迁移前的一次兼容）
 *   ③ 两把键都在 → 新键优先（读老键会把人送回上一位读者的位置）
 *   ④ 书/章对不上、JSON 坏了 → 从第一段起播，不抛
 *   ⑤ 停止时只写新键，老全局键不许被重新写出来（否则下一位用户会读到）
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
  const speakCalls: CapturedChunk[][] = [];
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
      (callbacks.onPlay as (() => void) | undefined)?.();
    }
    pause() {}
    async resume() { return true; }
    stop() {}
    destroy() {}
    getCurrentGenerationId() { return 0; }
    getCurrentChunkIndex() { return 0; }
    seekToChunk() {}
    isPlaying() { return false; }
    isPaused() { return false; }
  }
  return { speakCalls, MockTTSManager: MockTTSManagerImpl };
});

vi.mock("@/tts/tts-manager", () => ({ TTSManager: h.MockTTSManager }));

const USER = "alice";
const NOVEL = "novel-pos";
const CHAPTER = 2;
/** 新键（真产品写的那把） */
const newKey = () => `novel-reader-tts-position:${USER}`;
/** 历史全局键 */
const LEGACY = "novel-reader-tts-position";

/** 每段约 36 字：按 prepareTextForTTS 的合并规则，9 段会并成「4+4+1」三个 chunk */
const PARAGRAPHS = Array.from({ length: 9 }, (_, i) =>
  `第${i}段：这是一段用于测试朗读断点恢复的正文内容，长度刚好四十个字左右。`
);
const CONTENT = PARAGRAPHS.join("\n");

function save(key: string, novelId: string, chapterIndex: number, paragraph: number) {
  localStorage.setItem(key, JSON.stringify({ novelId, chapterIndex, paragraph }));
}

function lastSpoken(): CapturedChunk[] {
  return h.speakCalls[h.speakCalls.length - 1];
}

async function playOnce() {
  const hook = renderHook(() =>
    useAudioPlayer({ chapterContent: CONTENT, chapterIndex: CHAPTER, novelId: NOVEL })
  );
  await act(async () => { await hook.result.current.play(); });
  return hook;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  h.speakCalls.length = 0;
  useTTSStore.getState().reset();
  useTTSStore.setState({
    playing: false, paused: false, generating: false,
    currentNovelId: null, currentChapterIndex: null,
    currentParagraph: 0, totalParagraphs: 0,
    autoNextChapter: false, engine: "webspeech",
  });
});

afterEach(() => {
  useTTSStore.getState().reset();
});

describe("TTS 断点恢复（真 hook）", () => {
  it("新键里的段落号 → 从包含它的 chunk 起播，不是从第一段", async () => {
    save(newKey(), NOVEL, CHAPTER, 5);
    await playOnce();

    const chunks = lastSpoken();
    expect(chunks.length, "从第 5 段起播时应跳过前面的 chunk").toBeLessThan(3);
    expect(chunks[0].paragraphIndices, "起始 chunk 必须覆盖第 5 段").toContain(5);
    expect(chunks[0].paragraphIndices, "不许仍从第 1 段起播").not.toContain(0);
  });

  it("新键没有 → 回退老全局键（老断点迁移前的一次兼容）", async () => {
    save(LEGACY, NOVEL, CHAPTER, 5);
    await playOnce();

    const chunks = lastSpoken();
    expect(chunks[0].paragraphIndices).toContain(5);
    expect(chunks[0].paragraphIndices).not.toContain(0);
  });

  it("两把键都在 → 新键优先（读老键会把人送回上一位读者的位置）", async () => {
    save(newKey(), NOVEL, CHAPTER, 0);
    save(LEGACY, NOVEL, CHAPTER, 5);
    await playOnce();

    const chunks = lastSpoken();
    expect(chunks[0].paragraphIndices, "新键说第 0 段，就必须从第 0 段起播").toContain(0);
  });

  it("书对不上 → 从第一段起播", async () => {
    save(newKey(), "another-novel", CHAPTER, 5);
    await playOnce();

    expect(lastSpoken()[0].paragraphIndices).toContain(0);
  });

  it("章对不上 → 从第一段起播", async () => {
    save(newKey(), NOVEL, CHAPTER + 1, 5);
    await playOnce();

    expect(lastSpoken()[0].paragraphIndices).toContain(0);
  });

  it("JSON 坏了 → 从第一段起播，不抛", async () => {
    localStorage.setItem(newKey(), "{not-json");
    await expect(playOnce()).resolves.toBeTruthy();

    expect(lastSpoken()[0].paragraphIndices).toContain(0);
  });

  it("停止时只写新键，老全局键不许被重新写出来", async () => {
    const hook = await playOnce();
    // 模拟已经读到第 3 段
    act(() => { useTTSStore.getState().setParagraphProgress(3, 9); });

    act(() => { hook.result.current.stop(); });

    const written = JSON.parse(localStorage.getItem(newKey()) || "null");
    expect(written, "停止必须把当前段写进按用户分键的那把").toMatchObject({
      novelId: NOVEL,
      chapterIndex: CHAPTER,
      paragraph: 3,
    });
    expect(localStorage.getItem(LEGACY), "写老键会让下一位用户读到这里的位置").toBeNull();
  });
});
