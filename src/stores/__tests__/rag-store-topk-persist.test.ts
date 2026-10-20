/**
 * RAG topK 分档的保存与重载（设置页可改，刷新后必须还在）。
 *
 * `loadTopKConfig` 跑在模块加载期，现有 rag-store 测试是静态 import，永远只看到
 * 默认那份配置；`setTopKTiers` 也没有任何判据。序列化协议有个不显眼的约定：
 * `Infinity` 落盘要写成 0（JSON 里没有 Infinity），读回来再变回 Infinity 并排序。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const KEY = "novel-reader-topk-config";

async function boot() {
  vi.resetModules();
  const { useRAGStore } = await import("../rag-store");
  return useRAGStore;
}

beforeEach(() => {
  localStorage.clear();
});

describe("topK 分档持久化", () => {
  it("setTopKTiers 落盘：Infinity 写成 0；重载后变回 Infinity 并升序排序", async () => {
    const store = await boot();
    store.getState().setTopKTiers([
      { maxChunks: 1000, topK: 30 },
      { maxChunks: 200, topK: 15 },
      { maxChunks: Infinity, topK: 80 },
    ]);

    const raw = JSON.parse(localStorage.getItem(KEY)!);
    expect(raw.tiers.map((t: { maxChunks: number }) => t.maxChunks)).toEqual([1000, 200, 0]);

    const reloaded = await boot();
    expect(reloaded.getState().topKTiers.map((t) => t.maxChunks)).toEqual([200, 1000, Infinity]);
    expect(reloaded.getState().getTopK(300)).toBe(30);
    expect(reloaded.getState().getTopK(999999)).toBe(80);
  });

  it("setTopKDefault 夹取后落盘；重载仍生效（超出所有有限档时回它）", async () => {
    const store = await boot();
    store.getState().setTopKTiers([{ maxChunks: 100, topK: 5 }]);
    store.getState().setTopKDefault(999); // 夹到 200

    expect(JSON.parse(localStorage.getItem(KEY)!).default).toBe(200);

    const reloaded = await boot();
    expect(reloaded.getState().topKDefault).toBe(200);
    expect(reloaded.getState().getTopK(5000)).toBe(200);
  });

  it("落盘内容坏掉 ⇒ 回默认 4 档与 default 30，不抛", async () => {
    localStorage.setItem(KEY, "{not-json");
    const store = await boot();

    expect(store.getState().topKDefault).toBe(30);
    expect(store.getState().topKTiers.map((t) => t.maxChunks)).toEqual([200, 1000, 5000, Infinity]);
  });

  it("形状不对（tiers 不是数组）⇒ 同样回默认，不拿半份配置用", async () => {
    localStorage.setItem(KEY, JSON.stringify({ default: 7, tiers: "nope" }));
    const store = await boot();

    expect(store.getState().topKDefault).toBe(30);
    expect(store.getState().topKTiers).toHaveLength(4);
  });
});
