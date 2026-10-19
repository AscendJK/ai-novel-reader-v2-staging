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
}

/** 存进 localStorage 的基名（按用户加后缀，见 `userKey`）。导出给 `deleteUserData` 那份"要清哪些键"的名单共用 */
export const UNSENT_KEY = "novel-reader-cloud-unsent";

/** 界面上要说人话（那条「有 M 处改动没上云」读这一张表，别在组件里另抄一份） */
export const UNSENT_KIND_LABEL: Record<UnsentKind, string> = {
  [CLOUD_PROGRESS_KIND]: "进度",
  [CLOUD_NOTES_KIND]: "笔记",
  [CLOUD_SUMMARIES_KIND]: "摘要",
  [CLOUD_MAPS_KIND]: "地图",
  [CLOUD_GRAPHS_KIND]: "人物图谱",
};

const KINDS = new Set<string>(Object.keys(UNSENT_KIND_LABEL));

function read(): UnsentEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(userKey(UNSENT_KEY)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (x): x is UnsentEntry =>
        !!x && typeof x === "object" && KINDS.has((x as UnsentEntry).kind) && typeof (x as UnsentEntry).key === "string" && (x as UnsentEntry).key.length > 0,
    );
  } catch {
    return [];
  }
}

function write(entries: UnsentEntry[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(userKey(UNSENT_KEY));
    else localStorage.setItem(userKey(UNSENT_KEY), JSON.stringify(entries));
  } catch {
    // 配额满／这台机器拒绝写：最坏退化成"这次没记下"（推送那一发该红还是红），不该因此让推送本身失败
    console.warn("[cloud] 记不下「还没上云的那几格」（localStorage 写入失败）");
  }
}

/** 推失败记一笔。同一格重复失败只留一条（这本这一类就一格，重复记等于把账撑大） */
export function noteUnsent(kind: UnsentKind, key: string): void {
  if (!key) return;
  const entries = read();
  if (entries.some((e) => e.kind === kind && e.key === key)) return;
  entries.push({ kind, key });
  write(entries);
}

/** 推成功／本机那一格已经不适用 ⇒ 销账。不带参数＝全清（换身份、清缓存那一趟） */
export function clearUnsent(kind?: UnsentKind, key?: string): void {
  if (kind === undefined || key === undefined) {
    write([]);
    return;
  }
  const entries = read();
  const kept = entries.filter((e) => !(e.kind === kind && e.key === key));
  if (kept.length !== entries.length) write(kept);
}

/** 这一刻账上还挂着几格（界面那一行读它；只读本机，一发请求都不多发） */
export function loadUnsent(): UnsentEntry[] {
  return read();
}

export interface UnsentDeps {
  cloudFetch?: CloudFetch;
  /** 测试里要的是可控的时刻；产品代码不传，走 `Date.now()` */
  now?: number;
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
  if (o.status === "pushed" || o.status === "unchanged") return "done";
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
  const entries = read();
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
      continue;
    }
    let how: Verdict;
    try {
      how = await pushOne(novelId, entry.kind, deps);
    } catch {
      // 推那一发自己抛了（不该发生，`push*` 都回 `failed`）：按"还没上去"留着，下趟再试
      how = "deferred";
    }
    if (how === "done") pushed += 1;
    else if (how === "deferred") kept.push(entry);
  }
  write(kept);
  return { pushed, still: kept.length };
}

/** 补完之后要说的那句实话（界面读这一只，别在组件里另拼一句） */
export function flushUnsentText(o: FlushUnsentOutcome): string {
  if (o.pushed === 0 && o.still === 0) return "";
  const parts: string[] = [];
  if (o.pushed > 0) parts.push(`那几格改动补上了 ${o.pushed} 处`);
  if (o.still > 0) parts.push(`还有 ${o.still} 处没同步（云端暂时连不上，下次打开应用时再试）`);
  return parts.join("，");
}

/** 界面上那一行（挂在书架云端那一段里）：有 M 处改动还没上云 */
export function unsentSummaryText(entries: UnsentEntry[]): string {
  if (entries.length === 0) return "";
  const byKind = new Map<UnsentKind, number>();
  for (const e of entries) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  const detail = [...byKind.entries()].map(([k, n]) => `${UNSENT_KIND_LABEL[k]} ${n} 处`).join("、");
  return `有 ${entries.length} 处改动还没同步到云端（${detail}）——断网期间在这台设备上修改的，云端那份还是旧的；点「补发」再试一次`;
}
