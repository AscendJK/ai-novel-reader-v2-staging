/**
 * 浏览器 TTS 资源准备的两只客户端手（服务端 SSE 与资源门已有判据，客户端解析这一半 0 次）：
 *  - `prepareTTS`：非 2xx / 无 body / SSE 帧跨 chunk 断行 / step / done / error；
 *  - `checkTTSCache`：三格状态映射，旧后端没有 `vocoderReady` 字段时按就绪（不许误拦）。
 *
 * 坏了的表现很静：SSE 断行没拼好 ⇒ 进度一帧都报不出来最后超时；旧后端兼容写反 ⇒
 * 明明资源齐全却一直判"未就绪"，浏览器推理永远开不了。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ apiFetch: m.apiFetch }));

import { prepareTTS, checkTTSCache } from "../zipvoice-engine";

function sse(chunks: string[]) {
  let i = 0;
  const enc = new TextEncoder();
  return {
    ok: true, status: 200,
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length
          ? { done: false, value: enc.encode(chunks[i++]) }
          : { done: true, value: undefined }),
      }),
    },
  } as never;
}

beforeEach(() => {
  m.apiFetch.mockReset();
});

describe("prepareTTS（SSE 客户端解析）", () => {
  it("非 2xx ⇒ 带状态码与 statusText，不去读 body", async () => {
    m.apiFetch.mockResolvedValue({ ok: false, status: 500, statusText: "Server Error", body: null } as never);

    await expect(prepareTTS(() => {}))
      .rejects.toThrow("服务器返回 500: Server Error");
  });

  it("响应没有 body ⇒ 明确报错", async () => {
    m.apiFetch.mockResolvedValue({ ok: true, status: 200, body: null } as never);
    await expect(prepareTTS(() => {})).rejects.toThrow("响应 body 为空");
  });

  it("SSE 帧跨 chunk 断行也能拼回来；step 上报、done 收尾", async () => {
    m.apiFetch.mockResolvedValue(sse([
      'data: {"type":"step","step":"下载模型","detail":"1/2"}\n\ndata: {"type":"do',
      'ne"}\n\n',
    ]));
    const steps: string[] = [];

    await prepareTTS((step, detail) => steps.push(`${step}:${detail}`));

    expect(steps).toEqual(["下载模型:1/2"]);
  });

  it("error 帧 ⇒ 把服务端原因抛出来", async () => {
    m.apiFetch.mockResolvedValue(sse([
      'data: {"type":"error","message":"磁盘满了"}\n\n',
    ]));

    await expect(prepareTTS(() => {})).rejects.toThrow("磁盘满了");
  });

  it("流结束但没有 done 帧 ⇒ 不抛（幂等准备允许服务器直接关流）", async () => {
    m.apiFetch.mockResolvedValue(sse(['data: {"type":"step","step":"x","detail":"y"}\n\n']));
    await expect(prepareTTS(() => {})).resolves.toBeUndefined();
  });
});

describe("checkTTSCache（资源状态映射）", () => {
  it("三格都就绪 ⇒ 全 true", async () => {
    m.apiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
      wasmReady: true, modelReady: true, vocoderReady: true,
    }) } as never);

    await expect(checkTTSCache()).resolves.toEqual({ wasmReady: true, modelReady: true, vocoderReady: true });
  });

  it("旧后端没有 vocoderReady 字段 ⇒ 按就绪（不许误拦）", async () => {
    m.apiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
      wasmReady: true, modelReady: true,
    }) } as never);

    await expect(checkTTSCache()).resolves.toEqual({ wasmReady: true, modelReady: true, vocoderReady: true });
  });

  it("vocoderReady=false 或缺格 ⇒ 如实报未就绪", async () => {
    m.apiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
      wasmReady: true, modelReady: false, vocoderReady: false,
    }) } as never);

    await expect(checkTTSCache()).resolves.toEqual({ wasmReady: true, modelReady: false, vocoderReady: false });
  });

  it("状态接口非 2xx ⇒ 抛错，由预加载那只手静默降级", async () => {
    m.apiFetch.mockResolvedValue({ ok: false, status: 503 } as never);
    await expect(checkTTSCache()).rejects.toThrow("HTTP 503");
  });
});
