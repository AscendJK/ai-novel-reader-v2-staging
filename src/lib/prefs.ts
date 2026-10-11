/**
 * 期末（偏好上云）**本机那一份**。制作人 2026-10-11 拂晓三格都拍「甲」：
 *
 * - ① 范围＝排版那一组＋朗读那一组＋图谱人物上限。**设备级那两枚绝不进**：
 *   `novel-reader-offline-mode` 决定"这台要不要连后端服务器"（10-11 实测它**不管云端**，云端只认自己的开关），
 *   跟着上云等于让对面那台悄悄把后端同步关掉（自断）；
 *   `novel-reader-debug` 是这台机器的调试现场。凭证那一族（`isSensitiveSettingKey` 那五枚前缀）
 *   天生不在这套键名里——白名单不是黑名单，`cloud-prefs.test.ts` 两头都钉。
 *   朗读那只 blob 里 `modelDownloaded` 也不出去：那是"**这台**下过模型"的设备事实，跟过去会让对面
 *   以为自己也有离线模型，第一次朗读就卡在等一个压根不在本机的大文件上。
 * - ② 云上那一格的 `key`＝固定 `global`（一人一格）。这一条**改写 ㉜**：按书走的五类用 `content_hash`，
 *   偏好这一格不属于任何一本书。
 * - ③ 本机这一份从"整台设备一份"改成**按用户一份**（`userKey`）。三个家人共用一台电脑时，
 *   取回只该影响登录的那一个。老那一份（不带用户名的键）**首次读到就地迁一次**，迁不到＝回默认（界面看得见，不另加文案）。
 *
 * 这一只文件只管本机：读、写、时刻、被换掉那一份（甲那句"不许静默"）、以及"改过要喊一嗓子"的订阅。
 * 网络那一半在 `src/cloud/prefs.ts`，两道闸（⑩／㉞）在 `src/hooks/useCloudCellSync.ts` 那一扇门后。
 */
import { safeGet, safeSet } from "./storage";
import { userKey, userKeyFor } from "./user-utils";

/** 朗读那三引擎的参数挤在一只 blob 里；整包换的语义下，把它当**一格**就够（不再逐字段摊开） */
export const PREFS_TTS_KEY = "novel-reader-tts-settings";

/**
 * 朗读那只 blob 里**绝不上云、也不许被对面盖**的那几格。
 * 单列一份（不并进下面的整键清单）：它是 blob 的**字段**，`novel-reader-tts-settings` 这一整键照旧在白名单里，
 * 把两样混在一张表上，判据那条"两份清单不相交"会当场红在自己身上。
 */
export const PREFS_NEVER_SYNCED_FIELDS: readonly string[] = ["modelDownloaded"];

/**
 * 白名单。界面改这些键时走 `writePref`，云上取回时只认这些键——**多一个都不落本机**（判据钉那一格）。
 */
export const PREFS_SYNCED_KEYS = [
  "novel-reader-theme",
  "novel-reader-font-size",
  "novel-reader-font-weight",
  "novel-reader-line-height",
  "novel-reader-para-spacing",
  "novel-reader-font-family",
  "novel-reader-reading-mode",
  "novel-reader-auto-switch-page",
  "novel-reader-auto-read-interval",
  "novel-reader-auto-read-speed",
  "novel-reader-graph-char-limit",
  PREFS_TTS_KEY,
] as const;

/** 云上一格装的那一份：全部是字符串（blob 自己序列化），缺的键就是不存在的键 */
export type PrefsData = Record<string, string>;

export interface PrefsSnapshot {
  data: PrefsData;
  /** 这一份在**本机**的设备时刻（㉛：行上那把与它同源，对面比戳用的就是它） */
  updatedAt: number;
}

/** 甲那句"换掉那一下不许静默"：被换掉那一份留在本机，界面上读得到、能一键换回 */
export interface SupersededPrefs {
  data: PrefsData;
  updatedAt: number;
  replacedAt: number;
  /** `cloud`＝被对面那台换掉的；`back`＝按了「换回这一份」之后，刚才在用那一份变成留手 */
  from: "cloud" | "back";
}

/**
 * 并发那一格的两枚本机记录（制作人 2026-10-11 凌晨「并发那一格可以改」＝甲：只补可见性与出口，㉛ 那把钟不动）。
 *
 * - `fork`＝取回判成 `kept`、而云上那一套**不是这台自己放上去的**那一回，把云上那一套存下来：
 *   设置页那一行话要有东西撑着，那颗「换成云端那一份」要有东西可换。
 *   （以前这一支三样都没有：留手 absent、那一行话没有、书架回执那句也没有——`kept` 天生不进
 *   `applied + unknownShape` 那两枚计数 ⇒ 两台**永久分叉且零出口**，文档 §58.7 量到的就是它。）
 * - `known`＝这台认定「云上那一格装的是哪一套」那枚锚（内容签名＋它那把时刻）。
 *
 * 为什么非要有第二枚才能喊：`kept` 有两种模样，而钟分不出它们——
 * 「云上那套就是我自己上一次推的，我这台又改了两下还没推上去」（正常）与
 * 「两台各挑一套、谁也没盖动谁」（真分叉）。前者喊"另一台挑的"是假话，且每次取回都喊一遍。
 * 两枚都**绝不上云**：它们不在 `PREFS_SYNCED_KEYS` 里，而推那一趟只遍历白名单。
 */
export interface PrefsKnown {
  /** `prefsSig` 那一串（内容本身，不含时刻） */
  sig: string;
  /** 内容之外还要认时刻：同一套内容在不同时刻各推一次，对面那把才是"另一次挑的" */
  updatedAt: number;
}

export interface PrefsFork {
  data: PrefsData;
  /** 云上那一套在它自己那台上的时刻（㉛：界面上要说的是"那套是谁那一刻挑的"） */
  updatedAt: number;
  /** 这台看见它那一下 */
  seenAt: number;
}

const CLOCK_KEY = "novel-reader-prefs-at";
const SUPERSEDED_KEY = "novel-reader-prefs-superseded";
const KNOWN_KEY = "novel-reader-prefs-known";
const FORK_KEY = "novel-reader-prefs-fork";

/**
 * **整键**绝不上云的那几枚，写成一整份给判据钉（`cloud-prefs.test.ts` 拿它跟 `PREFS_SYNCED_KEYS` 求不相交）。
 * 白名单不是黑名单：这一份只是"要说清楚的那些"，真正拦住不外泄的是 `PREFS_SYNCED_KEYS` 那一头——
 * 云上多塞的一格落不进本机，靠的是 `applyPrefsSnapshot` 只遍历白名单。
 * 敏感那五枚写的是**键名前缀**（完整键带用户名，如 `cloud-config:小王`）。
 * blob 里那几格在 `PREFS_NEVER_SYNCED_FIELDS`，不列在这里（它们是字段，不是键）。
 */
export const PREFS_NEVER_SYNCED: readonly string[] = [
  "novel-reader-offline-mode",
  "novel-reader-debug",
  "api-providers",
  "api-active-provider",
  "cloud-config",
  "cloud-auth",
  "cloud-pending",
];

/** 改过本机的口味 ⇒ 有人要排一次推（云那一层订阅这一只；测试里也拿它数"到底改了几次"） */
type ChangeCb = () => void;
const changeCbs = new Set<ChangeCb>();
/** 从云上／换回那一只手整份落进本机 ⇒ 活着的 store 要重新读一遍 */
const appliedCbs = new Set<ChangeCb>();

export function onPrefsChanged(cb: ChangeCb): () => void {
  changeCbs.add(cb);
  return () => changeCbs.delete(cb);
}

export function onPrefsApplied(cb: ChangeCb): () => void {
  appliedCbs.add(cb);
  return () => appliedCbs.delete(cb);
}

/** 整份落本机时不许把自己通知成"本机改过口味"，否则取回一次就多发一发（回环） */
let applying = false;

const fireApplied = () => { for (const cb of appliedCbs) { try { cb(); } catch { /* 一只 store 读不到不拖垮其余 */ } } };
const fireChanged = () => { if (!applying) for (const cb of changeCbs) { try { cb(); } catch { /* 同上 */ } } };

/** 那一格此刻在本机用的是哪把键（没登录时 `userKey` 原样回，也就是老那把） */
export function prefStorageKey(base: string): string {
  return userKey(base);
}

/**
 * **给定用户名**那一套口味的全部键名（白名单十二格＋时刻＋被换掉那份的留手＋并发那两枚记录）。
 * 给删用户那一趟用（`db/repositories.ts` 的 `deleteUserData` 第 5 步）：期末③甲之后这些键是按人一把，
 * 名单漏一格的后果与进度键漏掉一样——下一个用同名登录的人直接继承上一个的口味。
 * 老那把（不带用户名）不在名单里：那是**这台设备自己的**，删谁都不该动。
 */
export function prefsUserKeys(username: string): string[] {
  return [...PREFS_SYNCED_KEYS, CLOCK_KEY, SUPERSEDED_KEY, KNOWN_KEY, FORK_KEY].map((base) => userKeyFor(base, username));
}

/**
 * 读本机那一格。**懒迁**：按用户那把没有、而老那把（不带用户名）有 ⇒ 抄一份过去再回。
 * 迁在第一次读上，不迁在启动流程里：那样才不用管"store 与 `setCurrentUser` 谁先跑"这一类顺序问题。
 */
export function readPref(base: string): string | null {
  const scoped = prefStorageKey(base);
  const hit = safeGet(scoped);
  if (hit !== null) return hit;
  if (scoped === base) return null;
  const legacy = safeGet(base);
  if (legacy !== null) safeSet(scoped, legacy);
  return legacy;
}

/** 写本机那一格（带时刻一起抬，并喊一嗓子让云那一层排队） */
export function writePref(base: string, value: string): void {
  safeSet(prefStorageKey(base), value);
  bumpPrefsClock();
  fireChanged();
}

export function readPrefsClock(): number {
  const raw = Number(safeGet(prefStorageKey(CLOCK_KEY)) ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function bumpPrefsClock(): void {
  safeSet(prefStorageKey(CLOCK_KEY), String(Date.now()));
}

/** 从云上落回来时**照它自己的时刻**，不刷成"现在"：刷了下一发推回去会盖掉对面那台 */
function setPrefsClock(ms: number): void {
  safeSet(prefStorageKey(CLOCK_KEY), String(ms));
}

/** 朗读那只 blob：出去之前把设备级那几格剔掉（整包换的粒度是"一只键"，这里做唯一的过滤） */
function stripLocalOnly(raw: string): string | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  for (const field of PREFS_NEVER_SYNCED_FIELDS) delete obj[field];
  return JSON.stringify(obj);
}

/** 这一份本机的口味（缺的键不进快照；blob 读不到／形状不认识＝那一格当没有，不许猜一个空对象） */
export function readPrefsSnapshot(): PrefsSnapshot {
  const data: PrefsData = {};
  for (const key of PREFS_SYNCED_KEYS) {
    const raw = readPref(key);
    if (raw === null) continue;
    if (key === PREFS_TTS_KEY) {
      const stripped = stripLocalOnly(raw);
      if (stripped !== null) data[key] = stripped;
    } else {
      data[key] = raw;
    }
  }
  let updatedAt = readPrefsClock();
  if (updatedAt <= 0 && Object.keys(data).length > 0) {
    // 本机有口味却没有时刻（升级前那批老键是别处写的，迁过来只抄值不抄钟）⇒ 拿现在这一刻当"这一份存在的时间"。
    // 不补这一手会推出一枚 1970 年的戳，对面一比就把自己那份当最新的、把这份换掉
    updatedAt = Date.now();
    setPrefsClock(updatedAt);
  }
  return { data, updatedAt };
}

/**
 * 整份落本机。**只认白名单**：云上多塞一枚（哪怕是 `novel-reader-offline-mode`）也一个字不落。
 * 朗读那只 blob 是**合并**而不是替换：`modelDownloaded` 永远留本机那一格。
 */
export function applyPrefsSnapshot(data: PrefsData, updatedAt: number): number {
  let applied = 0;
  applying = true;
  try {
    for (const key of PREFS_SYNCED_KEYS) {
      const value = data[key];
      if (typeof value !== "string") continue;
      if (key === PREFS_TTS_KEY) {
        const merged = mergeTtsBlob(value);
        if (merged === null) continue;
        safeSet(prefStorageKey(key), merged);
      } else {
        safeSet(prefStorageKey(key), value);
      }
      applied += 1;
    }
    setPrefsClock(updatedAt);
  } finally {
    applying = false;
  }
  fireApplied();
  return applied;
}

/** 对面那份 blob 落进来：本机有的字段被盖，设备级那几格照旧 */
function mergeTtsBlob(remoteRaw: string): string | null {
  let remote: Record<string, unknown>;
  try {
    const parsed = JSON.parse(remoteRaw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    remote = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const localRaw = readPref(PREFS_TTS_KEY);
  let local: Record<string, unknown> = {};
  if (localRaw) {
    try {
      const parsed = JSON.parse(localRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) local = parsed as Record<string, unknown>;
    } catch { /* 本机那只坏了就当没有，对面那份照样落 */ }
  }
  const merged: Record<string, unknown> = { ...local, ...remote };
  for (const field of PREFS_NEVER_SYNCED_FIELDS) {
    if (local[field] === undefined) delete merged[field];
    else merged[field] = local[field];
  }
  return JSON.stringify(merged);
}

export function readPrefsSuperseded(): SupersededPrefs | null {
  const raw = safeGet(prefStorageKey(SUPERSEDED_KEY));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const p = parsed as Record<string, unknown>;
    if (!p.data || typeof p.data !== "object" || Array.isArray(p.data)) return null;
    const updatedAt = Number(p.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
    const from = p.from === "back" ? "back" : "cloud";
    const replacedAt = Number(p.replacedAt);
    return { data: p.data as PrefsData, updatedAt, replacedAt: Number.isFinite(replacedAt) ? replacedAt : updatedAt, from };
  } catch {
    return null;
  }
}

export function writePrefsSuperseded(next: SupersededPrefs | null): void {
  if (next === null) safeSet(prefStorageKey(SUPERSEDED_KEY), "");
  else safeSet(prefStorageKey(SUPERSEDED_KEY), JSON.stringify(next));
}

/**
 * 只留白名单里那几枚（云上那一格多塞的、或本机记录里存的，一律按同一张表过一遍）。
 * `applyPrefsSnapshot` 落本机时本来就走同一道过滤，这里是给**存根**那一格用的：
 * 白名单是唯一那道闸，新路（并发那一格的存根）也一样——存进去的那几枚以后会原样落回本机。
 */
export function prefsWhitelist(data: PrefsData): PrefsData {
  const out: PrefsData = {};
  for (const key of PREFS_SYNCED_KEYS) {
    const value = data[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** 那枚锚读不出／形状不认识＝当没有（宁可多喊一声"云上那套不是这台放的"，也不许把真分叉圆成"自己的旧版本"） */
export function readPrefsKnown(): PrefsKnown | null {
  const raw = safeGet(prefStorageKey(KNOWN_KEY));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const p = parsed as Record<string, unknown>;
    if (typeof p.sig !== "string" || !p.sig) return null;
    const updatedAt = Number(p.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
    return { sig: p.sig, updatedAt };
  } catch {
    return null;
  }
}

export function writePrefsKnown(next: PrefsKnown | null): void {
  if (next === null) safeSet(prefStorageKey(KNOWN_KEY), "");
  else safeSet(prefStorageKey(KNOWN_KEY), JSON.stringify(next));
}

export function readPrefsFork(): PrefsFork | null {
  const raw = safeGet(prefStorageKey(FORK_KEY));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const p = parsed as Record<string, unknown>;
    if (!p.data || typeof p.data !== "object" || Array.isArray(p.data)) return null;
    const updatedAt = Number(p.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
    const seenAt = Number(p.seenAt);
    return { data: prefsWhitelist(p.data as PrefsData), updatedAt, seenAt: Number.isFinite(seenAt) ? seenAt : updatedAt };
  } catch {
    return null;
  }
}

export function writePrefsFork(next: PrefsFork | null): void {
  if (next === null) safeSet(prefStorageKey(FORK_KEY), "");
  else safeSet(prefStorageKey(FORK_KEY), JSON.stringify({ ...next, data: prefsWhitelist(next.data) }));
}

/** 换回那一份：整份落本机，并把刚才在用那份换成 `from: "back"` 留在原处（按错了还能再换回去） */
export function restorePrefsSnapshot(back: SupersededPrefs): PrefsSnapshot {
  const live = readPrefsSnapshot();
  const now = Date.now();
  // 换回算**这台在这一刻做的一个决定**：时刻刷成"现在"再推，带着旧时刻推回去下一轮又被对面换掉
  applyPrefsSnapshot(back.data, now);
  // 刚才那一份压根是空的（这台从没挑过口味）⇒ 没有值得留手的东西，别造一格"空的能换回"
  if (Object.keys(live.data).length === 0) writePrefsSuperseded(null);
  else writePrefsSuperseded({ data: live.data, updatedAt: live.updatedAt, replacedAt: now, from: "back" });
  return readPrefsSnapshot();
}

/**
 * 那一套口味的签名：比"上一次推出去的是不是同一套"。
 * 拼的是**带长度的内容本身**而不是总长度——同长度不同内容（`{a:"1"}` 与 `{b:"2"}`）会被总长度
 * 判成同一份，那一发就永远推不上去了。
 * **不含时刻**：设备级那一格（`modelDownloaded`）动了会抬本机那把钟，可内容一个字没变 ⇒
 * 不必为它多发一发（`tts-store.ts` 的 `saveSettings` 指着的就是这一条）。
 * 按 `PREFS_SYNCED_KEYS` 的固定顺序拼，与 JSON 里的插入顺序无关。
 */
export function prefsSig(snap: PrefsSnapshot): string {
  let out = "";
  for (const key of PREFS_SYNCED_KEYS) {
    const value = snap.data[key] ?? "";
    out += `${key.length}:${key}${value.length}:${value}`;
  }
  return out;
}
