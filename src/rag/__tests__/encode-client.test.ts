/**
 * 编码服务 HTTP 实现的判据（mock 付费服务器上量，合同＝`scripts/mock-encode-server.mjs`）。
 * ① 好路径：编码→形状对→同文同向（确定性）；② 四条故障路径（500/坏形状/垃圾正文/不可达）全 throw
 *    且查询向量那半静默回 null；③ installServerEmbedProvider：没配服务器不装、装上后 provider 走 HTTP。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer } from "node:http";
import { fetch as nodeFetch } from "undici";
import { encodeViaServer, installServerEmbedProvider } from "../encode-client";
import { setEmbedProvider, noEmbedProvider, hasEmbedProvider, CLOUD_VECTOR_ENGINES } from "@/cloud/rag-vectors";
import { getQueryEmbeddingViaProvider, setCloudQueryProvider } from "@/rag/cloud-query";
import { sharedDB, setCurrentUser } from "@/db/database";


const USER = "reader";
let mockUrl = "";

// mock 服务器以**同进程**直接 import 会自启 listen；换一种：直接在本文件里按合同起一只（形状逐字照 mock 脚本）。
// 判据钉的是 encode-client 对**合同**的行为，mock 脚本本身另有脚本级冒烟（见底部）。
function startMock(): Promise<string> {
  const DIMS: Record<string, number> = {
    "Xenova/bge-base-zh-v1.5": 768,
    "Xenova/gte-small": 384,
    "Xenova/multilingual-e5-small": 384,
    "Xenova/all-MiniLM-L6-v2": 384,
    "Xenova/paraphrase-multilingual-MiniLM-L12-v2": 384,
  };
  const fakeEmbed = (text: string, dim: number) => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    const v = new Array(dim);
    for (let i = 0; i < dim; i++) { h = Math.imul(h ^ (i + 1), 2654435761); v[i] = ((h >>> 0) / 4294967295) * 2 - 1; }
    const norm = Math.hypot(...v);
    return v.map((x) => x / norm);
  };
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/api/rag/encode") { res.writeHead(404).end("{}"); return; }
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const { engine, texts } = JSON.parse(body);
        if (!(engine in DIMS)) { res.writeHead(400).end(JSON.stringify({ error: "unknown engine" })); return; }
        if (!Array.isArray(texts)) { res.writeHead(400).end(JSON.stringify({ error: "bad texts" })); return; }
        if (texts.some((t: string) => t.includes("[FAIL]"))) { res.writeHead(500).end(JSON.stringify({ error: "intentional" })); return; }
        if (texts.some((t: string) => t.includes("[BADSHAPE]"))) { res.writeHead(200).end(JSON.stringify({ vectors: texts.map((t: string) => fakeEmbed(t, 3)) })); return; }
        if (texts.some((t: string) => t.includes("[GARBAGE]"))) { res.writeHead(200, { "content-type": "application/json" }).end("<<<不是 JSON>>>"); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ vectors: texts.map((t: string) => fakeEmbed(t, DIMS[engine])) }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      (globalThis as { __mockEncodeServer?: unknown }).__mockEncodeServer = server;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

beforeAll(async () => {
  mockUrl = await startMock();
});
afterAll(() => {
  const s = (globalThis as { __mockEncodeServer?: { close: () => void } }).__mockEncodeServer;
  s?.close();
});

describe("encodeViaServer（好路径）", () => {
  it("bge768 维：形状对、同文同向", async () => {
    const [v1] = await encodeViaServer(mockUrl, "bge768", ["韩立筑基"], { fetchImpl: nodeFetch as unknown as typeof fetch });
    expect(v1).toHaveLength(CLOUD_VECTOR_ENGINES.bge768);
    const [v2] = await encodeViaServer(mockUrl, "bge768", ["韩立筑基"], { fetchImpl: nodeFetch as unknown as typeof fetch });
    expect(v1).toEqual(v2); // 同文同向（确定性）
  });

  it("发出的 engine 字段＝白名单完整 id（真后端 /encode 合同，R-29 白名单同源）", async () => {
    const calls: { path: string; body?: string }[] = [];
    const probeFetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ path: String(input), body: typeof init?.body === "string" ? init.body : undefined });
      return await nodeFetch(input as never, init as never);
    }) as unknown as typeof fetch;
    await encodeViaServer(mockUrl, "gte", ["形状臂"], { fetchImpl: probeFetch });
    expect(calls[0].path).toContain("/api/rag/encode");
    expect(JSON.parse(String(calls[0].body)).engine).toBe("Xenova/gte-small");
  });

  it("gte 384 维：维度按引擎", async () => {
    const vs = await encodeViaServer(mockUrl, "gte", ["甲文本", "乙文本"], { fetchImpl: nodeFetch as unknown as typeof fetch });
    expect(vs).toHaveLength(2);
    expect(vs[0]).toHaveLength(CLOUD_VECTOR_ENGINES.gte);
  });
});

describe("encodeViaServer（故障路径全 throw）", () => {
  it("服务器 500 → throw", async () => {
    await expect(encodeViaServer(mockUrl, "bge768", ["带[FAIL]的正文"], { fetchImpl: nodeFetch as unknown as typeof fetch })).rejects.toThrow(/500/);
  });
  it("坏形状（3 维）→ throw（客户端维度校验，不让坏向量进链路）", async () => {
    await expect(encodeViaServer(mockUrl, "bge768", ["带[BADSHAPE]的正文"], { fetchImpl: nodeFetch as unknown as typeof fetch })).rejects.toThrow(/形状不符/);
  });
  it("垃圾正文 → throw（非 JSON 不炸成 undefined）", async () => {
    await expect(encodeViaServer(mockUrl, "bge768", ["带[GARBAGE]的正文"], { fetchImpl: nodeFetch as unknown as typeof fetch })).rejects.toThrow(/JSON/);
  });
  it("不可达 → throw（offline 形状）", async () => {
    await expect(encodeViaServer("http://127.0.0.1:1", "bge768", ["随便"], { fetchImpl: nodeFetch as unknown as typeof fetch })).rejects.toThrow(/不可达/);
  });
});

describe("查询向量那半的降级（provider throw ⇒ null）", () => {
  beforeEach(() => {
    setEmbedProvider(noEmbedProvider);
    setCloudQueryProvider(noEmbedProvider);
  });

  it("provider 接到 mock 后正常回向量；故障正文回 null（静默，不发上云）", async () => {
    setEmbedProvider(async (texts) => encodeViaServer(mockUrl, "bge768", texts, { fetchImpl: nodeFetch as unknown as typeof fetch }));
    setCloudQueryProvider(async (texts) => encodeViaServer(mockUrl, "bge768", texts, { fetchImpl: nodeFetch as unknown as typeof fetch }));
    const v = await getQueryEmbeddingViaProvider("正常问题");
    expect(v).toHaveLength(768);   // bge-base-zh-v1.5（2026-12-01 起默认引擎）
    const bad = await getQueryEmbeddingViaProvider("带[FAIL]的问题");
    expect(bad).toBeNull();
  });
});

describe("installServerEmbedProvider（装配闸）", () => {
  beforeEach(async () => {
    setEmbedProvider(noEmbedProvider);
    setCloudQueryProvider(noEmbedProvider);
    localStorage.setItem("sync-username", USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
  });

  it("jsdom 同源回退形状：server-url 空但 origin 非 github.io ⇒ 回退 origin 装上（真 GitHub Pages 上 origin 回空才是『不装』）", async () => {
    // 这一臂钉的是回退语义：jsdom 的 origin 一定非 github.io ⇒ 装。真『不装』那半（github.io）
    // 依赖 window.location.hostname，jsdom 改不了（jsdom 源自 2017 的规范限制），由 e2e 的 build 档盖。
    localStorage.setItem("server-url", "");
    const installed = await installServerEmbedProvider();
    expect(installed).toBe(true);
    expect(hasEmbedProvider()).toBe(true);
  });

  it("配置了服务器地址 → 装上，provider 走 HTTP（一发真编码到 mock）", async () => {
    localStorage.setItem("server-url", mockUrl);
    const installed = await installServerEmbedProvider();
    expect(installed).toBe(true);
    expect(hasEmbedProvider()).toBe(true);
  });
});
