/**
 * 一期＝进度上云／下云（口径 ①／②／㉛／㉜／㉞，文档 §34 与 §38）。
 *
 * 这一层只管**送什么、认什么回来、两台怎么合**，网络原语全在 `client.ts`。三条不是随手定的形状：
 *
 * 1. **`key` 只用 `content_hash`**。本机的 `novelId` 与 `chapterId` 是导入那一刻现造的 UUID
 *    （`parsers/utils.ts:17-38`），换设备或重导一次就变——拿它们当键，两台的进度互相看不见，
 *    更糟的是会把一台的旧位置并到另一台的一本书上。json 里也**只带第几章**（`chapterIndex`），
 *    落回本机时按索引查本机那章的 id（`useSyncOrchestration.ts:138-142` 早就在同族地重映射 id）。
 * 2. **两把戳**（㉛）：`updated_at` 是本机时刻（客户端送），`arrived_at` 归云端触发器（一个字都不送，
 *    `client.ts` 那一只手是拼正文而不是转发调用方对象，所以这一条不靠调用方自觉）。
 *    融合规则落在 `effectiveProgressTime`：一行自己的两把戳差过 24 小时＝那把设备钟不可信，
 *    这一格改用云端到达时刻；赢家是哪把要能说出来（管理页那一格欠着，见 §38.6）。
 * 3. **幂等**：进度一天改几百次，每一次都上公网会把那朵免费档的出站与请求都刷干净。
 *    同一本内容没变就不发第二发（`lastSentSig`）；挂点那一只手再防抖一次（连着翻页只出去一发）。
 *
 * 没做的两格，点名而不是悄悄省：软删传播（㉝③）一期不做——进度这一类界面上没有"删掉这一条"的动作，
 * 那一格真长起来是在二期笔记；失败不建待传账——进度下一次变更自己会再来一发，挂个队列只会多一份对不上的账。
 */

import { getUserDB } from "@/db/database";
import { getChapterIdAt } from "@/db/repositories";
import { useNovelStore, type ReadPosition } from "@/stores/novel-store";
import {
  CLOUD_PROGRESS_KIND,
  CLOUD_ERROR_TEXT,
  listCloudData,
  writeCloudCellIfNewer,
  CloudError,
  type CloudConfig,
  type CloudDataRow,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
} from "./client";
import { getLiveSession, loadCloudConfig } from "./auth";
import { progressSentSig } from "./progress-sig";
import { userKey } from "@/lib/user-utils";
import { clearAt, noteAt, UNSENT_KEY } from "./unsent";

/** ㉛ 那句"差得离谱"落成的一个数：两把戳差过一天＝那把设备钟不可信 */
export const CLOUD_CLOCK_ABSURD_MS = 24 * 60 * 60 * 1000;

/** 挂点防抖的默认秒数：一次翻页不该换一发公网，读到章末那一停自然会送出去 */
export const CLOUD_PROGRESS_DEBOUNCE_MS = 8000;

/** 云上那一格 json 的形状：只有索引与滚动，没有本机会变的 UUID */
export interface CloudProgressJson {
  chapterIndex: number;
  scrollTop?: number;
  chapterOffset?: number;
}

export type ProgressSkipWhy = "off" | "signed_out" | "no_hash" | "no_position";

export type ProgressPushOutcome =
  | { status: "skipped"; why: ProgressSkipWhy }
  | { status: "pushed"; key: string }
  | { status: "unchanged"; key: string }
  | { status: "stale"; key: string }
  | { status: "failed"; reason: CloudErrorKind };

export interface ProgressPullSummary {
  status: "skipped" | "done" | "failed";
  why?: ProgressSkipWhy;
  /**
   * `"local"` 是**这一台**读不出自己的书架（Dexie 被别的标签页锁住／配额炸了），与云端没关系。
   * 这一格必须单独存在：把它并进 `server` 会对用户说一句假话（"云端回了一个没认出来的错"），
   * 而云端那一发其实是成功的——书架上明明看见了书。
   */
  reason?: CloudErrorKind | "local";
  /** 云端那份赢了并落到本机的那几本 */
  applied: number;
  /** 本机那份更新，云端没盖动它 */
  kept: number;
  /** 云端说在第几章，可本机这本书压根没那么多章（换书／重导过）——一格都没动 */
  unreachable: number;
  /** 这一格里赢家是云端到达时刻（那把设备钟不可信） */
  absurd: number;
}

export interface ProgressDeps {
  cloudFetch?: CloudFetch;
  /** 测试里要的是可控的时刻；产品代码不传，走 `Date.now()` */
  now?: number;
  /** 补推账落在哪一把键上（完整 storage key，含用户后缀）。flushUnsent 传入自己
   * 开头算好的那把——推手在飞期间换了身份也不许把账记到新那位名下（B1 根治）。
   * 不传＝按当下身份算（历史行为，向后兼容）。 */
  ledgerKey?: string;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/** 推送账的钥匙——公式独立在 `progress-sig.ts`（后端腿也要记同一笔账，对抗复审 A4） */
export function sentSig(key: string, json: CloudProgressJson, deviceMs: number): string {
  return progressSentSig(key, json.chapterIndex, json.scrollTop, json.chapterOffset, deviceMs);
}

/** 这一台这台浏览器记得"上一次送出去的是什么"：进程内就够，重启后重发一次同一格不亏什么 */
const lastSent = new Map<string, string>();

/**
 * 后端腿（`sync-bridge.applySyncData`）落地进度后调它：按**同一公式**记一笔推送账，
 * 让云推手判 `unchanged` 销账——不然每条后端进度都会被当成本机改动白推一发上云
 * （对抗复审 A4 实锤），竞态窗内还会让后端旧值抢先盖掉云上更新的进度。
 * `json` 形状与 `CloudProgressJson` 相同（章号/滚动/偏移）。
 */
export function noteProgressSyncedFromServer(key: string, chapterIndex: number, scrollTop: number | undefined, chapterOffset: number | undefined, deviceMs: number): void {
  if (!key) return;
  lastSent.set(key, progressSentSig(key, chapterIndex, scrollTop, chapterOffset, deviceMs));
}

/** 读那一本在本机的事实：指纹（云端那一行的主键）与进度（含设备那把戳） */
async function readLocalTarget(novelId: string): Promise<{ key: string; pos: ReadPosition } | { why: ProgressSkipWhy }> {
  const record = await getUserDB().novels.get(novelId);
  const key = record?.contentHash;
  if (!key) return { why: "no_hash" };
  const pos = useNovelStore.getState().readingPositions[novelId];
  if (!pos || !Number.isInteger(pos.chapterIndex) || pos.chapterIndex < 0) return { why: "no_position" };
  return { key, pos };
}

/** 两道闸：开关关着／没会话，一发都不许出去（⑩／㉞） */
async function openGate(deps: ProgressDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/** 把本机那一条进度写成云上那一行 */
export function progressJsonOf(pos: ReadPosition): CloudProgressJson {
  return { chapterIndex: pos.chapterIndex, scrollTop: pos.scrollTop, chapterOffset: pos.chapterOffset };
}

/**
 * 进度上云那一只手。**只在内容变了才发**（`lastSent` 那一格签名），
 * 红一律回 `failed` 并带着云端那一格——界面上不弹"传成功了"那种空话。
 */
export async function pushNovelProgress(novelId: string, deps: ProgressDeps = {}): Promise<ProgressPushOutcome> {
  // 账落在哪一把键上：补发把开头算好的键穿进来；平时按当下身份算（新旧写法逐字节等价）
  const ledger = deps.ledgerKey ?? userKey(UNSENT_KEY);
  const target = await readLocalTarget(novelId);
  if ("why" in target) return { status: "skipped", why: target.why };
  const deviceMs = target.pos.updatedAt ?? deps.now ?? Date.now();
  const json = progressJsonOf(target.pos);
  const sig = sentSig(target.key, json, deviceMs);
  // `unchanged` 也算"云上已经是这一格"（`lastSent` 只在成功那一发或取回之后才写）⇒ 账要销掉
  if (lastSent.get(target.key) === sig) {
    clearAt(ledger, CLOUD_PROGRESS_KIND, target.key);
    return { status: "unchanged", key: target.key };
  }

  const gate = await openGate(deps);
  if (!gate.ok) {
    if (gate.why === "signed_out") {
      // 云端只是"这会儿没登录"，不是"没有云"：这一格必须留账，登录后补
      noteAt(ledger, CLOUD_PROGRESS_KIND, target.key, "signed_out");
      return { status: "failed", reason: "not_signed_in" };
    }
    return { status: "skipped", why: "off" };
  }

  try {
    const res = await writeCloudCellIfNewer(gate.cfg, gate.session, {
      kind: CLOUD_PROGRESS_KIND,
      key: target.key,
      json,
      // ②：只送设备那一把；`arrived_at` 压根不出现在这一发正文里
      updated_at: isoOf(deviceMs),
      deleted: false,
    }, { cloudFetch: deps.cloudFetch });
    // 无论赢没赢，这一份本机内容都不该反复重发：赢=云上已是它；输=云上有更新的，等下一次真实变更再试。
    lastSent.set(target.key, sig);
    clearAt(ledger, CLOUD_PROGRESS_KIND, target.key);
    return res.won ? { status: "pushed", key: target.key } : { status: "stale", key: target.key };
  } catch (e) {
    // E4：这一格没上去要挂账，不然掉线期间改的那一次永远上不去、界面上一个字都不说
    noteAt(ledger, CLOUD_PROGRESS_KIND, target.key, e instanceof CloudError ? e.kind : "server");
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
}

/** 挂点用的防抖：同一本连着变更只出去一发（切书时上一本那发照样会落，因为账按 novelId 记） */
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleProgressPush(novelId: string, delayMs: number = CLOUD_PROGRESS_DEBOUNCE_MS, deps: ProgressDeps = {}): void {
  const existing = timers.get(novelId);
  if (existing) clearTimeout(existing);
  timers.set(novelId, setTimeout(() => {
    timers.delete(novelId);
    void pushNovelProgress(novelId, deps);
  }, delayMs));
}

/** 立刻把那一本的防抖发出去（退出阅读／切书那一刻用得上，不等满 8 秒） */
export function flushProgressPush(novelId: string): void {
  const existing = timers.get(novelId);
  if (!existing) return;
  clearTimeout(existing);
  timers.delete(novelId);
  void pushNovelProgress(novelId);
}

export function clearProgressSchedule(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  lastSent.clear();
}

/** ㉛ 那把钟：一行自己的两把戳差过一天，或设备那把跑到未来一天以上＝不可信 */
export function effectiveProgressTime(row: Pick<CloudDataRow, "updated_at" | "arrived_at">, nowMs: number = Date.now()): { ms: number; clock: "device" | "arrived" } {
  const deviceMs = Date.parse(String(row.updated_at ?? ""));
  const arrivedMs = Date.parse(String(row.arrived_at ?? ""));
  const hasArrived = Number.isFinite(arrivedMs) && arrivedMs > 0;
  if (!Number.isFinite(deviceMs) || deviceMs <= 0) {
    return hasArrived ? { ms: arrivedMs, clock: "arrived" } : { ms: 0, clock: "device" };
  }
  // 两条都算"离谱"：一行自己的两把戳对不上，或设备那把跑到未来去了（跑到未来又拿不到云端那把＝永远赢，那就让它永远输）
  const absurd = (hasArrived && Math.abs(deviceMs - arrivedMs) > CLOUD_CLOCK_ABSURD_MS) || deviceMs - nowMs > CLOUD_CLOCK_ABSURD_MS;
  if (absurd) return hasArrived ? { ms: arrivedMs, clock: "arrived" } : { ms: 0, clock: "arrived" };
  return { ms: deviceMs, clock: "device" };
}

/** 一台设备上那一条进度的最小事实 */
export interface LocalProgressFact {
  chapterIndex: number;
  updatedAt: number;
}

/** ㉛ 的融合规则：平时比设备时刻，那把钟不可信才比云端到达时刻；大者赢 */
export function decideProgressMerge(local: LocalProgressFact | null, remote: CloudDataRow, nowMs?: number): { winner: "local" | "remote"; clock: "device" | "arrived" } {
  const eff = effectiveProgressTime(remote, nowMs);
  const localMs = local?.updatedAt ?? 0;
  return { winner: eff.ms > localMs ? "remote" : "local", clock: eff.clock };
}

/** 从云上那一行读出 json；形状不对就当没有（不许猜一个 0 出来把用户翻回第一章） */
function jsonOf(row: CloudDataRow): CloudProgressJson | null {
  const raw = row.json as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  const idx = raw.chapterIndex;
  if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) return null;
  const scrollTop = typeof raw.scrollTop === "number" ? raw.scrollTop : undefined;
  const chapterOffset = typeof raw.chapterOffset === "number" ? raw.chapterOffset : undefined;
  return { chapterIndex: idx, scrollTop, chapterOffset };
}

/**
 * 进度下云：书架「读取云端书库」那一发顺手做一次（㉞ 之后它是可选的那只手）。
 * 每一行按指纹找本机那一本，按**索引**换回本机的章节 id；本机没有这本、或那章在本机不存在，都不动。
 * 落下去时把**云上那把设备时刻**带回来当本机的 `updatedAt`——刷新成"现在"会把云端刚拿下来的旧值
 * 变成本机最新，下一发再推回去就盖掉了另一台的新进度。
 */
export async function pullCloudProgress(deps: ProgressDeps = {}, creds?: { cfg: CloudConfig; session: CloudSession }): Promise<ProgressPullSummary> {
  let cfg: CloudConfig;
  let session: CloudSession;
  if (creds) {
    // 调用方（书架那一只手）已经过完两道闸并把会话验过了，不再读一遍配置、不再续一次期
    cfg = creds.cfg;
    session = creds.session;
  } else {
    const gate = await openGate(deps);
    if (!gate.ok) return skipped(gate.why);
    cfg = gate.cfg;
    session = gate.session;
  }

  let rows: CloudDataRow[];
  try {
    rows = await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: deps.cloudFetch });
  } catch (e) {
    return { ...emptySummary(), status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }

  const summary = emptySummary();
  try {
    const store = useNovelStore.getState();
    const metas = await getUserDB().novels.toArray();
    const nowMs = deps.now ?? Date.now();

    for (const row of rows) {
      const meta = metas.find((m) => m.contentHash === row.key);
      if (!meta) {
        summary.kept += 1;
        continue;
      }
      const local = store.readingPositions[meta.id] ?? null;
      const decision = decideProgressMerge(local ? { chapterIndex: local.chapterIndex, updatedAt: local.updatedAt ?? 0 } : null, row, nowMs);
      if (decision.winner !== "remote") {
        summary.kept += 1;
        continue;
      }
      if (decision.clock === "arrived") summary.absurd += 1;
      const json = jsonOf(row);
      if (!json) {
        summary.unreachable += 1;
        continue;
      }
      const chapterId = await getChapterIdAt(meta.id, json.chapterIndex);
      if (!chapterId) {
        // 云端说在第 99 章，可本机这本书只有 3 章（换过文件／重导过）：一格都不许动
        summary.unreachable += 1;
        continue;
      }
      const effectiveMs = effectiveProgressTime(row, nowMs).ms;
      useNovelStore.getState().applyCloudPosition(meta.id, {
        chapterId,
        chapterIndex: json.chapterIndex,
        scrollTop: json.scrollTop,
        chapterOffset: json.chapterOffset,
        updatedAt: effectiveMs,
      });
      summary.applied += 1;
      // 幂等账要跟上：刚从云上拿下来的这一格本机就是最新，不该立刻再推回去。
      // 用**有效时刻**（钟离谱时是 arrived）：写回 raw 设备戳会让下一发把 2099 推上云。
      lastSent.set(row.key, sentSig(row.key, json, effectiveMs));
    }
    // store 里那份是拿之前的快照，合并完让界面重读一遍
    useNovelStore.getState().reloadReadingPositions();
    return { ...summary, status: "done" };
  } catch {
    // 这一只手**不许抛**：它是搭在「读取云端书库」那一发成功之后的顺带动作，
    // 抛出函数外会让调用方的 catch 把已经拿到手的目录一起清空（书架上一本都不剩，
    // 而云端那一发其实回得好好的——这是一句假话）。读不出本机列表的原因在本机，所以单独标成 `local`。
    return { ...summary, status: "failed", reason: "local" };
  }
}

function skipped(why: ProgressSkipWhy): ProgressPullSummary {
  return { ...emptySummary(), status: "skipped", why };
}

function emptySummary(): ProgressPullSummary {
  return { status: "done", applied: 0, kept: 0, unreachable: 0, absurd: 0 };
}

/** 下云那一只手要说的那句实话（书架那一栏读这一只，别在界面里另拼一句） */
export function progressPullText(summary: ProgressPullSummary): string {
  if (summary.status === "skipped") {
    return summary.why === "off" ? "云端开关没开，进度一个字都没动" : "云端还没登录，进度没取";
  }
  if (summary.status === "failed") {
    // 原因分两支说：本机读不出书架不能甩锅给云端（那一发常常是成功的），云端真错了才说云端
    if (summary.reason === "local") {
      return summary.applied > 0
        ? `云端进度只合了一半（这台机器读不出自己的书架）：已更新 ${summary.applied} 本`
        : "云端进度没取回来：这台机器读不出自己的书架，云端一个字都没动";
    }
    return `云端进度没取回来：${summary.reason ? new CloudError(summary.reason, 0, "").message : "云端回了一个没认出来的错"}`;
  }
  const parts = [`云端进度：更新 ${summary.applied} 本`];
  if (summary.kept) parts.push(`${summary.kept} 本这台更新`);
  if (summary.unreachable) parts.push(`${summary.unreachable} 本云端那章在这台对不上（换过文件？）`);
  if (summary.absurd) parts.push(`${summary.absurd} 本按云端收到的时刻算（那台设备的钟差得离谱）`);
  return parts.join("，");
}

/**
 * 「指认原文件」之后要说的那句实话（文档 §43 乙＋丙；界面读这一只，别自己拼一句）。
 *
 * 为什么函数在这层而不是在组件里：那一发到底**出去没出去**只有这只手知道，
 * 组件里拼会拼出"指纹补上了"这种半截真话——`skipped` 与 `failed` 都得各自有一句，
 * 而且不许说成功（`no_hash` 那一支就是今天静默跳过的那一格，界面上一个字都没有）。
 */
export function progressPushText(title: string, o: ProgressPushOutcome): string {
  switch (o.status) {
    case "pushed":
      return `《${title}》已重新识别完成，阅读进度已同步到云端`;
    case "unchanged":
      return `《${title}》已重新识别完成（云端已经是最新的）`;
    case "stale":
      return `《${title}》已重新识别完成，但云端有一份更新的进度，这台没有覆盖它`;
    case "skipped":
      if (o.why === "off") return `《${title}》已重新识别完成，但云端书库开关是关的，进度没有同步`;
      if (o.why === "signed_out") return `《${title}》已重新识别完成，但云端还没登录，进度没有同步`;
      if (o.why === "no_position") return `《${title}》已重新识别完成，这本书在这台设备上还没有阅读进度`;
      // 刚写完指纹却还说没指纹＝那一行压根没落住（这台机器里找不到那一本），不能说补上了
      return `《${title}》没能完成重新识别：这台设备还是没能认出它（刷新书架再试一次）`;
    case "failed":
      return `《${title}》已重新识别完成，但进度同步失败：${CLOUD_ERROR_TEXT[o.reason] ?? "云端回了一个没认出来的错"}`;
  }
}
