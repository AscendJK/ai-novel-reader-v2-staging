/**
 * 云端检索路的查询向量那半（件三）。
 *
 * `embedProvider` 今天只有「不可用」占位——所以这一只手现在**总是回 null**，
 * 云端检索路一发请求都不发（判据「不配置就不多发」钉的就是它）。
 * 制作人的付费服务器好了，`setEmbedProvider` 装上真实现，这里自动亮。
 */

import { setEmbedProvider, type EmbedProvider } from "@/cloud/rag-vectors";

let provider: EmbedProvider | null = null;

/**
 * 装实现：**委托给 rag-vectors 那只**（同一个状态）——`hasEmbedProvider` 与查询向量那半
 * 看的是同一枚开关，装一边看不见另一边就是假话（第一版就栽在这：两处各存一份，判据当场咬出来）。
 */
export function setCloudQueryProvider(p: EmbedProvider): void {
  provider = p;
  setEmbedProvider(p);
}

/** 查询文本 → 向量。没有任何可用实现时回 null（调用方静默退回，不发请求） */
export async function getQueryEmbeddingViaProvider(query: string, signal?: AbortSignal): Promise<number[] | null> {
  if (!provider) return null;
  if (signal?.aborted) return null;
  try {
    const vectors = await provider([query]);
    const first = vectors[0];
    if (!Array.isArray(first) || first.length === 0) return null;
    return first;
  } catch {
    return null;
  }
}
