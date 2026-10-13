/**
 * 追问用的检索正文缓存（按 novelId 存在模块层）。
 *
 * 它原先挂在 `useSummarizer` 的模块层里，而**清向量的那一只手在 rag 层**：同一本换一种解析形状
 * 重导时，`clearCache()` 把 `db.ragCache` 与内存索引都清了，追问缓存却毫发无损 ⇒ 同话题的下一问
 * 照样装配上一回的正文段（R3-15）。缓存放到这一层来，就是为了让它跟它依赖的材料同一个生命周期，
 * 而不是靠调用方"记得两边都清"。
 *
 * 挂在模块层而不是 hook 实例上是上一笔的决定（命由任务管、不跟组件生灭），这里原样保留。
 */
export interface QaContextEntry {
  question: string;
  text: string;
  followUps: number;
}

export const qaContextCache = new Map<string, QaContextEntry>();

/** 与 `clearCache` 同一套参数形状：给了 novelId 只清那一本，没给就是全站清 */
export function invalidateQaContext(novelId?: string): void {
  if (novelId) qaContextCache.delete(novelId);
  else qaContextCache.clear();
}
