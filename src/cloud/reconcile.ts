/**
 * ㊀-C 云端对账（书架退仓口径 ㊀，制作人 2026-10-12 深夜那一句：「系统不能自己比对吗？看到前端没了就直接删除不就好了」）。
 *
 * 这一层只做一件事：**把「这台书架上还有哪几本」这句话对那五类各说一遍**，说完就把不在册的那些格摘掉。
 * 它替代的是原来那两条互相分不开的旧规矩——「凭本机删除章挡住下云」与「云上那格不许动」，
 * 那两条叠出来的形状是：删掉一本书之后，`取回` 只回正文、那四样永远回不来，而云上那几格既不消失也不许人碰
 * （2026-10-12 下午三臂实测，文档 §62 顶上那段）。㊀-A 说**除了池子里那本原文，都以这台为准**，
 * 所以这句话该由书架来说，不该留成一台机器的历史。
 *
 * 射程只有一格宽，越界就是别人的数据：
 * - `cloud_data` 里**我自己名下**那五类（进度／笔记／摘要／地图／图谱），`key`＝那本书的字节指纹；
 * - **`preferences` 不在册**：那一格不属于任何一本书（㉜ 改写句，`key` 是固定字面 `global`），
 *   按书架对它账会把口味整套摘掉；
 * - **池子里那本原文不在这只手的射程里**（㉝／㊀-E）：`cloud_books` 那一行与桶里那只对象是全家共用的，
 *   删它会把别人书架上那本「以后还能取回」一起打掉，那一发只归管理页。静态判据按源码扫着钉住这件事
 *   （`__tests__/cloud-no-user-facing-delete.test.ts`），所以这里只描述、不去碰那两只名字。
 *
 * 三道护栏，方向全是**宁可这一趟不对账，也不许误摘**：
 * 1. **空书架不对账**：刚被浏览器清过库的那一趟报上去的是「什么都没有」，那不是「全都不要了」。
 * 2. **书架上有没记指纹的行 ⇒ 不对账**：报上去的那一份得是**全的**才算判据。旧版（`/legacy/` 那一扇门）导的行
 *    没有 `contentHash`，认亲那条腿也并不上它，于是这台明明有那本书、清单里却没有那枚指纹——照清单对账
 *    就会把这台正在读的那本从云上摘掉。出路是界面上那只「指认原文件」，补完指纹这一趟就能对。
 * 3. **只按云端回出来的行数记账**：真云上「删别人那格」回的是 `200 []`（10-09 傍晚量到），2xx 不等于删动了，
 *    所以没交回来的那些要单独数出来、单独说（坑 81／217）。
 *
 * 开关闸在这一层**自己设一道**，与 `cell.ts`／`stack.ts`／`prefs.ts` 同一形状（不共用一只是故意的，
 * 判据见 `cloud-enable-gate.test.ts`）。
 */

import { getUserDB } from "@/db/database";
import {
  CloudError,
  dropCloudCells,
  listCloudData,
  type CloudConfig,
  type CloudDataKind,
  type CloudDataRow,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
} from "./client";
import { getLiveSession, loadCloudConfig } from "./auth";

/**
 * 按书走的那五类。写成字面量再 `satisfies`，不给 `CLOUD_PROGRESS_KIND` 那枚宽类型戴回来——
 * 那一枚是 `CloudDataKind`（六枚全集），拿它拼清单会把 `preferences` 悄悄放射程里，
 * `CLOUD_SHELF_KIND_LABEL` 那道编译期的闸（`Record<CloudShelfKind, string>`）当场失效。同 `client.ts:533` 那次 typecheck 抓到的坑。
 */
export const CLOUD_SHELF_KINDS = ["progress", "notes", "summaries", "maps", "graphs"] as const satisfies readonly CloudDataKind[];
export type CloudShelfKind = (typeof CLOUD_SHELF_KINDS)[number];

/** 界面与回执都读这一张表，别在组件里另抄一份话 */
export const CLOUD_SHELF_KIND_LABEL: Record<CloudShelfKind, string> = {
  progress: "进度",
  notes: "笔记",
  summaries: "摘要",
  maps: "地图",
  graphs: "图谱",
};

export interface ReconcileDeps {
  cloudFetch?: CloudFetch;
  now?: number;
}

export interface CloudReconcileSummary {
  status: "done" | "skipped" | "failed";
  /** `skipped` 的四种落点：前两道是 ⑩／㉒ 那两道闸（后面那只手已经替这台说过话了，界面上不重复），后两道是这里的护栏 */
  why?: "off" | "signed_out" | "empty_shelf" | "unhashed_shelf";
  /** `failed`：哪一类那一发没成，为什么说准是哪一类 */
  failedKind?: CloudShelfKind;
  /** `local`＝这台机器读不出自己的书架（不能甩锅给云端，那一发常常是成功的） */
  reason?: CloudErrorKind | "local";
  /** 这台报上去的书架：带指纹的本来数与其中没记指纹的本数 */
  shelfBooks: number;
  unhashed: number;
  /** 发出去要摘的格数与云端**交回来的**格数（`asked > dropped`＝那一发 2xx 但没落地） */
  asked: number;
  dropped: number;
  byKind: Record<CloudShelfKind, number>;
}

const emptyByKind = (): Record<CloudShelfKind, number> => ({ progress: 0, notes: 0, summaries: 0, maps: 0, graphs: 0 });

/** 这一层每只出口自己的那道闸（口径 ⑩／㉒）：开关没开或本机没会话，一发请求都不许出去 */
async function openGate(deps: ReconcileDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/**
 * 这台书架的指纹清单。**读不出自己的库**与**库是空的**是两件不同的事：前者返回 `null`（这一趟不对账，
 * 并把红说成"这台机器读不出自己的书架"），后者返回空数组（走 `empty_shelf` 那道护栏）。
 */
async function readShelf(): Promise<{ shelf: Set<string>; unhashed: number; books: number } | null> {
  try {
    const rows = await getUserDB().novels.toArray();
    const shelf = new Set<string>();
    let unhashed = 0;
    for (const r of rows) {
      if (r.contentHash) shelf.add(r.contentHash);
      else unhashed += 1;
    }
    return { shelf, unhashed, books: rows.length };
  } catch (e) {
    console.warn("[retreat] 云端对账读不出本机书架:", e);
    return null;
  }
}

/**
 * 把「这台书架」对云端那五类各说一遍，不在册的那几格摘掉。
 *
 * 五类**各走各的**：一类那一发没读回来不挡另外四类（红要能单独说清是哪一类，见 `failedKind`），
 * 也不因为一类红就把已经摘掉的格数藏起来。
 * 一次全量：`list` 那一发本来就要列自己名下这一类的所有行，跟着把不在册的摘掉，
 * 所以这一趟**不读本机的删除章、也不记「送没送达」的账**——这就是 ㊀-C 换掉旧那两条的理由。
 */
export async function reconcileCloudShelf(
  deps: ReconcileDeps = {},
  creds?: { cfg: CloudConfig; session: CloudSession },
): Promise<CloudReconcileSummary> {
  const base: CloudReconcileSummary = { status: "done", shelfBooks: 0, unhashed: 0, asked: 0, dropped: 0, byKind: emptyByKind() };
  let cfg: CloudConfig;
  let session: CloudSession;
  if (creds) {
    // 调用方（书架那一只手）已经过完两道闸并把会话验过了，不再读一遍配置、不再续一次期
    cfg = creds.cfg;
    session = creds.session;
  } else {
    const gate = await openGate(deps);
    if (!gate.ok) return { ...base, status: "skipped", why: gate.why };
    cfg = gate.cfg;
    session = gate.session;
  }

  const read = await readShelf();
  if (!read) return { ...base, status: "failed", reason: "local" };
  base.shelfBooks = read.books - read.unhashed;
  base.unhashed = read.unhashed;
  // 护栏 1／2（见顶上那段）：报上去的那一份必须是**全的**，否则这一趟一个字都不动
  if (read.books === 0) return { ...base, status: "skipped", why: "empty_shelf" };
  if (read.unhashed > 0) return { ...base, status: "skipped", why: "unhashed_shelf" };

  let firstError: { kind: CloudShelfKind; reason: CloudErrorKind } | null = null;
  for (const kind of CLOUD_SHELF_KINDS) {
    let rows: CloudDataRow[];
    try {
      // `includeDeleted`：㉝③ 那段日子里写进去的软删格也是"这台没有那本书"的一格，一并摘掉才对得上账
      rows = await listCloudData(cfg, session, kind, { cloudFetch: deps.cloudFetch, includeDeleted: true });
    } catch (e) {
      const reason: CloudErrorKind = e instanceof CloudError ? e.kind : "server";
      firstError ??= { kind, reason };
      continue;
    }
    const keys = rows.map((r) => r.key).filter((k) => k && !read.shelf.has(k));
    if (keys.length === 0) continue;
    try {
      const gone = await dropCloudCells(cfg, session, kind, keys, { cloudFetch: deps.cloudFetch });
      base.asked += keys.length;
      base.dropped += gone.length;
      base.byKind[kind] += gone.length;
      console.log(`[retreat] 云端对账：${CLOUD_SHELF_KIND_LABEL[kind]}那一类不在册的 ${keys.length} 格，云端交回 ${gone.length} 格`);
    } catch (e) {
      const reason: CloudErrorKind = e instanceof CloudError ? e.kind : "server";
      firstError ??= { kind, reason };
    }
  }

  if (firstError) return { ...base, status: "failed", failedKind: firstError.kind, reason: firstError.reason };
  return base;
}

/**
 * 界面上那一句实话（**唯一出处**：书架那一栏读这一只手，别在组件里拼）。
 *
 * 说了几样东西是设计好的：摘掉几格、**按类各报各的**、云端没交回来的那些单独点名（2xx 不等于删动了），
 * 以及两道护栏各喊一句——护栏那句不是噪音：它说的是"这台以为会以这台为准，但这一趟没有"。
 */

export function reconcileCloudShelfText(s: CloudReconcileSummary): string {
  // 开关与登录那两道闸：`scanCloud` 在自己那一段里已经说过一次了，这一栏不重复念
  if (s.status === "skipped" && (s.why === "off" || s.why === "signed_out")) return "";
  if (s.status === "skipped" && s.why === "empty_shelf") {
    return "这台书架是空的 ⇒ 没跟云端对账（刚被清过库的一趟不许替这台决定「全都不要了」）";
  }
  if (s.status === "skipped" && s.why === "unhashed_shelf") {
    return `这台书架上有 ${s.unhashed} 本没记内容指纹（旧版那一扇门导的那几本）⇒ 这一趟没跟云端对账；对那几本点一次「指认原文件」补上指纹，下一趟就能对`;
  }
  if (s.status === "failed") {
    const tail = s.dropped > 0 ? `（这一趟已经摘掉 ${s.dropped} 格）` : "";
    if (s.reason === "local") return `云端对账没成：这台机器读不出自己的书架，云上那几格一个字都没动${tail}`;
    const what = s.failedKind ? CLOUD_SHELF_KIND_LABEL[s.failedKind] : "云端";
    return `云端对账没成：${what}那一格没对上（${s.reason ? new CloudError(s.reason, 0, "").message : "云端回了一个没认出来的错"}）${tail}`;
  }
  if (s.dropped === 0 && s.asked === 0) return "";
  const parts = CLOUD_SHELF_KINDS.filter((k) => s.byKind[k] > 0).map((k) => `${CLOUD_SHELF_KIND_LABEL[k]} ${s.byKind[k]}`);
  const held = s.asked - s.dropped;
  if (s.dropped === 0) {
    // 要摘 N 格而云端一格都没交回来：这句不许写成"摘掉了"（坑 81／217：2xx 不等于落地）
    return `云端对账没落地：要摘 ${s.asked} 格，云端一格都没交回来（那一发可能压根没成）`;
  }
  const heldNote = held > 0 ? `，另有 ${held} 格云端没交回来` : "";
  return `云端对账：这台书架外那几本，云上摘掉 ${s.dropped} 格（${parts.join("／")}${heldNote}）`;
}

/** 丙那一记的回执（字段形状与 `CloudReconcileSummary` 同款，但**没有 `skipped`**：这一只手没有书架护栏） */
export interface CloudPurgeSummary {
  status: "done" | "failed";
  /** 这一本的指纹＝`cloud_data` 那一列的 `key`（回执与日志都要能点名是哪一本） */
  key: string;
  /** 云端列回来、这一发要摘的格数与**交回来的**格数（`asked > dropped`＝那一发 2xx 但没落地，坑 81／217） */
  asked: number;
  dropped: number;
  byKind: Record<CloudShelfKind, number>;
  failedKind?: CloudShelfKind;
  reason?: CloudErrorKind;
}

/**
 * 丙：『取回』把正文搬回这台之后，把**这一本**在我名下的那五格也摘掉（制作人 2026-10-12 中午「选丙」）。
 *
 * 为什么 ㊀-C 那一只手不够：它按「这台书架上还有哪几本」对账，而『取回』恰好把那本**放回书架**——
 * 在册的一本对账永远不碰。2026-10-12 真云那一臂（`18-退仓取回臂.mjs`，文档 §17 顶上那条乙形）量到的形状是：
 * **删掉 → 点『取回』→ 再点一次「读取云端书库」⇒ 笔记／摘要／地图／图谱全跟着回来，而且是当「新增」落进本机，
 * 另一台一个字都没动过也回来**。㊀-A 那句「除了池子里那本原文，都以这台为准」在这一格里被『取回』这个动作绕过了：
 * 这台说过「那本我不要了」，只有正文反悔。所以要一只**按那一枚 `key` 走**的手，而不是按书架走的那只。
 *
 * 射程比 ㊀-C 更窄——窄到只有一个字节指纹：
 * - 只碰 `cloud_data` 里**我自己名下**（`owner_id` 由会话圈住，策略层本来就是 owner-only）那五类的**那一格**；
 * - **`preferences` 不在册**：那一格不属于任何一本书（`key` 是固定字面 `global`），摘它会把整套口味打掉；
 * - **在册的别的本一个字不动**：这一发不问书架，只问 `key === 这一枚`；
 * - **池子里那本原文照旧不碰**（㉝／㊀-E）：`cloud_books` 那一行与桶里那只对象是全家共用的，删它归管理页。
 *   静态那两条按源码钉着（`cloud-no-user-facing-delete.test.ts` 只看 DELETE，`cloud-enable-gate.test.ts` 看出口闸与 import 名单）。
 *
 * 先列后删（多那五发 GET 是买来的）：`dropCloudCells` 带 `Prefer: return=representation`，
 * 回 0 行有两种原因——「云上本来没这一格」与「那一发没落地」——**光数交回来的行分不开这两件**。
 * 先列一次就有 `asked`：`asked>0 而 dropped=0` 才许喊「没摘掉」（坑 81／217），
 * 而云上压根没格时一句都不喊（不许把"没东西可摘"写成胜利）。
 *
 * 这一只手改不了的固有代价（制作人 10-12 已认，写进话术与 README 代价那一条）：**误删之后把正文取回来，
 * 那一本的笔记／摘要／地图／图谱永久回不来**——云上那几格已经没了，池子里只剩正文。
 * 这一只手要的就是「删了就是删了」变成绝对的，不再看两台谁手快。
 */
export async function purgeCloudBookCells(
  deps: ReconcileDeps,
  creds: { cfg: CloudConfig; session: CloudSession },
  key: string,
): Promise<CloudPurgeSummary> {
  const s: CloudPurgeSummary = { status: "done", key, asked: 0, dropped: 0, byKind: emptyByKind() };
  if (!key) return s;
  let firstError: { kind: CloudShelfKind; reason: CloudErrorKind } | null = null;
  for (const kind of CLOUD_SHELF_KINDS) {
    let mine: CloudDataRow[];
    try {
      // `includeDeleted`：㉝③ 那批日子里写进去的墓碑也是这一本名下的一格，一起摘掉才干净（与 ㊀-C 同一判据）
      mine = (await listCloudData(creds.cfg, creds.session, kind, { cloudFetch: deps.cloudFetch, includeDeleted: true })).filter((r) => r.key === key);
    } catch (e) {
      firstError ??= { kind, reason: e instanceof CloudError ? e.kind : "server" };
      continue;
    }
    if (mine.length === 0) continue;
    try {
      const gone = await dropCloudCells(creds.cfg, creds.session, kind, [key], { cloudFetch: deps.cloudFetch });
      s.asked += mine.length;
      s.dropped += gone.length;
      s.byKind[kind] += gone.length;
      console.log(`[retreat] 取回那一本：${CLOUD_SHELF_KIND_LABEL[kind]}那一类名下 ${mine.length} 格，云端交回 ${gone.length} 格`);
    } catch (e) {
      firstError ??= { kind, reason: e instanceof CloudError ? e.kind : "server" };
    }
  }
  if (firstError) return { ...s, status: "failed", failedKind: firstError.kind, reason: firstError.reason };
  return s;
}

/**
 * 丙那一记的界面那句（**唯一出处**：书架那一只手读这里，别在组件里拼）。
 *
 * 三种落点各一句：云上本来没这一本的格 ⇒ 一个字都不喊（回执那一栏已经被「已导入 N 章」占着，
 * 没发生的事不许凑字数）；摘掉了 ⇒ 报格数并按类各点一次名；没摘掉 ⇒ **不许写成"摘掉了"，也不许沉默**——
 * 那一本的几格还在云上，下次点「读取云端书库」它们就跟着正文回来，这一句是唯一的预告机会。
 */
export function purgeCloudBookCellsText(s: CloudPurgeSummary): string {
  const parts = CLOUD_SHELF_KINDS.filter((k) => s.byKind[k] > 0).map((k) => `${CLOUD_SHELF_KIND_LABEL[k]} ${s.byKind[k]}`);
  const comesBack = "——下次「读取云端书库」它们还会跟着正文回来";
  if (s.status === "failed") {
    const what = s.failedKind ? CLOUD_SHELF_KIND_LABEL[s.failedKind] : "云端";
    const why = s.reason ? `（${new CloudError(s.reason, 0, "").message}）` : "";
    const got = s.dropped > 0 ? `云上它名下那些格摘掉 ${s.dropped} 格，另有 ${what}那一格` : `云上它名下的${what}那一格`;
    return `取回这一本：${got}没摘掉${why}${comesBack}`;
  }
  if (s.asked === 0) return "";
  if (s.dropped === 0) return `取回这一本：云上它名下那 ${s.asked} 格没摘掉（云端回了成功却一格都没交回来，那一发可能压根没成）${comesBack}`;
  const held = s.asked - s.dropped;
  return `取回这一本：云上它名下那些格一并摘掉 ${s.dropped} 格（${parts.join("／")}${held > 0 ? `，另有 ${held} 格云端没交回来` : ""}）`;
}
