/**
 * 云端那一格"这台推到了哪儿"的水位（二期＋三期，文档 §34 口径 ㉝③／§43.5）。
 *
 * 为什么这一格必须**活得比进程久**：`cell.ts`／`stack.ts` 里那份 `lastSent` 只在内存，重启就空。
 * 而物理删除墓碑的是 `repositories.ts` 那一只 GC——它只看后端同步的水位（`novel-reader-last-push-time`），
 * 于是有这个现场：云开关默认关着（⑩）三十天以上 → 那条删掉的笔记被 GC 物理抹掉 → 之后开了云第一次取回，
 * 云上那一叠还带着它 ⇒ **删掉的笔记在这台机器上复活**。制作人拍二期形状时点名的就是这一格。
 *
 * 所以推／取成功之后在这里盖一枚戳：`{ 类: { novelId: 那一叠里最新的一条设备时刻 } }`。
 * GC 读它（同一份，同步读，不引入异步依赖）：那一条比云上那一格还新 ⇒ 这次不许物理删。
 *
 * **没盖过戳的那些本子不受影响**：这台从没往云上推过那一叠，云端压根没有它的一份副本，
 * 没有东西能复活它——按老规矩（只看后端水位）走。这一条不是省事，是要紧的：
 * 拿"必须有云端水位"当条件会把从没开过云的用户的墓碑永久留在盘上。
 *
 * 四枚 kind 共用同一份 localStorage：`maps`／`graphs` 是三期那一叠（整叠一个对象，水位＝那一行的 `updatedAt`；
 * 二期是叠里最新的一条）。名字仍叫 `cell`——换成两张键会把"退出登录清账"那份名单拆成两处，
 * 少清一处＝下一个人拿上一台的账判"已上云"，那是会丢数据的错法，不是命名问题。
 */
import { userKey } from "@/lib/user-utils";

export type CellMarkKind = "notes" | "summaries" | "maps" | "graphs";
type CellMarks = Partial<Record<CellMarkKind, Record<string, number>>>;

/** 用户专属（`userKey` 按登录名分格）；退出登录清账的名单在 `repositories.ts` 的 `deleteUserData` */
export const CLOUD_CELL_MARK_KEY = "novel-reader-cloud-cell-v1";

const read = (): CellMarks => {
  try {
    const raw = localStorage.getItem(userKey(CLOUD_CELL_MARK_KEY));
    const parsed = raw ? JSON.parse(raw) as CellMarks : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

/** 那一本那一类，云端那一格已经装到了设备时刻 X；X 之后的改动云端还没见过 */
export function cloudCellMarkOf(kind: CellMarkKind, novelId: string): number | undefined {
  const v = read()[kind]?.[novelId];
  return typeof v === "number" && v > 0 ? v : undefined;
}

/** 整份水位（GC 一次读，逐条查） */
export function cloudCellMarks(): CellMarks {
  return read();
}

/**
 * 退仓（口径 ㊀-B）：这本在这台的四枚水位一起抹掉。
 *
 * 清它的理由是**不留按书存的本机账**，不是"不清会丢数据"：这枚戳只被 GC 读，且读的方向是保守的
 * （重新导入同一本之后新写的墓碑，`updatedAt` 比这枚旧戳新 ⇒ GC 照样不抹）。留着它最多是让 GC 多留几行，
 * 但那就是这台替一本早已不在书架的书存的账——㊀-B 说这种东西不该存在。
 */
export function dropCellMarks(novelId: string): void {
  if (!novelId) return;
  const all = read();
  const next: CellMarks = {};
  let touched = false;
  for (const kind of ["notes", "summaries", "maps", "graphs"] as const) {
    const byBook = { ...(all[kind] ?? {}) };
    if (novelId in byBook) { delete byBook[novelId]; touched = true; }
    if (Object.keys(byBook).length > 0) next[kind] = byBook;
  }
  if (!touched) return;
  try {
    localStorage.setItem(userKey(CLOUD_CELL_MARK_KEY), JSON.stringify(next));
  } catch { /* 抹不掉只是让 GC 继续保守，不影响退仓本身 */ }
}

/**
 * 第七轮 P1#6：换「云账号」时整表清。水位记的是"上一位云账号收到过哪一叠"，键只按
 * 后端登录名分格、**不带云身份**——留给下一位，GC 会拿它把人家从未收过的墓碑物理删掉
 * （从新账号拉取时已删内容复活）。清掉顶多让 GC 多保守一阵，不丢数据。
 * 挂点在 `auth.ts` 的会话咽喉（saveCloudSession/clearCloudSession），不挂在后端身份切换
 * ——那是另一回事（E6 的三格）。
 */
export function clearAllCellMarks(): void {
  try {
    localStorage.removeItem(userKey(CLOUD_CELL_MARK_KEY));
  } catch { /* 抹不掉只是让 GC 继续保守，不影响换绑本身 */ }
}

/** 只往前走，不往后退：同一本推了两次，水位取更后的那一枚 */
export function markCellSynced(kind: CellMarkKind, novelId: string, ms: number): void {
  if (!novelId || !Number.isFinite(ms) || ms <= 0) return;
  const all = read();
  const byBook = { ...(all[kind] ?? {}) };
  if ((byBook[novelId] ?? 0) >= ms) return;
  byBook[novelId] = ms;
  try {
    localStorage.setItem(userKey(CLOUD_CELL_MARK_KEY), JSON.stringify({ ...all, [kind]: byBook }));
  } catch {
    // 水位写不进去（配额炸了）只是让 GC 保守一点：那一本下一轮还按老水位留着，不丢删除语义
  }
}
