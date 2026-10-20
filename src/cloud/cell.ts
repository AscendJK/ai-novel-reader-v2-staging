/**
 * 二期＝笔记／摘要上云／下云（口径 ①／②／㉛／㉜／㉝③，文档 §34 与 §43.5）。
 *
 * 形状是制作人 2026-10-09 深夜拍的那一句：**一格装"这本书的这一类"整叠**，`key` 仍＝`content_hash`。
 * 一期那种"一条进度一行"的形状在这里不成立——一本书几百条笔记，逐条一行会把那格主键的设计意图（每人一格）
 * 用成每人每章一格。于是这一层全部的复杂度都集中在**整叠怎么合**这四格上：
 *
 * 1. **`key` 只用 `content_hash`**（㉜），条目里**只带章节索引＋那一章的章名**（`chapterIndex`／`chapterTitle`），
 *    不带 `chapterId`／`novelId`——那两个是本机导入那一刻现造的编号，换设备或重导一次就变，带上去会把另一台的笔记并到这本书上。
 *    落回本机时按**两把锚**认章（口径丁，见 `anchorChapter`）：索引那章的章名逐字符对得上才认，对不上就按章名找唯一命中，都不成才悬空。
 *    （口径丁之后本机的 `novelId` 本身就是那枚哈希、`chapterId` 是 `哈希-chN`，所以正常情况下两台同 id；
 *    留这两把锚治的是**分章规则随发版变化导致的整叠平移**。）
 * 2. **墓碑跟着整叠走**（㉝③「六类删＝本人软删并传播」）。本机软删的那一条照样进 `items`，带着 `deleted`；
 *    另一台取回时逐条比戳，云上那条赢 ⇒ 本机跟着软删。**少了这一格，删掉的笔记会在下一次整叠推回时复活**
 *    ——这正是拍形状时点名要防的那格，也是 §43.5 那句"一期欠的软删传播"在这里结清。
 *    推之前先量**有没有条目**（含墓碑），而不是量**有没有可见的条目**：只剩墓碑的那一叠**必须**推得出去。
 * 3. **行上那把设备戳＝叠里最新的一条**，不是"现在"（②／㉛）。拿 `Date.now()` 会把刚从云上取回的旧编辑
 *    刷成本机最新，下一发推回去就盖掉另一台的新编辑——一期的判据钉过同一格，这里是同一根规矩换了形状。
 *    整行的两把戳（设备／云端到达）差过 24 小时 ⇒ 这一行**所有**条目改用云端到达时刻那把：条目自己那把钟
 *    是同一台设备写的，不可信不会只坏一条。
 * 4. **云上那条不许被静默丢掉，也不许静默挂错章**。索引在这台指的是别一章而章名又找不出唯一命中时，
 *    宁可落成"这本书的笔记／摘要，但没有章"（`chapterId: ""`）并数进 `unmapped`，也不能挂在索引那一章上——
 *    挂在错章上界面看着一切正常，比挂不上难查得多。摘要那一条在面板「全书分析」底下有一张卡兜着（笔记那一条在「全部笔记」里看得见）。
 *    丢＝云上那一本在这台永远看不见，而"云端算第三份副本，谁活着都能重建另外两份"（制作人 2026-10-09 下午）要防的就是这个。
 *
 * 两道闸（⑩／㉞）在这一层**每个出口各自设一道**，不共用一只是故意的：静态那条判据
 * （`cloud-enable-gate.test.ts`）扫的是"每一处云端请求出口的上半段得有闸"，共用一只等于让新出口绕过判据。
 */

import { getUserDB } from "@/db/database";
import {
  CLOUD_ERROR_TEXT,
  CLOUD_NOTES_KIND,
  CLOUD_SUMMARIES_KIND,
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
import { markCellSynced } from "./marks";
import { effectiveProgressTime } from "./progress";
import { clearUnsent, noteUnsent } from "./unsent";

/**
 * 这一层管的两类（地图／图谱是三期那一层，形状不同：那一叠只有一个对象，不是数组）。
 * 只在这两枚字面量上成立：给 `CLOUD_NOTES_KIND` 戴回 `: CloudDataKind` 那顶帽子，这里就悄悄变成六类都收
 * （`CLOUD_CELL_LABEL` 那个 Record 是这道闸的实体，typecheck 抓过一次）。
 */
export type CloudCellKind = typeof CLOUD_NOTES_KIND | typeof CLOUD_SUMMARIES_KIND;

/** 界面上要说人话：判据与回执都读这一张表，别在组件里另抄一份文案 */
export const CLOUD_CELL_LABEL: Record<CloudCellKind, string> = { notes: "笔记", summaries: "摘要" };

export const CLOUD_CELL_DEBOUNCE_MS = 8000;

/** 云上那一格 `json` 的形状。`v` 是给以后改形状留的钩子：读的时候不认识的值一律当"这格不是我们写的" */
interface CellJson {
  v: 1;
  items: CellItem[];
}

/**
 * 一条笔记／一条摘要在云上的样子。
 * 刻意**没有** `chapterId`／`novelId`（见文件头第 1 条），也没有 `arrived_at`（②：那一列压根不送）。
 */
interface CellItem {
  id: string;
  /**
   * 章节在本机的位置。`null`＝**这一条不挂在任何一章上**（全书笔记／全书摘要／时间线／人物关系）。
   * 落回本机时那三种"没有章"的行各归各的哨兵（见 `bookSentinel`），不是一律抹成 `__book__`——
   * 抹错了那条在界面上就找不到家（笔记按 `chapterId === "__book__"` 筛「全书」，摘要按 `type` 筛那三枚）。
   */
  chapterIndex: number | null;
  chapterTitle: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  /** ㉝③ 墓碑：缺＝还活着；有数＝这台/那台把它删了，删除时刻 */
  deleted?: number;
  // notes 专属
  source?: "user" | "ai";
  sourceLabel?: string;
  // summaries 专属
  type?: string;
  tokensUsed?: number;
  usedFallback?: boolean;
  truncated?: boolean;
}

export type CellSkipWhy = "off" | "signed_out" | "no_hash" | "empty";

export type CellPushOutcome =
  | { status: "skipped"; why: CellSkipWhy }
  | { status: "pushed"; key: string; count: number }
  | { status: "unchanged"; key: string; count: number }
  | { status: "failed"; reason: CloudErrorKind };

export interface CellPullSummary {
  status: "skipped" | "done" | "failed";
  why?: CellSkipWhy;
  /** `"local"`＝**这一台**读不出自己的库，与云端没关系（坑 136：并进 `server` 会说出一句假话） */
  reason?: CloudErrorKind | "local";
  /** 这一格里本机被云上那半改过的总条数（＝ added＋updated＋deleted，回执与判据都读它） */
  applied: number;
  /** 本机没有、从云上落进来的 */
  added: number;
  /** 两边都有同一条，云上那条赢，正文被换掉 */
  updated: number;
  /** 云上那条带墓碑，本机跟着软删（㉝③ 真的在传播） */
  deleted: number;
  /** 本机这条更新，云端盖不动 */
  kept: number;
  /** 这一格里赢家是云端到达时刻（那台设备的钟不可信） */
  absurd: number;
  /** 云上说有这一格，可本机压根没有这本书（换了设备／还没导入） */
  orphan: number;
  /** 云上说"这本书的某一章"，可那台的索引在这台对不上、章名也对不上 ⇒ 落成"没有章"的一条，由界面上的卡兜住 */
  unmapped: number;
  /** 索引在这台指的是**别一章**（两台代码版本不同、整叠平移），按章名找回到它自己的那一章 */
  relocated: number;
}

export interface CellDeps {
  cloudFetch?: CloudFetch;
  /** 测试里要的是可控的时刻；产品代码不传，走 `Date.now()` */
  now?: number;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/** 两道闸（⑩／㉞）：开关关着／没会话，一发都不许出去 */
async function openGate(deps: CellDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/** 本机的章节 id → 索引（一次读全书，别逐条查库） */
async function indexOfChapter(novelId: string): Promise<Map<string, number>> {
  const rows = await getUserDB().chapters.where("novelId").equals(novelId).toArray();
  return new Map(rows.map((r) => [r.id, r.index]));
}

/** 本机那几个"没有章"的哨兵 id（笔记一个、摘要三个；界面上就按这几个字面量筛） */
const NOTE_BOOK_ID = "__book__";
const SUMMARY_SENTINEL: Record<string, string> = { global: "__global__", timeline: "__timeline__", characters: "__characters__" };
const NO_CHAPTER_IDS = new Set([NOTE_BOOK_ID, ...Object.values(SUMMARY_SENTINEL)]);

/** 云上那条"没有章"的行落回本机时该挂在哪一格（按类与 `type` 认，别一律塞进 `__book__`） */
function bookSentinel(kind: CloudCellKind, item: CellItem): string {
  if (kind === CLOUD_NOTES_KIND) return NOTE_BOOK_ID;
  return SUMMARY_SENTINEL[String(item.type ?? "")] ?? "";
}

/** 一台这本书的章锚点：按索引一份、按章名一份。**章名逐字符比**——一放宽成"像"就会认错章，那比挂不上更坏 */
async function chapterAnchors(novelId: string) {
  const rows = (await getUserDB().chapters.where("novelId").equals(novelId).toArray())
    .filter((r) => !r.deleted)
    .sort((a, b) => a.index - b.index);
  const byIndex = new Map<number, { id: string; title: string }>();
  const idsByTitle = new Map<string, string[]>();
  for (const r of rows) {
    byIndex.set(r.index, { id: r.id, title: r.title });
    idsByTitle.set(r.title, [...(idsByTitle.get(r.title) ?? []), r.id]);
  }
  return { byIndex, idsByTitle };
}

type AnchorHow = "sentinel" | "exact" | "relocated" | "unmapped";

/**
 * 云上那条"这本书的某一章"在本机叫什么 id（口径丁，制作人 2026-10-10「就按丁的方案推进」）。
 *
 * 两把锚一起用，是因为**分章规则会随发版变**：新版把「引子」单算一章，两台之间整叠就平移一位。
 * 只看索引（旧形状）在这种机器对上会**静默挂到别一章**——索引还在范围内，一声都不报，比"对不上"更坏。
 * 所以：索引那章的标题与云上记的那个**逐字符相同**才认；不然就按标题找，
 * **只有全库唯一命中**才挪过去（两卷里都有「第一章」时宁可进卡，也不能猜）；都不成才落成"没有章的一条"。
 */
function anchorChapter(kind: CloudCellKind, anchors: Awaited<ReturnType<typeof chapterAnchors>>, item: CellItem): { chapterId: string; how: AnchorHow } {
  if (item.chapterIndex === null) return { chapterId: bookSentinel(kind, item), how: "sentinel" };
  const at = anchors.byIndex.get(item.chapterIndex);
  // 云上那条没带章名 ⇒ 索引是唯一可用的锚，照旧按索引挂（不许因为核不到名字就把好好的一条判成悬空）
  if (at && (!item.chapterTitle || at.title === item.chapterTitle)) return { chapterId: at.id, how: "exact" };
  const hits = anchors.idsByTitle.get(item.chapterTitle) ?? [];
  if (hits.length === 1) return { chapterId: hits[0], how: "relocated" };
  return { chapterId: "", how: "unmapped" };
}

function toItem(rec: Record<string, unknown>, idx: Map<string, number>): CellItem {
  const chapterId = String(rec.chapterId ?? "");
  const out: CellItem = {
    id: String(rec.id),
    // 哨兵那几枚压根不在章节表里，`idx.get` 必然落空 ⇒ 判成 null；**本机认不出章的那些 id**（重导过、章节 id 换了）
    // 也落成 null——到对面会变成"全书的一条"，正文一条不丢，这是接受的降级（要精确就得送本机 UUID，㉜ 不许）
    chapterIndex: NO_CHAPTER_IDS.has(chapterId) ? null : idx.get(chapterId) ?? null,
    chapterTitle: String(rec.chapterTitle ?? ""),
    content: String(rec.content ?? ""),
    createdAt: Number(rec.createdAt) || 0,
    updatedAt: Number(rec.updatedAt) || 0,
  };
  // 墓碑照原样带上（㉝③）。缺那一格就不写字段，别写个 0 出去——0 会被对面读成"1970 年删的"
  if (typeof rec.deleted === "number") out.deleted = rec.deleted;
  if (rec.source === "user" || rec.source === "ai") {
    out.source = rec.source;
    out.sourceLabel = String(rec.sourceLabel ?? "");
  }
  if (typeof rec.type === "string") {
    out.type = rec.type;
    out.tokensUsed = Number(rec.tokensUsed) || 0;
    if (typeof rec.usedFallback === "boolean") out.usedFallback = rec.usedFallback;
    if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
  }
  return out;
}

/**
 * 写前合并：本机这一叠与云上当前那一格按条目 id 做 LWW。
 * 两设备各自读改写不同条目时，整叠后写不会再吞掉对面刚加的条目；
 * 同一条冲突仍按 updatedAt 定胜负（同戳保留云上那条，与 pull 的 `remoteMs <= local` 同向）。
 */
function mergeCellItems(local: CellItem[], remote: CellItem[]): CellItem[] {
  const merged = new Map<string, CellItem>();
  for (const r of remote) merged.set(r.id, r);
  for (const l of local) {
    const r = merged.get(l.id);
    if (!r || (l.updatedAt || 0) > (r.updatedAt || 0)) merged.set(l.id, l);
  }
  return [...merged.values()].sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
}

/** 整叠的指纹：内容没变就不发第二发。排序后再拼，别让"数组顺序变了"冒充"内容变了" */
function stackSig(items: CellItem[]): string {
  return items
    .map((i) => `${i.id}@${i.updatedAt}${i.deleted === undefined ? "" : `#${i.deleted}`}`)
    .sort()
    .join(",");
}

/** 这台记得"上一次推出去的是哪一叠"：进程内够用（重启后重发同一格只是多发一发，不亏数据） */
const lastSent = new Map<string, string>();

/** 读本机那一叠（**含墓碑**——只读可见的那几格会把"删掉了"这件事永远发不出去） */
async function readStack(novelId: string, kind: CloudCellKind): Promise<Record<string, unknown>[]> {
  const db = getUserDB();
  const table = kind === CLOUD_NOTES_KIND ? db.notes : db.summaries;
  return (await table.where("novelId").equals(novelId).toArray()) as unknown as Record<string, unknown>[];
}

/**
 * 把一本书的一类整叠推上云。
 * 行上那把设备戳取**叠里最新的一条**，不取"现在"（文件头第 3 条）。
 */
export async function pushNovelCell(novelId: string, kind: CloudCellKind, deps: CellDeps = {}): Promise<CellPushOutcome> {
  const gate = await openGate(deps);
  if (!gate.ok) return { status: "skipped", why: gate.why };
  const record = await getUserDB().novels.get(novelId);
  const key = record?.contentHash;
  if (!key) return { status: "skipped", why: "no_hash" };

  let rows: Record<string, unknown>[];
  try {
    rows = await readStack(novelId, kind);
  } catch (e) {
    // 这一叠没送出去（读本机那一步就断了）⇒ 同"写被拒"一样要挂账（E4）
    noteUnsent(kind, key);
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
  // 空叠不占云上那一格：这一本在这一类上压根没写过东西（有墓碑就不算空，见文件头第 2 条）
  if (rows.length === 0) return { status: "skipped", why: "empty" };

  const idx = await indexOfChapter(novelId);
  const localItems = rows.map((r) => toItem(r, idx));
  /**
   * 写前读一次云上当前那一格再合并。旧实现直接整叠后写：B 没拉过就推时，
   * A 刚写进云的那条会被整格覆盖掉（C7 的保护性判据原先把这件事当"口径的价格"钉着）。
   * 读失败就**不写**——盲写会覆盖对面，宁可挂账等下一趟；这一格本身有 8 秒防抖，不会白刷。
   */
  let items = localItems;
  try {
    const cloudRows = await listCloudData(gate.cfg, gate.session, kind, {
      cloudFetch: deps.cloudFetch,
      includeDeleted: true,
    });
    const current = cloudRows.find((r) => r.key === key);
    if (current) {
      const parsed = itemsOf(current);
      if (!parsed) {
        // 形状不认识：不知道云上那叠是什么，整叠写回去就是赌博
        noteUnsent(kind, key);
        return { status: "failed", reason: "server" };
      }
      items = mergeCellItems(localItems, parsed.items);
    }
  } catch (e) {
    noteUnsent(kind, key);
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
  const deviceMs = items.reduce((m, i) => Math.max(m, i.updatedAt), 0) || deps.now || Date.now();
  const sig = stackSig(items);
  // `unchanged` 也算"云上已经是这一叠"（`lastSent` 只在成功那一发或取回之后才写）⇒ 账要销掉
  if (lastSent.get(`${kind}|${key}`) === sig) {
    clearUnsent(kind, key);
    return { status: "unchanged", key, count: items.length };
  }

  const json: CellJson = { v: 1, items };
  try {
    await upsertCloudData(gate.cfg, gate.session, { kind, key, json, updated_at: isoOf(deviceMs) }, { cloudFetch: deps.cloudFetch });
    lastSent.set(`${kind}|${key}`, sig);
    clearUnsent(kind, key);
    // 水位往前推一格：这一刻起，云端那一格里已经有了这一叠（含墓碑），GC 才可以物理抹掉更老的墓碑
    markCellSynced(kind, novelId, deviceMs);
    return { status: "pushed", key, count: items.length };
  } catch (e) {
    // E4：这一叠没上去要挂账（掉线期间改的笔记／摘要，不然永远上不去、界面上一个字都不说）
    noteUnsent(kind, key);
    return { status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }
}

/** 挂点用的防抖：同一本同一类连着改只出去一发。账按 `kind|novelId` 记，所以笔记与摘要互不顶掉 */
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleCellPush(novelId: string, kind: CloudCellKind, delayMs: number = CLOUD_CELL_DEBOUNCE_MS, deps: CellDeps = {}): void {
  const slot = `${kind}|${novelId}`;
  const existing = timers.get(slot);
  if (existing) clearTimeout(existing);
  timers.set(slot, setTimeout(() => {
    timers.delete(slot);
    void pushNovelCell(novelId, kind, deps);
  }, delayMs));
}

/** 立刻把那一本那一类的防抖发出去（离开笔记页／退出阅读那一刻用得上，不等满 8 秒） */
export function flushCellPush(novelId: string, kind: CloudCellKind): void {
  const slot = `${kind}|${novelId}`;
  const existing = timers.get(slot);
  if (!existing) return;
  clearTimeout(existing);
  timers.delete(slot);
  void pushNovelCell(novelId, kind);
}

export function clearCellSchedule(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  lastSent.clear();
}

/**
 * 云上那一条落回本机前先过一遍形状（第二轮代码审查 R2-3）。
 *
 * 为什么不能像原先那样只判「`id` 是字符串」就收下（那是个类型断言，不做任何转换）：
 * 「只有 id、没有 `updatedAt`」的那一条会让合并循环里的 `remoteMs <= local.updatedAt`
 * 落成 `undefined <= n` = false ⇒ 走进**覆盖支**，把本机那条的正文与时刻一起写成 `undefined`。
 * 这一层承诺过「云端算第三份副本，谁活着都能重建另外两份」，那就不能让一份脏副本反噬本机。
 * 逐格强制成这一层认的类型；缺的那几格落成空值/0（**不是丢条目**——文件头第 4 条：云上那条
 * 不许被静默丢掉，落成一条"内容空、时刻最旧"的坏条目也比丢掉安全：它盖不动本机任何一行）。
 */
function itemOf(raw: unknown): CellItem | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id) return null;
  const idx = rec.chapterIndex;
  const out: CellItem = {
    id: rec.id,
    chapterIndex: typeof idx === "number" && Number.isInteger(idx) && idx >= 0 ? idx : null,
    chapterTitle: String(rec.chapterTitle ?? ""),
    content: String(rec.content ?? ""),
    createdAt: Number(rec.createdAt) || 0,
    updatedAt: Number(rec.updatedAt) || 0,
  };
  if (typeof rec.deleted === "number") out.deleted = rec.deleted;
  if (rec.source === "user" || rec.source === "ai") {
    out.source = rec.source;
    out.sourceLabel = String(rec.sourceLabel ?? "");
  }
  if (typeof rec.type === "string") {
    out.type = rec.type;
    out.tokensUsed = Number(rec.tokensUsed) || 0;
    if (typeof rec.usedFallback === "boolean") out.usedFallback = rec.usedFallback;
    if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
  }
  return out;
}

/**
 * 云上那一格 `json` 读出来的条目；形状不认识就当没有（不许猜一个空数组把本机那叠判成"云上删光了"）。
 *
 * `v` 那一道照 `stack.ts` 的 `stackOf` 办（同一族两只手必须同口径，原先这里只写在文件头上、
 * 代码里压根没判）：不是 `1` 就当"这格不是我们写的"。这一层写的每一格都带 `v: 1`（`pushNovelCell`）。
 */
function itemsOf(row: CloudDataRow): { items: CellItem[] } | null {
  const raw = row.json as { v?: unknown; items?: unknown } | null;
  if (!raw || typeof raw !== "object" || raw.v !== 1 || !Array.isArray(raw.items)) return null;
  const items = raw.items.map(itemOf).filter((i): i is CellItem => i !== null);
  return { items };
}

/**
 * 把云上那一类的所有行取回本机并逐条合。
 * **这一只手不许抛**：它是搭在书架／笔记页那一次成功读取之后的顺带动作，抛出函数外会把已经拿到手的那一半
 * 一起毁掉（坑 136 就是这么撞出来的），而且本机读不出列表不能甩锅给云端，单独标成 `local`。
 */
export async function pullCloudCells(kind: CloudCellKind, deps: CellDeps = {}, creds?: { cfg: CloudConfig; session: CloudSession }): Promise<CellPullSummary> {
  const summary: CellPullSummary = { status: "done", applied: 0, added: 0, updated: 0, deleted: 0, kept: 0, absurd: 0, orphan: 0, unmapped: 0, relocated: 0 };
  let cfg: CloudConfig;
  let session: CloudSession;
  if (creds) {
    cfg = creds.cfg;
    session = creds.session;
  } else {
    const gate = await openGate(deps);
    if (!gate.ok) return { ...summary, status: "skipped", why: gate.why };
    cfg = gate.cfg;
    session = gate.session;
  }

  let rows: CloudDataRow[];
  try {
    // `includeDeleted`：云上整格被本人软删（㉝③）也是**一句要传播的话**，过滤掉就等于把那叠又发回来一次
    rows = await listCloudData(cfg, session, kind, { cloudFetch: deps.cloudFetch, includeDeleted: true });
  } catch (e) {
    return { ...summary, status: "failed", reason: e instanceof CloudError ? e.kind : "server" };
  }

  try {
    const db = getUserDB();
    const nowMs = deps.now ?? Date.now();
    const metas = await db.novels.toArray();
    const byHash = new Map<string, string>();
    for (const m of metas) if (m.contentHash) byHash.set(m.contentHash, m.id);
    const table = kind === CLOUD_NOTES_KIND ? db.notes : db.summaries;

    for (const row of rows) {
      const novelId = byHash.get(row.key);
      const parsed = novelId ? itemsOf(row) : null;
      if (!novelId || !parsed) {
        // 云上这格在本机找不到那本书，或 json 形状不认识：一个字都不许动
        summary.orphan += 1;
        continue;
      }
      // ㉛：这一行的设备钟不可信 ⇒ 里面**每一条**都改用云端到达时刻那把
      const eff = effectiveProgressTime(row, nowMs);
      const cellDeleted = row.deleted === true;
      // 章锚点按本读一次（逐条查库会把几百条笔记变成几百发；`relocated` 那把还要按标题扫全叠，更要一次读齐）
      const anchors = await chapterAnchors(novelId);

      for (const item of parsed.items) {
        const local = (await table.get(item.id)) as Record<string, unknown> | undefined;
        const remoteMs = eff.clock === "arrived" ? (eff.ms || nowMs) : item.updatedAt;
        if (eff.clock === "arrived") summary.absurd += 1;
        if (remoteMs <= (Number(local?.updatedAt) || 0)) {
          summary.kept += 1;
          continue;
        }
        if (local && String(local.novelId ?? "") !== novelId) {
          // 同一条 id 落到了别本书上（两台的 id 撞了／库被并过）：宁可漏合也不并错书
          summary.kept += 1;
          continue;
        }
        // `null`＝云上那条本来就不挂章 ⇒ 落回它自己的哨兵格；有索引 ⇒ 先核章名，核不上再按章名找唯一命中（口径丁）
        const anchor = anchorChapter(kind, anchors, item);
        if (anchor.how === "unmapped") summary.unmapped += 1;
        if (anchor.how === "relocated") summary.relocated += 1;
        const chapterId = anchor.chapterId;
        const deleted = cellDeleted ? eff.ms || nowMs : item.deleted;
        const rec: Record<string, unknown> = {
          id: item.id,
          novelId,
          chapterId,
          chapterTitle: item.chapterTitle,
          content: item.content,
          createdAt: item.createdAt,
          // 不刷新成"现在"：刷新会把云上刚取回的旧编辑当成本机最新，下一发推回去会盖掉另一台的新编辑
          updatedAt: item.updatedAt,
        };
        if (deleted !== undefined) rec.deleted = deleted;
        if (item.source) {
          rec.source = item.source;
          rec.sourceLabel = item.sourceLabel ?? "";
        }
        if (item.type) {
          rec.type = item.type;
          rec.tokensUsed = item.tokensUsed ?? 0;
          if (item.usedFallback !== undefined) rec.usedFallback = item.usedFallback;
          if (item.truncated !== undefined) rec.truncated = item.truncated;
        }
        await table.put(rec as never);
        summary.applied += 1;
        if (deleted !== undefined) summary.deleted += 1;
        else if (local) summary.updated += 1;
        else summary.added += 1;
      }
      // 取回这一侧也要盖水位：云上那一格现在装的内容（含它自己那枚墓碑）本机已经拿到了，
      // 更老的墓碑从此可以被 GC 抹掉而**不会**让下一条笔记复活——复活的风险由云上那一行担着，不是由这台担
      const newest = parsed.items.reduce((m, i) => Math.max(m, i.updatedAt, i.deleted ?? 0), 0);
      if (newest > 0) markCellSynced(kind, novelId, newest);
    }
    return { ...summary, status: "done" };
  } catch {
    // 这一只手不许抛（见函数注释）：抛到调用方那句"清干净"的 catch 里，会把已经合到一半的条目说成云端失败
    return { ...summary, status: "failed", reason: "local" };
  }
}

/** 推那一发之后要说的那句实话（界面读这一只，别自己拼一句） */
export function cellPushText(title: string, kind: CloudCellKind, o: CellPushOutcome): string {
  const what = CLOUD_CELL_LABEL[kind];
  switch (o.status) {
    case "pushed":
      return `《${title}》的${what}已同步到云端（${o.count} 条）`;
    case "unchanged":
      return `《${title}》的${what}云端已经是最新的`;
    case "skipped":
      if (o.why === "off") return `《${title}》的${what}没有同步：云端书库开关是关的`;
      if (o.why === "signed_out") return `《${title}》的${what}没有同步：云端还没登录`;
      if (o.why === "empty") return `《${title}》在这台设备上还没有${what}，云端没有变化`;
      return `《${title}》的${what}没有同步：这本书在这台设备上还缺少识别标记（在书架上点「选择原文件」补一次即可）`;
    case "failed":
      return `《${title}》的${what}同步失败：${CLOUD_ERROR_TEXT[o.reason] ?? "云端回了一个没认出来的错"}`;
  }
}

/** 取回之后要说的那句实话 */
export function cellPullText(kind: CloudCellKind, s: CellPullSummary): string {
  const what = CLOUD_CELL_LABEL[kind];
  if (s.status === "skipped") return s.why === "off" ? `云端书库开关没开，${what}没有变动` : `云端还没登录，${what}没有取回`;
  if (s.status === "failed") {
    if (s.reason === "local") {
      return s.applied > 0
        ? `云端的${what}只应用了一半（本机数据读取失败）：已更新 ${s.applied} 条`
        : `云端的${what}没有取回：本机数据读取失败，内容没有变动`;
    }
    return `云端的${what}没有取回：${s.reason ? new CloudError(s.reason, 0, "").message : "云端回了一个没认出来的错"}`;
  }
  const parts = [`云端的${what}：新增 ${s.added} 条`];
  if (s.updated) parts.push(`更新 ${s.updated} 条`);
  if (s.deleted) parts.push(`${s.deleted} 条按云端记录删除`);
  if (s.kept) parts.push(`${s.kept} 条保留这台的新版本`);
  if (s.relocated) parts.push(`${s.relocated} 条按章节标题对到了这台的对应章节`);
  // 两类悬空那条各有各的出口（笔记在「全部笔记」那一屏、摘要在「全书分析」底下那张卡），话说准到哪一面能读到
  if (s.unmapped) parts.push(`${s.unmapped} 条没有匹配到章节（${kind === CLOUD_NOTES_KIND ? "在「全部笔记」里能读到" : "在「全书分析」底下能读到"}）`);
  if (s.absurd) parts.push(`${s.absurd} 条按云端记录的时间排序（来源设备的时间偏差过大）`);
  return parts.join("，");
}
