/**
 * 「这台退过这一本」——删除那一刻留下的**设备级**记号（第四轮复审 R4-5）。
 *
 * 为什么需要它：删除那一发的 `leave` 是 fire-and-forget（`BookSelect.handleDelete`），而
 * `useSyncOrchestration` 的 `syncJoinedNovels` 那一趟的服务器名单是**它开头**拉的。删除只要落在
 * 那一趟中间，名单就还写着 `joined: true` ⇒ 那本被重新下载回本机、紧接着
 * "`!joined` 且本机有 ⇒ 恢复 join" 那条又把它在服务器上重新 join —— **删除可以被撤销**
 * （真后端台架 `R-B4` 同顺序 2/2 红，日志里那串 `leave → GET /chapters → join` 就是它）。
 *
 * ⚠ 这**不是**"我删过什么"的永久存档：㊀ 拆掉服务器端那套墓碑对账，正是因为它把"这台没有"当成了
 * "这个人不要"。这一条只活在**服务器还认为这本 `joined` 的期间** —— 每一趟拿到成功名单之后
 * `pruneRetired` 会把"名单里没有 / 名单里说 `joined=false`"的那些划掉。于是：
 *  · 管理页把书从书库删掉（服务器那份硬删，名单里没有它）⇒ 记录下一趟自己消失；
 *  · 账号退了这本（`joined=false`）⇒ 同上；
 *  · 用户自己又导入同一份字节（`novelId`＝内容 sha256 ⇒ 同一个键）⇒ 那时服务器已 `joined=false`，
 *    记录早已被划掉，不会挡住自己。
 * 也就是说它没有"有效期"这个旋钮要调：**该不该存在，由服务器那句话决定**。
 *
 * 键按用户加后缀（`userKey`）：这台机器上两个账号各退各的，互不挡。
 */

import { userKey } from "@/lib/user-utils";

/** 存进 localStorage 的基名（按用户加后缀，见 `userKey`）。导出给 `deleteUserData` 那份"要清哪些键"的名单共用 */
export const RETIRED_BOOKS_KEY = "novel-reader-retired-books";

function read(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(userKey(RETIRED_BOOKS_KEY)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
}

function write(ids: string[]): void {
  try {
    localStorage.setItem(userKey(RETIRED_BOOKS_KEY), JSON.stringify(ids));
  } catch {
    // 配额满／这台机器拒绝写：最坏退化成"记号没记下"（删除本身照旧成功），不该因此让删除失败
    console.warn("[sync] 记不下「这台退过这一本」（localStorage 写入失败）");
  }
}

/** 退掉一本就记一笔。必须在**任何一发往外说的手之前**调用（与 `enqueuePendingLeave` 同一处）。 */
export function markRetired(novelId: string): void {
  if (!novelId) return;
  const ids = read();
  if (ids.includes(novelId)) return;
  ids.push(novelId);
  write(ids);
}

/**
 * 整张名单（＝这一台**不再往上推**的那几本）。
 * 给"上行收集"那一侧用（`sync-bridge.ts` 的 `gatherChanges`）：那一趟要按 `novelId` 逐行问
 * "这本退役了吗"，而 `isRetired` 每次都重读一遍 localStorage ⇒ 先取一份快照再逐行判。
 */
export function loadRetired(): Set<string> {
  return new Set(read());
}

/** 这台退过这一本吗（同步搬书那两圈读它） */
export function isRetired(novelId: string): boolean {
  return read().includes(novelId);
}

/** 用户自己把这本弄回来了（取回／再导入同一份字节）⇒ 那笔"退过"作废 */
export function clearRetired(novelId: string): void {
  const ids = read();
  if (!ids.includes(novelId)) return;
  write(ids.filter((id) => id !== novelId));
}

/**
 * 每趟拿到**成功**名单之后收一次：只留"服务器仍说这本 `joined`"的那些。
 *
 * @param keepIds 名单里 `joined === true` 的那些 id —— 其余（不在名单里／`joined=false`）一律划掉
 */
export function pruneRetired(keepIds: ReadonlySet<string>): void {
  const ids = read();
  if (ids.length === 0) return;
  const kept = ids.filter((id) => keepIds.has(id));
  if (kept.length !== ids.length) write(kept);
}
