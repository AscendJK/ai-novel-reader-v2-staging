/**
 * 两级超时预算（直连 / 代理）
 *
 * 用户看到的症状：点“生成”之后界面转圈好几分钟，像是程序死了。根因是两条腿各自
 * 拿 120 秒预算串起来跑——直连挂满 120 秒才让位给代理，代理再挂 120 秒，最坏 240 秒。
 * 直连在这里只是“探路”（能不能不经过后端打通厂商），所以它的预算必须短得多；
 * 但非流式请求的响应头要等整段生成完才回来，给它短预算会造成直连白打一次 +
 * 代理重打一次（双份 token），所以那条腿不许缩。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createOpenAIProvider } from "../providers/openai";
import { createAnthropicProvider } from "../providers/anthropic";

const openaiConfig = {
  id: "t-openai",
  format: "openai" as const,
  name: "T",
  apiKey: "sk-test",
  baseUrl: "https://api.example.com/v1",
  model: "m",
};
const anthropicConfig = { ...openaiConfig, id: "t-anthropic", format: "anthropic" as const };

const STREAM_REQ = { messages: [{ role: "user" as const, content: "hi" }], stream: true };
const JSON_REQ = { messages: [{ role: "user" as const, content: "hi" }], stream: false };

const OPENAI_OK = { choices: [{ message: { role: "assistant", content: "代理拿回来的" } }] };

/** 两条腿的绝对时间线：直连 0s 起，代理在直连让位后才起 */
const DIRECT_STREAM_MS = 30_000;
const LEG_MS = 120_000;

/** 记下发给 fetch 的 signal，永不主动响应；abort 时才 reject（模拟网关黑洞：连上但没回音） */
function hangingFetch() {
  const calls: { url: string; signal?: AbortSignal | null }[] = [];
  const fn = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    const signal = init?.signal;
    calls.push({ url: u, signal });
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(new DOMException("This operation was aborted", "AbortError"));
      if (!signal) return;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  });
  return { fn, calls };
}

const isProxy = (u: string | undefined) => !!u && u.includes("/api/proxy/chat");

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-token", "a-token"); // 有 token 才会走“直连→代理”两条腿
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("直连只当探路", () => {
  it("流式请求：直连在 30 秒让位给代理，而不是等满 120 秒", async () => {
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createOpenAIProvider(openaiConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS - 1_000);
    expect(calls.length).toBe(1);
    expect(calls[0].signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000); // 跨过 30 秒
    expect(calls[0].signal?.aborted).toBe(true);
    expect(isProxy(calls[1]?.url)).toBe(true);
  });

  it("代理那条腿保留 120 秒预算（它才是真正干活的一条）", async () => {
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createOpenAIProvider(openaiConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS + 1_000); // 直连让位，代理起跑
    const proxyCall = calls.find((c) => isProxy(c.url));
    expect(proxyCall).toBeTruthy();

    // 代理只跑了 1 秒——不许借用直连剩下的时间，也不许提前掐
    await vi.advanceTimersByTimeAsync(LEG_MS - 2_000);
    expect(proxyCall?.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(3_000); // 代理累计过 120 秒
    expect(proxyCall?.signal?.aborted).toBe(true);
  });

  it("非流式直连不许缩到 30 秒：整段生成完才回头，缩了会白打一次多花一份 token", async () => {
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createOpenAIProvider(openaiConfig).chat(JSON_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS + 1_000);
    expect(calls.length).toBe(1);
    expect(calls[0].signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(LEG_MS - DIRECT_STREAM_MS + 1_000);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("直连超时之后代理成功：用户拿到代理的结果", async () => {
    const hanging = hangingFetch();
    globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (isProxy(u)) {
        return Promise.resolve(
          new Response(JSON.stringify(OPENAI_OK), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      return hanging.fn(u, init);
    });

    const pending = createOpenAIProvider(openaiConfig).chat(STREAM_REQ);
    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS + 1_000);
    expect((await pending).content).toBe("代理拿回来的");
  });

  it("超时错误点名是哪条腿（否则用户会去查一个没坏的后端）", async () => {
    const { fn } = hangingFetch();
    globalThis.fetch = fn;
    // 两条腿都挂满：报的是直连那条（30 秒），因为根因在它；代理那条的失败按既有行为丢弃
    const pending = createOpenAIProvider(openaiConfig)
      .chat(STREAM_REQ)
      .then(() => null, (e: unknown) => e as Error);
    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS + LEG_MS + 2_000);
    const err = await pending;
    expect(err?.message).toMatch(/直连/);
    expect(err?.message).toMatch(new RegExp(`${DIRECT_STREAM_MS / 1000}\\s*秒`));
  });
});

describe("anthropic 同一套预算", () => {
  it("流式直连 30 秒让位，代理再等满自己的 120 秒", async () => {
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createAnthropicProvider(anthropicConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS + 1_000);
    expect(calls[0].signal?.aborted).toBe(true);
    const proxyCall = calls.find((c) => isProxy(c.url));
    expect(proxyCall?.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(LEG_MS - 1_000);
    expect(proxyCall?.signal?.aborted).toBe(true);
  });
});

/**
 * 第八轮 P1#8：直连短预算的语义是"让位给代理"——**没有代理腿**（离线/未登录）时
 * 让位毫无意义：思考模型 30 秒不回响应头是常态，整发直接死且没有第二条腿兜底。
 * 这种形状必须用长预算。（代理在场的双倍计费取舍维持原判：厂商已收下的那一发
 * 停不掉，可用性优先——台账记档。）
 */
describe("第八轮 P1#8：没有代理腿 ⇒ 直连不缩预算", () => {
  it("openai 未登录流式：30 秒不许 abort，120 秒才让位", async () => {
    localStorage.removeItem("sync-token");
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createOpenAIProvider(openaiConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS);
    expect(calls[0].signal?.aborted, "没第二条腿还缩预算＝思考模型整发必死").toBe(false);
    await vi.advanceTimersByTimeAsync(LEG_MS - DIRECT_STREAM_MS);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("anthropic 未登录流式：同一条规矩", async () => {
    localStorage.removeItem("sync-token");
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createAnthropicProvider(anthropicConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS);
    expect(calls[0].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(LEG_MS - DIRECT_STREAM_MS);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("对照臂：有 token 时 30 秒照旧让位给代理（不许被长预算波及）", async () => {
    localStorage.setItem("sync-token", "a-token");
    const { fn, calls } = hangingFetch();
    globalThis.fetch = fn;
    void createOpenAIProvider(openaiConfig).chat(STREAM_REQ).catch(() => {});

    await vi.advanceTimersByTimeAsync(DIRECT_STREAM_MS);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls.some((c) => isProxy(c.url)), "直连让位后代理必须接手").toBe(true);
  });
});
