/**
 * 「**我在服务器名单里见过这本**」——设备级记号（H7，2026-10-15 夜制作人拍「可以扩」）。
 *
 * 为什么需要它：管理页把一本书从**服务器**上删掉之后，还留着这本书的设备下一趟同步会把它
 * 当"孤儿"整本补传回去（`useSyncOrchestration.ts` 的 `handleOrphaned`）——那次删除就白删了。
 * 要问用户"要不要补回去"，前提是**分得开两种"服务器上没有"**：
 *
 * | 情形 | 该不该问 |
 * |---|---|
 * | 刚导入、当时后端不在、还没传上去（`useFileParser.ts` 那条 toast 说的就是它） | **不该问**（用户刚做的事），照旧自动补传 |
 * | 这台**见过**它在服务器名单里、现在没了 ⇒ 被（管理页）删过 | **该问** |
 *
 * 没有这枚记号就分不开：会把"刚导入还没上传成功"的书误判成"被删过"，从此永远不推上去。
 * 判据来源是**服务器名单**（全局事实），不是"这台书架没有它"——㊀-C 那条"按本机书架对账"是另一回事，
 * 它被拆掉正因为"这台没有"≠"这个人不要"。
 *
 * 键按用户加后缀（`userKey`）：同一台机器上两个账号各记各的。**只留本机书架上还存在的那些**
 * （`pruneSeen`，每趟同步带着本机列表跑一次）⇒ 不会无限长大。
 */

import { userKey } from "@/lib/user-utils";

/** 存进 localStorage 的基名（按用户加后缀）。导出给 `deleteUserData` 那份"要清哪些键"的名单共用 */
export const SEEN_ON_SERVER_KEY = "novel-reader-seen-on-server";

function read(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(userKey(SEEN_ON_SERVER_KEY)) || "[]");
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((x): x is string => typeof x === "string" && x.length > 0));
  } catch {
    return new Set();
  }
}

function write(ids: Iterable<string>): void {
  try {
    const arr = [...ids];
    if (arr.length === 0) localStorage.removeItem(userKey(SEEN_ON_SERVER_KEY));
    else localStorage.setItem(userKey(SEEN_ON_SERVER_KEY), JSON.stringify(arr));
  } catch {
    // 配额满／这台机器拒绝写：最坏退化成"没记下"（下一次同步会再记一次），不该因此让同步失败
    console.warn("[sync] 记不下「服务器名单里见过这本」（localStorage 写入失败）");
  }
}

/** 这一趟名单里的 id 记一笔（并集；重复记不涨大小） */
export function markSeen(ids: readonly string[]): void {
  const cur = read();
  let grew = false;
  for (const id of ids) if (id && !cur.has(id)) { cur.add(id); grew = true; }
  if (grew) write(cur);
}

/** 这台见过它在服务器名单里吗 */
export function wasSeen(id: string): boolean {
  return read().has(id);
}

/** 只留"本机书架上还存在的那些"（每趟同步带着本机列表跑一次，账不会无限长） */
export function pruneSeen(keep: ReadonlySet<string>): void {
  const cur = read();
  if (cur.size === 0) return;
  const kept = [...cur].filter((id) => keep.has(id));
  if (kept.length !== cur.size) write(kept);
}

/** 全清（换身份／清缓存那一趟；`resetCloudSchedules` 与 `deleteUserData` 各有一处） */
export function clearSeen(): void {
  write([]);
}
