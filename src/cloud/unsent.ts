/**
 * E4：**掉线期间改的那五格，不许静默丢**（2026-10-15 夜清点时量到，制作人当场拍「E4 走 1」）。
 *
 * 那五类（进度／笔记／摘要／地图／图谱）的推送是"内容一变动才发一发"：失败既不挂账也不说。
 * 实测的形状：断线时改一格 → 恢复之后干等一整个防抖窗（9 秒）**零重试**，云上那份永远停在断线前的值，
 * 只有"你再改一次"才会发出去——界面上一个字都没有。书那一档早有「还没上云 N 本」＋「补发」这条出口，
 * 这五类一直没有，这就是那一格。
 *
 * 账落**本机**（`localStorage`，按用户名分格，与 `retired-books`／`marks` 同一形状）：
 * 一条账只说"这一格的内容可能还没到云上"，不说"我删过什么"——推成功或本机那一格已经不适用了就销账。
 *
 * **补发的时机只有两处**（这是刻意收窄的，不是漏写）：
 *  ① 开机／登录那一趟（`useSyncOrchestration` 的 `bootTrip`，云恢复之后唯一的自动通道）；
 *  ② 书架云端那一段那枚「补发」（手动出口）。
 * **不挂在 30 秒那一趟定时同步上**：那会把那朵免费云的退避刷成一串没用的红（同 `pending-leave` 那条理由）。
 */

import { userKey } from "@/lib/user-utils";
import { getUserDB } from "@/db/database";
import {
  CLOUD_GRAPHS_KIND,
  CLOUD_MAPS_KIND,
  CLOUD_NOTES_KIND,
  CLOUD_PROGRESS_KIND,
  CLOUD_SUMMARIES_KIND,
  type CloudErrorKind,
  type CloudFetch,
} from "./client";
import { pushNovelProgress } from "./progress";
import { pushNovelCell } from "./cell";
import { pushNovelStack } from "./stack";

/**
 * 要挂账的五类（口味那一类不在册：它不属于任何一本书、键是固定字面 `global`，见 §J 第 6 条）。
 * 与 `cell.ts` 的 `CloudCellKind`／`stack.ts` 的 `CloudStackKind` 同一写法：从 `client.ts`
 * 那几枚常量上取，别在这里另写一串字符串（多一处抄写就多一处能漂的地方）。
 */
export type UnsentKind =
  | typeof CLOUD_PROGRESS_KIND
  | typeof CLOUD_NOTES_KIND
  | typeof CLOUD_SUMMARIES_KIND
  | typeof CLOUD_MAPS_KIND
  | typeof CLOUD_GRAPHS_KIND;

export interface UnsentEntry {
  kind: UnsentKind;
  /** 那一本书的 `content_hash`（口味那一类不在这里，所以永远是书的那一枚指纹） */
  key: string;
  /** 最近一次失败的原因：`rpc_missing`/`signed_out` 时重试没用，界面要直接说清先做什么 */
  reason?: CloudErrorKind | "signed_out";
}

/** 存进 localStorage 的基名（按用户加后缀，见 `userKey`）。导出给 `deleteUserData` 那份"要清哪些键"的名单共用 */
export const UNSENT_KEY = "novel-reader-cloud-unsent";
/** 账变了就发一声：书架那行「有 N 处没上云」不必等到下次挂载/重载才更新 */
export const UNSENT_CHANGED_EVENT = "anr-unsent-changed";

/** 界面上要说人话（那条「有 M 处改动没上云」读这一张表，别在组件里另抄一份） */
export const UNSENT_KIND_LABEL: Record<UnsentKind, string> = {
  [CLOUD_PROGRESS_KIND]: "进度",
  [CLOUD_NOTES_KIND]: "笔记",
  [CLOUD_SUMMARIES_KIND]: "摘要",
  [CLOUD_MAPS_KIND]: "地图",
  [CLOUD_GRAPHS_KIND]: "人物图谱",
};

const KINDS = new Set<string>(Object.keys(UNSENT_KIND_LABEL));

function entriesAt(storageKey: string): UnsentEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (x): x is UnsentEntry =>
        !!x && typeof x === "object" && KINDS.has((x as UnsentEntry).kind) && typeof (x as UnsentEntry).key === "string" && (x as UnsentEntry).key.length > 0,
    );
  } catch {
    return [];
  }
}

function read(): UnsentEntry[] {
  return entriesAt(userKey(UNSENT_KEY));
}

function writeAt(storageKey: string, entries: UnsentEntry[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(entries));
  } catch {
    // 配额满／这台机器拒绝写：最坏退化成"这次没记下"（推送那一发该红还是红），不该因此让推送本身失败
    console.warn("[cloud] 记不下「还没上云的那几格」（localStorage 写入失败）");
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(UNSENT_CHANGED_EVENT));
}

function write(entries: UnsentEntry[]): void {
  writeAt(userKey(UNSENT_KEY), entries);
}

/** 推失败记一笔。同一格重复失败只留一条（这本这一类就一格，重复记等于把账撑大） */
export function noteUnsent(kind: UnsentKind, key: string, reason?: CloudErrorKind | "signed_out"): void {
  if (!key) return;
  noteAt(userKey(UNSENT_KEY), kind, key, reason);
}

/** 按**指定**键记一笔（B1 另半：flushUnsent 把开头算好的键穿透给三只推手——在飞期间换了身份，
 * 推手也不许把失败账记到新进来那位名下）。落格形状与 `noteUnsent` 同：同格只更新 reason。 */
export function noteAt(storageKey: string, kind: UnsentKind, key: string, reason?: CloudErrorKind | "signed_out"): void {
  if (!key) return;
  const entries = entriesAt(storageKey);
  const at = entries.findIndex((e) => e.kind === kind && e.key === key);
  if (at >= 0) {
    if (reason && entries[at].reason !== reason) {
      entries[at] = { ...entries[at], reason };
      writeAt(storageKey, entries);
    }
    return;
  }
  entries.push({ kind, key, ...(reason ? { reason } : {}) });
  writeAt(storageKey, entries);
}

/** 推成功／本机那一格已经不适用 ⇒ 销账。不带参数＝全清（换身份、清缓存那一趟） */
export function clearUnsent(kind?: UnsentKind, key?: string): void {
  if (kind === undefined || key === undefined) {
    write([]);
    return;
  }
  clearAt(userKey(UNSENT_KEY), kind, key);
}

/** 按**指定**键销一格（flushUnsent 与三只推手用它把销账钉在开头那一把键上——在飞期间换了身份， */
/** 现算 userKey 会销到新那位那格去）。 */
export function clearAt(storageKey: string, kind: UnsentKind, key: string): void {
  const entries = entriesAt(storageKey);
  const kept = entries.filter((e) => !(e.kind === kind && e.key === key));
  if (kept.length !== entries.length) writeAt(storageKey, kept);
}

/** 这一刻账上还挂着几格（界面那一行读它；只读本机，一发请求都不多发） */
export function loadUnsent(): UnsentEntry[] {
  return read();
}

export interface UnsentDeps {
  cloudFetch?: CloudFetch;
  /** 测试里要的是可控的时刻；产品代码不传，走 `Date.now()` */
  now?: number;
  /** 补推账落在哪一把键上（完整 storage key，含用户后缀）。flushUnsent 传入自己
   * 开头算好的那把——推手在飞期间换了身份也不许把账记到新那位名下（B1 根治）。
   * 不传＝按当下身份算（历史行为，向后兼容）。 */
  ledgerKey?: string;
}

export interface FlushUnsentOutcome {
  /** 这一趟真送上去（或云上已经是最新）的格数 */
  pushed: number;
  /** 还没送成、留在账上的格数 */
  still: number;
}

/** 一格推完算哪一档：`done`＝销账；`deferred`＝云这会儿不通，留着；`irrelevant`＝本机已经没什么可推的，销账 */
type Verdict = "done" | "deferred" | "irrelevant";

function verdict(o: { status: string; why?: string }): Verdict {
  if (o.status === "pushed" || o.status === "unchanged" || o.status === "stale") return "done";
  if (o.status === "failed") return "deferred";
  // `skipped`：开关关着／没会话＝云这会儿不该去打扰它 ⇒ 留着；其余（没指纹／没进度／这一格本来就没东西）
  // 是本机此刻的事实，留着只会让界面上那句"有 M 处改动没上云"永远说不清 ⇒ 销账
  return o.why === "off" || o.why === "signed_out" ? "deferred" : "irrelevant";
}

async function pushOne(novelId: string, kind: UnsentKind, deps: UnsentDeps): Promise<Verdict> {
  switch (kind) {
    case CLOUD_PROGRESS_KIND:
      return verdict(await pushNovelProgress(novelId, deps));
    case CLOUD_NOTES_KIND:
    case CLOUD_SUMMARIES_KIND:
      return verdict(await pushNovelCell(novelId, kind, deps));
    case CLOUD_MAPS_KIND:
    case CLOUD_GRAPHS_KIND:
      return verdict(await pushNovelStack(novelId, kind, deps));
  }
}

/**
 * 把账上那几格各再推一发。**这一只手不抛**：它挂在开机那一趟上，抛出函数外会把已经拿到手的
 * 目录与正文一起带走（同 `pullCloud*` 那三只手的理由）。
 */
export async function flushUnsent(deps: UnsentDeps = {}): Promise<FlushUnsentOutcome> {
  // **整趟只认开头那一把键**（B1，2026-10-21）。这一只手横跨好几个 await：读账 → 读书架 → 逐格推 → 写回。
  // 以前每步都现算 `userKey(UNSENT_KEY)`，而身份就写在 `localStorage` 的 `sync-username` 上，
  // 中途会被换掉（登出、被踢 `handleKicked` 清身份后 reload、另一个人登进来）。
  // 于是这一串 await 跑完时：**读的是上一位的账，写进了新一位那格**（身份清空时更糟——落进不带后缀的裸键，
  // 而 `deleteUserData` 那份名单只清 `<键>:<用户名>`，裸键没人清，会一直留在这台机器上）。
  // 后果不是"难看"：新那位一开机看到「有 N 处改动还没上云」说的是别人那几本书，
  // 而上一位真欠着的那几格被抹掉＝E4 要修的静默丢。
  const ledgerKey = userKey(UNSENT_KEY);
  const entries = entriesAt(ledgerKey);
  if (entries.length === 0) return { pushed: 0, still: 0 };

  let byHash: Map<string, string>;
  try {
    byHash = new Map(
      (await getUserDB().novels.toArray()).filter((n) => !!n.contentHash).map((n) => [n.contentHash as string, n.id]),
    );
  } catch {
    // 这台机器读不出自己的书架：账一个字都不许动（读不出≠那一格不用补）
    return { pushed: 0, still: entries.length };
  }

  const kept: UnsentEntry[] = [];
  let pushed = 0;
  for (const entry of entries) {
    const novelId = byHash.get(entry.key);
    if (!novelId) {
      // 这台已经没有那本书了（删过／换过身份）：那一格没处可补，销账（云上那半由退仓那一趟管）
      console.warn(`[cloud] 待补推账上有一格（${entry.kind}）在本机找不到那本书，销掉`);
      clearAt(ledgerKey, entry.kind, entry.key);
      continue;
    }
    let how: Verdict;
    try {
      // ledgerKey 穿透：推手自己挂账/销账也要落在开头那一把键上（B1 另半）
      how = await pushOne(novelId, entry.kind, { ...deps, ledgerKey });
    } catch {
      // 推那一发自己抛了（不该发生，`push*` 都回 `failed`）：按"还没上去"留着，下趟再试
      how = "deferred";
    }
    if (how === "done") {
      pushed += 1;
      // 从**开头那把键**兜底销账：推手成功时会自己销，但它按"当时"的身份落格——
      // 在飞期间换过身份的话销的是新那位那格（见文件尾那条【已知未修】），开头那位
      // 那格的旧账要靠这里摘掉，否则界面那行永远挂着（推手销对格时这是 no-op）。
      clearAt(ledgerKey, entry.kind, entry.key);
    }
    else if (how === "irrelevant") {
      // 本机此刻的事实（没指纹／没进度／这一格本来就没东西）：销账要**落实**——
      // R6A-5 之后收尾不再整份重写，这里不亲手销，"没东西可补"的旧账会永远挂着
      clearAt(ledgerKey, entry.kind, entry.key);
    }
    else if (how === "deferred") {
      // 推手失败时已把最新 reason 写回账里；别拿本趟开头的快照把新原因盖回旧值（读也读同一把键）
      const latest = entriesAt(ledgerKey).find((e) => e.kind === entry.kind && e.key === entry.key);
      kept.push(latest ?? entry);
    }
  }
  // R6A-5：收尾**不许整份重写**。补发横跨好几个 await，在飞期间 `noteUnsent` 可能往
  // 同一把键挂了**新账**（另一格恰好在这时推失败）——旧形状 `writeAt(ledgerKey, kept)`
  // 用开头快照整写回去，新账就此被盖掉（E4 同族静默丢）。改成逐条对账：失败条留在盘上
  // （推手失败时已带最新 reason 重写），只有盘上意外缺了 kept 某条时才补回；done/irrelevant
  // 的销账已在上面的循环里逐条落实。
  const onDisk = entriesAt(ledgerKey);
  const missing = kept.filter((e) => !onDisk.some((d) => d.kind === e.kind && d.key === e.key));
  if (missing.length > 0) {
    writeAt(ledgerKey, [...onDisk, ...missing]);
  }
  const finalLedger = entriesAt(ledgerKey);
  return { pushed, still: finalLedger.length };
}

/** 补完之后要说的那句实话（界面读这一只，别在组件里另拼一句） */
export function flushUnsentText(o: FlushUnsentOutcome, entries: UnsentEntry[] = []): string {
  if (o.pushed === 0 && o.still === 0) return "";
  const parts: string[] = [];
  if (o.pushed > 0) parts.push(`那几格改动补上了 ${o.pushed} 处`);
  if (o.still > 0) {
    const upgrade = entries.filter((e) => e.reason === "rpc_missing").length;
    const signedOut = entries.filter((e) => e.reason === "signed_out").length;
    if (upgrade > 0) {
      parts.push(`还有 ${o.still} 处没同步（其中 ${upgrade} 处是因为云端还没升级写入函数：笔记/摘要的合并、进度/地图/图谱的版本比较，请到云控制台重新运行建库脚本；升级前这五类不会上云）`);
    } else if (signedOut > 0) {
      parts.push(`还有 ${o.still} 处没同步（其中 ${signedOut} 处是云端未登录期间改的，登录云端后会自动补上）`);
    } else {
      parts.push(`还有 ${o.still} 处没同步（云端暂时连不上，下次打开应用时再试）`);
    }
  }
  return parts.join("，");
}

/** 界面上那一行（挂在书架云端那一段里）：有 M 处改动还没上云 */
export function unsentSummaryText(entries: UnsentEntry[]): string {
  if (entries.length === 0) return "";
  const upgrade = entries.filter((e) => e.reason === "rpc_missing").length;
  if (upgrade > 0) {
    return `有 ${entries.length} 处改动还没同步到云端，其中 ${upgrade} 处是因为云端还没升级写入函数（笔记/摘要的合并、进度/地图/图谱的版本比较）：请到云控制台把建库脚本重新跑一次（只加函数，不动已有数据）；升级前这五类不会上云`;
  }
  const signedOut = entries.filter((e) => e.reason === "signed_out").length;
  const byKind = new Map<UnsentKind, number>();
  for (const e of entries) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  const detail = [...byKind.entries()].map(([k, n]) => `${UNSENT_KIND_LABEL[k]} ${n} 处`).join("、");
  if (signedOut > 0) {
    return `有 ${entries.length} 处改动还没同步到云端（${detail}）——其中 ${signedOut} 处是云端未登录期间改的，登录云端后会自动补上；本机这份还在`;
  }
  return `有 ${entries.length} 处改动还没同步到云端（${detail}）——断网期间在这台设备上修改的，云端那份还是旧的；点「补发」再试一次`;
}
