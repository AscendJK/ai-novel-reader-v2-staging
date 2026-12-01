/**
 * `/api/rag/model-proxy` 的限流阈值判据（2026-12-01，升 transformers.js v4 后立的）。
 *
 * 为什么钉这一行：v4 加载一只模型要探测的文件比 v2 多（config / tokenizer / tokenizer_config /
 * special_tokens_map / onnx…）。真浏览器 trace 里 R-C2 那一分钟发了 **14 发**到本路由
 * （bge-base 7 + bge-small 7），旧阈值 `rateLimit(10)` 让第 11 发起全回 **429** ⇒
 * `downloadModel()` 抛错 ⇒ 模型门打不开 ⇒ 一发 POST /build 都发不出去（R-C2 红）。
 *
 * 这是**源码扫描**判据：阈值写在 `server/routes/rag.js` 的路由注册那一行，跑起来需要真后端进程；
 * 把"多少算够"钉在源码上，改回去当场红（刀验已做）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.resolve(process.cwd(), "server/routes/rag.js"), "utf8");

describe("model-proxy 的限流阈值", () => {
  it("路由注册那一行用的是 rateLimit(60)（10 会让 v4 的模型门在真浏览器里打不开）", () => {
    const m = /router\.get\("\/model-proxy\/{?\*path}?",\s*rateLimit\((\d+)\)/.exec(SRC);
    expect(m, "找不到 model-proxy 的路由注册行（改了路由形状就同步改这条判据）").not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(60);
  });

  it("注释里写明抬高阈值的理由（防止哪天有人顺手改回去却不知道为什么）", () => {
    const before = SRC.slice(0, SRC.indexOf('router.get("/model-proxy/'));
    expect(before).toContain("429");
    expect(before).toContain("v4");
  });
});
