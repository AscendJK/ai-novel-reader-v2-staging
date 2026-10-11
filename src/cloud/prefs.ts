/**
 * 期末＝偏好上云／下云（口径 ①／②／㉛ ＋ 制作人 2026-10-11 拂晓拍的**甲甲甲**）。
 *
 * 这一类与三期同格（**一格装一份、冲突整包换**），因为口味本身就是互相咬着的：
 * 字号配行距、引擎配音色，逐格并会拼出一套谁都没挑过的组合。不一样的是两件事：
 *
 * 1. **它不属于任何一本书** ⇒ `key` 用固定字面 `global`（②甲，这一条改写 ㉜：按书的五类用指纹）。
 *    一人一格照旧（㉚：RLS 只到自己名下，家人之间互相看不见）。
 * 2. **本机那一份在 localStorage、不在 Dexie**，而且是**按用户一把键**（③甲，见 `src/lib/prefs.ts`）。
 *    所以这一层没有 `novelId` 可拿，落库／比戳都走 `lib/prefs` 那几只手。
 *
 * 甲那句"换掉那一下不许静默"在这儿同样成立：云上那份赢 ⇒ 整包落本机，同时把**被换掉那一套**
 * 留在本机（`novel-reader-prefs-superseded`），设置→云端那一屏读得到、能一键换回（`restoreSupersededPrefs`）；
 * 换回算这台此刻的一个新决定 ⇒ 时刻刷成"现在"再推。
 *
 * **反过来的那一支也补了话**（制作人 2026-10-11 凌晨「并发那一格可以改」＝甲，文档 §58.9）：本机这份赢
 * （`kept`）时，以前是"什么都不留、界面上一个字都没有"，而同一账号两台各挑一套、两把钟一模一样那一形
 * 真在云上量到了（§58.7）——结果是两台**永久分叉且零提示零出口**。现在：云上那套不是这台放上去的
 * 就把那一套存下来（`novel-reader-prefs-fork`）并给设置页一行话＋一颗「换成云端的阅读口味」；
 * 是这台自己上一次推的那一套就闭嘴（`novel-reader-prefs-known` 那枚锚分得开这两种，见 `lib/prefs.ts`）。
 * **㉛ 那把钟与谁赢的规则一个字没改**，书架回执那句也不动（`kept` 不进 `applied + unknownShape` 那两枚计数，
 * 这是 `cloud-prefs.test.ts` 早就钉着的既有语义）。
 *
 * 与三期不同的一条：**这一类不做墓碑**（③问之外我按默认走的那条）——界面上压根没有"删除我的口味"那颗按钮，
 * 所以推那一发永远不带 `deleted`，取回那一发用 `listCloudData` 的默认过滤（`deleted=is.false`）。
 * 那条"下云不许过滤墓碑"的规矩只管有墓碑的四类（进度／笔记／摘要／地图／图谱），这里没有要传播的删除。
 *
 * 两道闸（⑩／㉞）在 `src/hooks/useCloudCellSync.ts` 那一扇门后，`cloud-enable-gate.test.ts` 按出口扫。
 */
import {
  CLOUD_ERROR_TEXT,
  CLOUD_PREFS_KEY,
  CLOUD_PREFERENCES_KIND,
  CloudError,
  listCloudData,
  upsertCloudData,
  type CloudConfig,
  type CloudDataRow,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
} from "./client";
import { getLiveSession, loadCloudConfig } from "./auth";
import { effectiveProgressTime } from "./progress";
import {
  applyPrefsSnapshot,
  prefsSig,
  readPrefsFork,
  readPrefsKnown,
  readPrefsSnapshot,
  readPrefsSuperseded,
  restorePrefsSnapshot,
  writePrefsFork,
  writePrefsKnown,
  writePrefsSuperseded,
  type PrefsData,
} from "@/lib/prefs";

/** 界面与回执共用的一张表，别在组件里另抄文案（判据按这些字面量钉） */
export const CLOUD_PREFS_LABEL = "阅读口味";

export const CLOUD_PREFS_DEBOUNCE_MS = 8000;

/** 云上一格 `json` 的形状。`v` 是给以后改形状留的钩子：读的时候不认识的值一律当"这格不是我们写的" */
interface PrefsJson {
  v: 1;
  data: PrefsData;
  /** 那一套口味在它自己那台上的设备时刻（㉛：行上 `updated_at` 与它同源） */
  updatedAt: number;
}

export type PrefsSkipWhy = "off" | "signed_out" | "empty";

export type PrefsPushOutcome =
  | { status: "skipped"; why: PrefsSkipWhy }
  | { status: "pushed" }
  | { status: "unchanged" }
  | { status: "failed"; reason: CloudErrorKind };

export interface PrefsPullSummary {
  status: "skipped" | "done" | "failed";
  why?: PrefsSkipWhy;
  /** `"local"`＝这一台读不出／写不进自己的 localStorage，与云端没关系（坑 136：并进 `server` 会说假话） */
  reason?: CloudErrorKind | "local";
  /** 云上落进本机的那几格（白名单里的那几枚键） */
  applied: number;
  /** 本机原来那一套被整包换掉（换掉那套留在本机，界面上能换回） */
  replaced: number;
  /** 本机这一套更新，云上那格盖不动 */
  kept: number;
  /** 赢家是云端到达时刻那把（那台的钟差得离谱） */
  absurd: number;
  /** 此刻本机留着能换回的那一套（＝设置页该出现那一行话） */
  superseded: number;
  /** 云上那格形状不认识 ⇒ 一个字都不动 */
  unknownShape: number;
}

export interface PrefsDeps {
  cloudFetch?: CloudFetch;
  now?: number;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/** 两道闸（⑩／㉞）：开关关着／没会话，一发都不许出去 */
async function openGate(deps: PrefsDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/** 这台记得"上一次推出去的是哪一套"：进程内够用（重启后重发同一格只是多发一发，不亏数据） */
let lastSent = "";

/**
 * 把本机这一套口味推上云。
 * **白名单在 `lib/prefs` 那一头已经滤过**（离线模式／调试／`modelDownloaded` 都不在快照里），
 * 这里再挡一手：本机压根没挑过口味（快照空）⇒ 一发都不许推，否则会把云上那一格抹成空的。
 */
export async function pushPrefs(deps: PrefsDeps = {}): Promise<PrefsPushOutcome> {
  const gate = await openGate(deps);
  if (!gate.ok) return { status: "skipped", why: gate.why };
  const snap = readPrefsSnapshot();
  if (Object.keys(snap.data).length === 0) return { status: "skipped", why: "empty" };
  const sig = prefsSig(snap);
  if (lastSent === sig) return { status: "unchanged" };
  const json: PrefsJson = { v: 1, data: snap.data, updatedAt: snap.updatedAt };
  try {
    await upsertCloudData(
      gate.cfg,
      gate.session,
      { kind: CLOUD_PREFERENCES_KIND, key: CLOUD_PREFS_KEY, json, updated_at: isoOf(snap.updatedAt) },
      { cloudFetch: deps.cloudFetch },
    );
    lastSent = sig;
    // 那一枚锚只在**真落地的这一发**上刷：`unchanged` 不发公网，云上那格还带着它自己那把旧时刻，
    // 拿本机新钟去刷锚会把"我自己上一次推的那一套"认歪成"另一台挑的"。
    writePrefsKnown({ sig, updatedAt: snap.updatedAt });
    // 云上那一格装的现在就是这台这一套 ⇒ 并发那一格那行话跟着没
    writePrefsFork(null);
    return { status: "pushed" };
  } catch (e) {
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;

/** 挂点用的防抖：连着拖字号滑杆只出去一发（字号每动一下都改一次 localStorage） */
export function schedulePrefsPush(delayMs: number = CLOUD_PREFS_DEBOUNCE_MS, deps: PrefsDeps = {}): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void pushPrefs(deps);
  }, delayMs);
}

/** 回书架／离开这一面时不等满防抖：读者很可能再也不动口味，等满 8 秒等于那一套没上云 */
export function flushPrefsPush(): void {
  if (!timer) return;
  clearTimeout(timer);
  timer = null;
  void pushPrefs();
}

export function clearPrefsSchedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  lastSent = "";
}

/** 云上那一格读出来的整套口味；形状不认识就当没有（不许猜一个空对象把本机那套判成"云上挑了默认"） */
function prefsOf(row: CloudDataRow): PrefsJson | null {
  const raw = row.json as Partial<PrefsJson> | null;
  if (!raw || typeof raw !== "object") return null;
  if (raw.v !== 1 || !raw.data || typeof raw.data !== "object" || Array.isArray(raw.data)) return null;
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const data: PrefsData = {};
  for (const [key, value] of Object.entries(raw.data)) {
    // 值只收字符串：云上多塞一格数字／对象，或压根是别的产品写的形状，整格放弃
    if (typeof value !== "string") return null;
    data[key] = value;
  }
  return { v: 1, data, updatedAt };
}

/**
 * 把云上那一格取回本机，**整包**落。
 * **这一只手不许抛**（同 `cell.ts`／`stack.ts`：它是书架那一次成功读取之后的顺带动作，
 * 抛出去会把已经拿到手的那半毁掉，而且本机读写不出 localStorage 不能甩锅给云端）。
 */
export async function pullCloudPrefs(deps: PrefsDeps = {}, creds?: { cfg: CloudConfig; session: CloudSession }): Promise<PrefsPullSummary> {
  const s: PrefsPullSummary = { status: "done", applied: 0, replaced: 0, kept: 0, absurd: 0, superseded: 0, unknownShape: 0 };
  let cfg: CloudConfig;
  let session: CloudSession;
  if (creds) {
    cfg = creds.cfg;
    session = creds.session;
  } else {
    const gate = await openGate(deps);
    if (!gate.ok) return { ...s, status: "skipped", why: gate.why };
    cfg = gate.cfg;
    session = gate.session;
  }

  let rows: CloudDataRow[];
  try {
    // 默认过滤（`deleted=is.false`）：这一类不写墓碑，没有要传播的删除（见顶上那段）
    rows = await listCloudData(cfg, session, CLOUD_PREFERENCES_KIND, { cloudFetch: deps.cloudFetch });
  } catch (e) {
    return { ...s, status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
  if (rows.length === 0) {
    writePrefsFork(null); // 云上那一格没了 ⇒ 那一行话跟着没，不许留一句过期话在设置页上
    return s;
  }
  const row = rows[0];
  const remote = prefsOf(row);
  if (!remote) {
    s.unknownShape = 1;
    return s;
  }

  try {
    const nowMs = deps.now ?? Date.now();
    // ㉛：这一行的设备钟不可信 ⇒ 整格改用云端到达时刻那把
    const eff = effectiveProgressTime(row, nowMs);
    if (eff.clock === "arrived") s.absurd = 1;
    const remoteMs = eff.clock === "arrived" ? (eff.ms || nowMs) : remote.updatedAt;
    const local = readPrefsSnapshot();
    const hasLocal = Object.keys(local.data).length > 0;
    const remoteSig = prefsSig(remote);
    if (hasLocal && remoteMs <= local.updatedAt) {
      s.kept = 1;
      // ㉛ 那把钟、谁赢的规则、以及"这一支不说回执那句"全没动。动的只有它说完之后留不留东西：
      // 同一账号两台各挑一套、两把钟一模一样 ⇒ 一定有一台走这一支，而它以前三样都不留（§58.7）。
      // 两种 `kept` 只有那枚锚分得开：云上那套**是这台自己推上去的**（我这台又改了还没推）⇒ 不许喊；
      // 不是这台推的 ⇒ 那一套存下来，设置页要说、要给出口。
      const known = readPrefsKnown();
      const ownCopy = known !== null && known.sig === remoteSig && known.updatedAt === remote.updatedAt;
      writePrefsFork(ownCopy ? null : { data: remote.data, updatedAt: remote.updatedAt, seenAt: nowMs });
      return s;
    }
    s.applied = applyPrefsSnapshot(remote.data, remote.updatedAt);
    // 甲那一记：本机这一套被整包换掉 ⇒ 换掉那套留在本机，设置页读得到、能换回来
    if (hasLocal) {
      writePrefsSuperseded({ data: local.data, updatedAt: local.updatedAt, replacedAt: nowMs, from: "cloud" });
      s.replaced = 1;
      s.superseded = 1;
    }
    // 水位：云上那一格装的东西本机已经拿到了，改回去之前不必再推一发
    lastSent = remoteSig;
    // 锚跟着刷成云上那一套：本机现在就是它，下一次取回再读到同一格时不许喊分叉（自己跟自己分叉）
    writePrefsKnown({ sig: remoteSig, updatedAt: remote.updatedAt });
    writePrefsFork(null);
    return { ...s, status: "done" };
  } catch {
    return { ...s, status: "failed", reason: "local" };
  }
}

export type PrefsRestoreOutcome =
  | { status: "nothing" }
  | { status: "restored"; pushed: PrefsPushOutcome };

export type PrefsForkTakeOutcome =
  | { status: "nothing" }
  | { status: "taken"; applied: number };

/**
 * 把被换掉那一套换回来（设置→云端那一屏那颗「换回之前那份口味」）。
 * 刷时刻与 `from: "back"` 那两下的理由同三期（`stack.ts` 里那段）：那一记手动决定算这台此刻的新选择。
 */
export async function restoreSupersededPrefs(deps: PrefsDeps = {}): Promise<PrefsRestoreOutcome> {
  const back = readPrefsSuperseded();
  if (!back || Object.keys(back.data).length === 0) return { status: "nothing" };
  restorePrefsSnapshot(back);
  // 换回之后签名一定和"上一次推出去的"不同；不清这格会被判成 unchanged，那一记手动决定压根推不出去
  lastSent = "";
  return { status: "restored", pushed: await pushPrefs(deps) };
}

/** 换回之后要说的那句实话（`""`＝本机与云上都是这一份了）。同 `stackRestoreText`：**没成不许静默** */
export function prefsRestoreText(o: PrefsRestoreOutcome): string {
  const what = CLOUD_PREFS_LABEL;
  if (o.status === "nothing") return `没有可换回的${what}了（可能刚刚又被另一台改过）`;
  const p = o.pushed;
  if (p.status === "pushed" || p.status === "unchanged") return "";
  if (p.status === "failed") return `${what}已经换回本机这一份，但云上那一格没换回来：${CLOUD_ERROR_TEXT[p.reason] ?? "云端回了一个没认出来的错"}`;
  if (p.why === "off") return `${what}已经换回本机这一份，但云端开关是关的，对面那一格还是另一台那套`;
  if (p.why === "signed_out") return `${what}已经换回本机这一份，但云端还没登录，对面那一格还是另一台那套`;
  return `${what}已经换回本机这一份，但云上那一格没动：这一台还没挑出过任何口味`;
}

/** 界面上那一行话（甲：换掉的这一下要看得见）。没有留手就回空串，组件据此决定挂不挂 */
export function prefsSupersededText(): string {
  const back = readPrefsSuperseded();
  if (!back || Object.keys(back.data).length === 0) return "";
  const at = new Date(Number(back.updatedAt) || 0).toISOString().slice(0, 16).replace("T", " ");
  return back.from === "back"
    ? `刚才把${CLOUD_PREFS_LABEL}换回来过（之前那一套是 ${at} 挑的，还想换回去就再点一次）`
    : `这一套${CLOUD_PREFS_LABEL}被另一台那份换掉了（换掉那套是 ${at} 挑的，还留着）`;
}

/**
 * 把云上那一套换上本机（并发那一格缺的那只出口）。
 * **一发都不出**：云上那一格装的本来就是这一套，再推一发＝把对面刚挑的原样顶回去（同"取回不许反推"）。
 * 落的形状与一次正常取回同：整包、照它自己的时刻、本机这一套变成留手——于是那颗「换回那一份」跟着管这一形，
 * 按错了还能换回来（那一下算这台的新决定，照旧刷成"现在"再推）。
 */
export function takeCloudPrefsFork(): PrefsForkTakeOutcome {
  const fork = readPrefsFork();
  if (!fork || Object.keys(fork.data).length === 0) return { status: "nothing" };
  const live = readPrefsSnapshot();
  const applied = applyPrefsSnapshot(fork.data, fork.updatedAt);
  // 本机压根没挑过口味 ⇒ 没有值得留手的东西（与 `restorePrefsSnapshot` 同一格理由）
  if (Object.keys(live.data).length > 0) {
    writePrefsSuperseded({ data: live.data, updatedAt: live.updatedAt, replacedAt: Date.now(), from: "cloud" });
  }
  writePrefsFork(null); // 换完了 ⇒ 那一行话不再喊，那颗按钮也没了东西可换
  const sig = prefsSig(fork);
  lastSent = sig; // 云上那一格装的本来就是这一套：水位跟着对上，同内容不再多发一发
  writePrefsKnown({ sig, updatedAt: fork.updatedAt });
  return { status: "taken", applied };
}

/** 那一行话（甲那句"不许静默"补到 `kept` 这一支上）。没有存根就回空串，组件据此决定挂不挂 */
export function prefsForkText(): string {
  const fork = readPrefsFork();
  if (!fork || Object.keys(fork.data).length === 0) return "";
  const at = new Date(Number(fork.updatedAt) || 0).toISOString().slice(0, 16).replace("T", " ");
  return `云上那套${CLOUD_PREFS_LABEL}跟你这台现在用的不一样（那套是 ${at} 挑的），这次没换掉你这台`;
}

/** 按了「换成云端那一份」之后要说的那句实话（同 `prefsRestoreText`：成了就闭嘴，没成不许静默） */
export function prefsForkTakeText(o: PrefsForkTakeOutcome): string {
  const what = CLOUD_PREFS_LABEL;
  if (o.status === "nothing") return `没有可换的云端${what}了（那一套可能刚刚又被改过，或者这一台已经换成它那套了）`;
  return o.applied > 0 ? "" : `云上那套${what}一个字也没落进本机：这台机器读不出自己的设置`;
}

/** 取回之后要说的那句实话 */
export function prefsPullText(s: PrefsPullSummary): string {
  const what = CLOUD_PREFS_LABEL;
  if (s.status === "skipped") return s.why === "off" ? `云端开关没开，${what}一个字都没动` : `云端还没登录，${what}没取`;
  if (s.status === "failed") {
    if (s.reason === "local") return `云端${what}没取回来（或只落了一半）：这台机器读不出自己的设置`;
    return `云端${what}没取回来：${s.reason ? new CloudError(s.reason, 0, "").message : "云端回了一个没认出来的错"}`;
  }
  if (s.unknownShape) return `云端那一格${what}形状不认识，一个字没动`;
  const parts: string[] = [];
  if (s.applied) parts.push(`云上那套${what}落回本机 ${s.applied} 格`);
  if (s.replaced) parts.push("本机原来那一套留着，设置里能换回来");
  if (s.kept) parts.push(`本机这套${what}更新，云上那格没盖动它`);
  if (s.absurd) parts.push(`按云端收到的时刻算（那台设备的钟差得离谱）`);
  return parts.length ? `云端${what}：${parts.join("，")}` : "";
}
