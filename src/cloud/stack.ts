/**
 * 三期＝地图／图谱上云／下云（口径 ①／②／㉛／㉝③ ＋ 制作人 2026-10-10 深夜拍的**甲**）。
 *
 * 为什么这一层不跟二期（`cell.ts`）共用一只文件：那一层的每条规矩都建立在"叠里一条条各有自己的戳"之上
 * （逐条比戳、按章名挪章、单条墓碑）。而地图／图谱在本机就是**一本书一行、整叠一个对象**
 * （`db.maps`／`db.graphs` 的主键就是 `novelId`，见 `src/db/database.ts` 的 `MapRecord`），
 * 地点之间的父子、人物之间的边是**互相咬着的**——把两张图并成一张会造出两边都不认的半截结构，
 * 那比"谁的新一份整叠赢"坏得多。所以这里一格装这一叠，冲突**整叠换**。
 *
 * 甲（他原话「按照甲」）钉的是换的那一下**不许静默**：
 * 1. 云上那叠赢 ⇒ 整叠落进本机，同时把**被换掉的那一份**留在行上的 `superseded` 那一格里
 *    （不另起表：那一格跟着这本书那一行走，删书／清账一起没，不会再造第四处需要清理的地方）。
 * 2. 界面上读得到、能一键换回来（`restoreSupersededStack`）；换回来算**这台在这一刻做的一个新决定**，
 *    所以那叠的时刻刷成"现在"再推上去——带着旧时刻推上去，对面比戳会发现自己的更新，
 *    下一轮又把这份换掉，那一记手动决定就白按了。
 * 3. 取回那一只手不许抛（同 `cell.ts`：它是搭在书架那一次成功读取之后的顺带动作，
 *    抛出去会把已经拿到手的那半毁掉，而且本机读不出库不能甩锅给云端）。
 *
 * `key` 仍只用 `content_hash`（㉜），一行的两把戳走㉛那条（设备那把离谱就整行改用云端到达那把），
 * 两道闸（⑩／㉞）每个出口各设一道，`cloud-enable-gate` 那条静态判据按出口扫。
 */

import { getUserDB } from "@/db/database";
import type { MapRecord, SupersededStack } from "@/db/database";
import {
  CLOUD_ERROR_TEXT,
  CLOUD_GRAPHS_KIND,
  CLOUD_MAPS_KIND,
  CloudError,
  listCloudData,
  writeCloudCellIfNewer,
  type CloudConfig,
  type CloudDataRow,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
} from "./client";
import { getLiveSession, loadCloudConfig } from "./auth";
import { markCellSynced } from "./marks";
import { effectiveProgressTime, CLOUD_CLOCK_ABSURD_MS } from "./progress";
import { userKey } from "@/lib/user-utils";
import { clearAt, noteAt, UNSENT_KEY } from "./unsent";

/** 只收这两枚：给 `CLOUD_MAPS_KIND` 戴回 `: CloudDataKind` 那顶帽子，下面那张标签表就悄悄变成六类都收 */
export type CloudStackKind = typeof CLOUD_MAPS_KIND | typeof CLOUD_GRAPHS_KIND;

/** 界面与回执共用的一张表，别在组件里另抄文案（判据按这些字面量钉） */
export const CLOUD_STACK_LABEL: Record<CloudStackKind, string> = { maps: "地图", graphs: "人物图谱" };

/** 换回那一发之后要说的那句实话（`""`＝本机与云上都是这一份了） */
export function stackRestoreText(kind: CloudStackKind, o: StackRestoreOutcome): string {
  const what = CLOUD_STACK_LABEL[kind];
  if (o.status === "nothing") return `没有可换回的${what}了（可能刚刚又被另一台改过）`;
  const p = o.pushed;
  if (p.status === "pushed" || p.status === "unchanged") return "";
  if (p.status === "stale") return `${what}已经换回本机这一份，但云上有一份更新的，没有覆盖它`;
  if (p.status === "failed") return `${what}已经换回本机这一份，但云上那一格没换回来：${CLOUD_ERROR_TEXT[p.reason] ?? "云端回了一个没认出来的错"}`;
  if (p.why === "off") return `${what}已经换回本机这一份，但云端开关是关的，对面那一格还是另一台那份`;
  if (p.why === "signed_out") return `${what}已经换回本机这一份，但云端还没登录，对面那一格还是另一台那份`;
  return `${what}已经换回本机这一份，但云上那一格没动：这本在这台还没有指纹（书架上「指认原文件」补一次就好）`;
}

export const CLOUD_STACK_DEBOUNCE_MS = 8000;

/** 云上那一格 `json` 的形状。`v` 是给以后改形状留的钩子：读的时候不认识的值一律当"这格不是我们写的" */
interface StackJson {
  v: 1;
  data: unknown;
  /** 那一叠在自己那台上的设备时刻（㉛：行上 `updated_at` 与它同源） */
  updatedAt: number;
  /** ㉝③：整叠删也是**一句要传播的话**。行上已经有 `deleted` 列，这一格是叠内的第二枚戳，对面按它落软删 */
  deleted?: number;
}

export type StackSkipWhy = "off" | "signed_out" | "no_hash" | "empty";

export type StackPushOutcome =
  | { status: "skipped"; why: StackSkipWhy }
  | { status: "pushed"; key: string; deleted: boolean }
  | { status: "unchanged"; key: string }
  | { status: "stale"; key: string }
  | { status: "failed"; reason: CloudErrorKind };

export interface StackPullSummary {
  status: "skipped" | "done" | "failed";
  why?: StackSkipWhy;
  /** `"local"`＝**这一台**读不出自己的库，与云端没关系（坑 136：并进 `server` 会说出一句假话） */
  reason?: CloudErrorKind | "local";
  /** 本机没有那一叠，云上那份直接落进来 */
  added: number;
  /** 甲那一记：本机那叠被云上那份**整叠换掉**，换掉那份留在 `superseded` */
  replaced: number;
  /** 云上带墓碑 ⇒ 本机那叠跟着软删 */
  deleted: number;
  /** 本机这叠更新，云上那份盖不动 */
  kept: number;
  /** 赢家是云端到达时刻那把（那台的钟差得离谱） */
  absurd: number;
  /** 云上有这一格，可本机没有这本书 */
  orphan: number;
  /** 云上那格的 `json` 形状不认识 ⇒ 一个字都不动 */
  unknownShape: number;
  /** 这一格里本机被换掉的叠，此刻还留着能换回来的那一格（＝界面上该出现几行提示） */
  superseded: number;
}

export interface StackDeps {
  cloudFetch?: CloudFetch;
  now?: number;
  /** 补推账落在哪一把键上（完整 storage key，含用户后缀）。flushUnsent 传入自己
   * 开头算好的那把——推手在飞期间换了身份也不许把账记到新那位名下（B1 根治）。
   * 不传＝按当下身份算（历史行为，向后兼容）。 */
  ledgerKey?: string;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/** 两道闸（⑩／㉞）：开关关着／没会话，一发都不许出去 */
async function openGate(deps: StackDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

type StackRow = MapRecord;

const stackTable = (kind: CloudStackKind) => {
  const db = getUserDB();
  return kind === CLOUD_MAPS_KIND ? db.maps : db.graphs;
};

/** 这台记得"上一次推出去的是哪一叠"：进程内够用（重启后重发同一格只是多发一发，不亏数据） */
const lastSent = new Map<string, string>();

/**
 * 那一叠的签名。带着 `updatedAt` 是因为本机每一次写都刷它（`saveMap`／`saveGraph`），
 * 再带字节数只是兜一手"同一毫秒里内容真变了"——不是拿它当内容比对。
 */
function stackSig(row: StackRow): string {
  let size: number;
  try {
    size = JSON.stringify(row.data ?? null).length;
  } catch {
    size = -1;
  }
  return `${row.updatedAt}|${row.deleted ?? 0}|${size}`;
}

export async function pushNovelStack(novelId: string, kind: CloudStackKind, deps: StackDeps = {}): Promise<StackPushOutcome> {
  // 账落在哪一把键上：补发把开头算好的键穿进来；平时按当下身份算（新旧写法逐字节等价）
  const ledger = deps.ledgerKey ?? userKey(UNSENT_KEY);
  const record = await getUserDB().novels.get(novelId);
  const key = record?.contentHash;
  if (!key) return { status: "skipped", why: "no_hash" };

  let row: StackRow | undefined;
  try {
    row = (await stackTable(kind).get(novelId)) as StackRow | undefined;
  } catch (e) {
    // 这一叠没送出去（读本机那一步就断了）⇒ 同"写被拒"一样要挂账（E4）
    noteAt(ledger, kind, key, e instanceof CloudError ? e.kind : "server");
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
  // 这台从没生成过那一叠（连墓碑都没有）⇒ 云上那一格不该被"没有"这两个字抹掉
  if (!row) return { status: "skipped", why: "empty" };

  const sig = stackSig(row);
  // `unchanged` 也算"云上已经是这一叠"（`lastSent` 只在成功那一发或取回之后才写）⇒ 账要销掉
  if (lastSent.get(`${kind}|${key}`) === sig) {
    clearAt(ledger, kind, key);
    return { status: "unchanged", key };
  }

  // 出口层的红也收成 outcome（第八轮 P3 深审）：openGate 里的 loadCloudConfig/getLiveSession
  // 一抛（sweep fail-closed 的同形），outcome 契约就被炸穿，防抖调度器两处 void 就成了
  // unhandled rejection。与下面 writeCloudCellIfNewer 的 catch 同一口径：挂账＋failed(server)。
  let gate: Awaited<ReturnType<typeof openGate>>;
  try {
    gate = await openGate(deps);
  } catch {
    noteAt(ledger, kind, key, "server");
    return { status: "failed", reason: "server" };
  }
  if (!gate.ok) {
    if (gate.why === "signed_out") {
      noteAt(ledger, kind, key, "signed_out");
      return { status: "failed", reason: "not_signed_in" };
    }
    return { status: "skipped", why: "off" };
  }

  const json: StackJson = { v: 1, data: row.data, updatedAt: row.updatedAt };
  if (typeof row.deleted === "number") json.deleted = row.deleted;
  const tombstone = typeof row.deleted === "number";
  try {
    const res = await writeCloudCellIfNewer(
      gate.cfg,
      gate.session,
      { kind, key, json, updated_at: isoOf(row.updatedAt), deleted: tombstone },
      { cloudFetch: deps.cloudFetch },
    );
    // 本机这一叠已处理（赢=云上已是它；输=云上有更新的一份，等下一次真实变更再试）
    lastSent.set(`${kind}|${key}`, sig);
    clearAt(ledger, kind, key);
    if (!res.won) return { status: "stale", key };
    // 水位往前推一格：这一刻起云端那一格已经有了这一叠（含它自己的墓碑），GC 才可以物理抹更老的墓碑
    markCellSynced(kind, novelId, row.updatedAt);
    return { status: "pushed", key, deleted: tombstone };
  } catch (e) {
    // E4：这一叠没上去要挂账（掉线期间改的地图／图谱，不然永远上不去、界面上一个字都不说）
    noteAt(ledger, kind, key, e instanceof CloudError ? e.kind : "server");
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
}

/** 挂点用的防抖：同一本同一类连着改只出去一发（地图与图谱各一只账，互不顶掉） */
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleStackPush(novelId: string, kind: CloudStackKind, delayMs: number = CLOUD_STACK_DEBOUNCE_MS, deps: StackDeps = {}): void {
  const slot = `${kind}|${novelId}`;
  const existing = timers.get(slot);
  if (existing) clearTimeout(existing);
  timers.set(slot, setTimeout(() => {
    timers.delete(slot);
    // pushNovelStack 按 outcome 契约不抛；这把 catch 兜的是契约外的形（本机库读挂了）
    void pushNovelStack(novelId, kind, deps).catch((e) => {
      console.warn("[stack] 推叠那一发抛了:", e);
    });
  }, delayMs));
}

export function flushStackPush(novelId: string, kind: CloudStackKind): void {
  const slot = `${kind}|${novelId}`;
  const existing = timers.get(slot);
  if (!existing) return;
  clearTimeout(existing);
  timers.delete(slot);
  void pushNovelStack(novelId, kind).catch((e) => {
    console.warn("[stack] 补推那一发抛了:", e);
  });
}

export function clearStackSchedule(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  lastSent.clear();
}

/** 云上那一格读出来的整叠；形状不认识就当没有（不许猜一个空对象把本机那叠判成"云上删光了"） */
function stackOf(row: CloudDataRow): StackJson | null {
  const raw = row.json as Partial<StackJson> | null;
  if (!raw || typeof raw !== "object") return null;
  if (raw.v !== 1 || !raw.data || typeof raw.data !== "object") return null;
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const deleted = typeof raw.deleted === "number" && Number.isFinite(raw.deleted) && raw.deleted > 0 ? raw.deleted : undefined;
  return { v: 1, data: raw.data, updatedAt, ...(deleted ? { deleted } : {}) };
}

/**
 * 把云上这一类的所有行取回本机，**整叠**落。
 * **这一只手不许抛**（同 `cell.ts`：它是书架那一次成功读取之后的顺带动作，抛出去会把已经拿到手的那半毁掉）。
 */
export async function pullCloudStacks(kind: CloudStackKind, deps: StackDeps = {}, creds?: { cfg: CloudConfig; session: CloudSession }): Promise<StackPullSummary> {
  const s: StackPullSummary = { status: "done", added: 0, replaced: 0, deleted: 0, kept: 0, absurd: 0, orphan: 0, unknownShape: 0, superseded: 0 };
  let cfg: CloudConfig;
  let session: CloudSession;
  if (creds) {
    cfg = creds.cfg;
    session = creds.session;
  } else {
    // 「这一只手不许抛」是自家注释许的愿（同 cell.ts）：出口层的红也收成 failed，
    // 不许让 openGate 那一发把契约炸穿（第八轮 P3 深审）
    let gate: Awaited<ReturnType<typeof openGate>>;
    try {
      gate = await openGate(deps);
    } catch {
      return { ...s, status: "failed", reason: "server" };
    }
    if (!gate.ok) return { ...s, status: "skipped", why: gate.why };
    cfg = gate.cfg;
    session = gate.session;
  }

  let rows: CloudDataRow[];
  try {
    // `includeDeleted`：整叠被本人删过也是**一句要传播的话**（㉝③），过滤掉就等于把那叠又发回来一次
    rows = await listCloudData(cfg, session, kind, { cloudFetch: deps.cloudFetch, includeDeleted: true });
  } catch (e) {
    return { ...s, status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }

  try {
    const db = getUserDB();
    const nowMs = deps.now ?? Date.now();
    const byHash = new Map<string, string>();
    for (const m of await db.novels.toArray()) if (m.contentHash) byHash.set(m.contentHash, m.id);
    const table = stackTable(kind);

    for (const row of rows) {
      const novelId = byHash.get(row.key);
      const stack = novelId ? stackOf(row) : null;
      if (!novelId) {
        s.orphan += 1;
        continue;
      }
      if (!stack) {
        s.unknownShape += 1;
        continue;
      }
      // ㉛：这一行的设备钟不可信 ⇒ 整叠改用云端到达时刻那把
      const eff = effectiveProgressTime(row, nowMs);
      if (eff.clock === "arrived") s.absurd += 1;
      // R6A-1：叠内那把设备戳（json.updatedAt）可能被钟快的设备写到未来——SQL CAS 只钳
      // 列戳不钳 json。比戳、落库、水位三处一律用钳后的有效时刻：叠内戳跑到 24h 窗外
      // 就降级成这一行的有效时刻（列戳可信时是它，被钳过时是到达时刻），别让 2099 顺着
      // `remoteMs`／`rec.updatedAt`／GC 水位任何一条缝进来。
      const clampFuture = (ms: number, fallback: number): number =>
        ms - nowMs <= CLOUD_CLOCK_ABSURD_MS ? ms : fallback;
      const remoteMs = eff.clock === "arrived"
        ? (eff.ms || nowMs)
        : clampFuture(stack.updatedAt, eff.ms || nowMs);
      const cellDeleted = row.deleted === true;
      const local = (await table.get(novelId)) as StackRow | undefined;
      if (local && remoteMs <= (Number(local.updatedAt) || 0)) {
        s.kept += 1;
        continue;
      }
      if (local && String(local.novelId ?? "") !== novelId) {
        // 那一枚指纹在本机指到别的行上（库被并过）：宁可漏合也不改错书
        s.kept += 1;
        continue;
      }

      const rawDeleted = cellDeleted ? (typeof stack.deleted === "number" ? stack.deleted : eff.ms || nowMs) : stack.deleted;
      const deleted = typeof rawDeleted === "number" ? clampFuture(rawDeleted, remoteMs) : rawDeleted;
      const rec: Record<string, unknown> = {
        id: novelId,
        novelId,
        data: stack.data,
        createdAt: local?.createdAt || remoteMs,
        // 不刷成"现在"：刷新会把刚取回的那叠当成本机最新，下一发推回去会盖掉另一台更新的编辑。
        // 也不刷成叠内原戳：钟快设备的那把 2099 落进本机行，这台从此比谁都是"旧"的（R6A-1）。
        updatedAt: remoteMs,
      };
      if (deleted !== undefined) rec.deleted = deleted;
      if (local && !deleted) {
        // 甲那一记：本机这叠被整叠换掉 ⇒ 换掉的那份留在行上，界面上读得到、能换回来
        const kept: SupersededStack = {
          data: local.data,
          updatedAt: local.updatedAt,
          replacedAt: nowMs,
          from: "cloud",
          ...(typeof local.deleted === "number" ? { deleted: local.deleted } : {}),
        };
        rec.superseded = kept;
        s.replaced += 1;
      } else if (deleted) {
        s.deleted += 1;
        // 跟着软删也把本机原来那份留着：删这一下是**那台**做的决定，这台想留回去要有得留
        if (local && typeof local.deleted !== "number") {
          rec.superseded = { data: local.data, updatedAt: local.updatedAt, replacedAt: nowMs, from: "cloud" };
        }
      } else {
        s.added += 1;
      }
      await table.put(rec as never);
      if (rec.superseded) s.superseded += 1;
      // 取回这一侧也要盖水位（同 `cell.ts`）：云上那一格装的内容本机已经拿到了，
      // 更老的墓碑从此可以被 GC 抹掉而**不会**让那一叠在对面上复活——风险由云上那一行担着，不是由这台担。
      // 水位用钳后的时刻：2099 的水位会让墓碑永远轮不到 GC（R6A-1）。
      markCellSynced(kind, novelId, Math.max(remoteMs, typeof deleted === "number" ? deleted : 0));
    }
    return { ...s, status: "done" };
  } catch {
    return { ...s, status: "failed", reason: "local" };
  }
}

export type StackRestoreOutcome =
  | { status: "nothing" }
  | { status: "restored"; pushed: StackPushOutcome };

/**
 * 把 `superseded` 那份换回来（界面上那颗「换回我原来那份」）。
 *
 * 换回来算**这台在这一刻做的一个决定**，所以被换回来的那叠刷成"现在"、并把刚才在用那份换成 `from: "back"`
 * 留在原处——两下都留手，按错了还能再换回去。刷时刻不是耍赖：不刷的话对面比戳发现自己的更新，
 * 下一轮取回又把这份换掉，那一记手动决定就白按了。
 */
export async function restoreSupersededStack(novelId: string, kind: CloudStackKind, deps: StackDeps = {}): Promise<StackRestoreOutcome> {
  const table = stackTable(kind);
  const row = (await table.get(novelId)) as StackRow | undefined;
  const back = row?.superseded;
  if (!row || !back || !back.data || typeof back.data !== "object") return { status: "nothing" };
  const wall = deps.now ?? Date.now();
  // 本机这一行的时刻可能来自云上（对面钟快一分钟也合法）。只刷成“现在”仍会输给 CAS，
  // 症状是按钮点了、本机换了、云上没换——所以至少要比正在被换下的这一行新。
  const current = Number(row.updatedAt);
  const nowMs = Number.isFinite(current) ? Math.max(wall, current + 1) : wall;
  const rec: Record<string, unknown> = {
    ...row,
    data: back.data,
    updatedAt: nowMs,
    superseded: { data: row.data, updatedAt: row.updatedAt, replacedAt: nowMs, from: "back" },
  };
  // 被换回来那份带着墓碑，就照它落回软删；没有就**摘掉本机那一枚**（换回来就是把这份救活）
  if (typeof back.deleted === "number") rec.deleted = back.deleted;
  else delete rec.deleted;
  await table.put(rec as never);
  // 那本字典按**指纹**记账，不按本机那一行的 id（丁之后两者相等，但升级前那批随机 id 的行不相等——按错键等于没删，
  // 换回来的那叠会被判成"云上已经是最新的"，那一记手动决定压根推不出去）
  const hash = (await getUserDB().novels.get(novelId))?.contentHash;
  if (hash) lastSent.delete(`${kind}|${hash}`);
  return { status: "restored", pushed: await pushNovelStack(novelId, kind, deps) };
}

/** 界面上那一行（甲：换掉的这一下要看得见）。没有 `superseded` 就回空串，组件据此决定挂不挂 */
export function stackSupersededText(kind: CloudStackKind, row?: { superseded?: SupersededStack } | null): string {
  const back = row?.superseded;
  if (!back) return "";
  const what = CLOUD_STACK_LABEL[kind];
  const at = new Date(Number(back.updatedAt) || 0).toISOString().slice(0, 16).replace("T", " ");
  return back.from === "back"
    ? `刚才把${what}换回来过（之前那份是 ${at} 写的那一叠，还想换回去就再点一次）`
    : `《${what}》这一叠被另一台那份换掉了（换掉那份是 ${at} 写的那一叠，还留着）`;
}

/** 取回之后要说的那句实话 */
export function stackPullText(kind: CloudStackKind, s: StackPullSummary): string {
  const what = CLOUD_STACK_LABEL[kind];
  if (s.status === "skipped") return s.why === "off" ? `云端开关没开，${what}一个字都没动` : `云端还没登录，${what}没取`;
  if (s.status === "failed") {
    if (s.reason === "local") return `云端${what}没取回来（或只合了一半）：这台机器读不出自己的库，已落 ${s.added + s.replaced + s.deleted} 叠`;
    return `云端${what}没取回来：${s.reason ? new CloudError(s.reason, 0, "").message : "云端回了一个没认出来的错"}`;
  }
  const parts = [`云端${what}：落回 ${s.added} 叠（这台原来没有）`];
  if (s.replaced) parts.push(`整叠换掉 ${s.replaced} 叠（换掉的还留着，能换回来）`);
  if (s.deleted) parts.push(`${s.deleted} 叠跟着云上删掉`);
  if (s.kept) parts.push(`${s.kept} 叠这台更新`);
  if (s.absurd) parts.push(`${s.absurd} 叠按云端收到的时刻算（那台设备的钟差得离谱）`);
  if (s.orphan) parts.push(`${s.orphan} 格这台没有那本书`);
  if (s.unknownShape) parts.push(`${s.unknownShape} 格形状不认识，一个字没动`);
  return parts.join("，");
}
