/**
 * ㊁ 退仓那一只手：把「这个人退了这本」对**那一本书**名下那五格说一遍（口径 ㊁，制作人 2026-10-12 午
 * 「我接受你的全部建议」＋「第一格待办要」＋「第二格新设备自动搬」）。
 *
 * **这一层以前还有一只"对账"的手，已经整条拆掉了**（㊀-C 的 `reconcileCloudShelf`：按「这台书架上还有哪几本」
 * 把不在册的那些格摘掉）。拆的理由是读出来的，不是推的：
 * - `cloud_data` 的主键是 `(owner_id, kind, key)`（`server/cloud-schema.sql:102`）＝**一个账号 × 一类 × 一本书只有一格**，
 *   同一枚云账号下两台设备共用那一格；这一层里**没有"设备"这一维**（那把设备戳只记最后一次写它的是哪台，
 *   答不了"这台有没有待过这本书"）。
 * - 所以「这台没有这本」传到云上只剩一种翻译：「这个账号没有这本」。⇒ **新设备第一次点「读取云端书库」
 *   就会把老设备写进那五格的东西摘掉**，连那本它从来没见过面的书也算（真云 `18-退仓取回臂` 量到的正是这一形）。
 * - 一句话：**「这台」永远不能替「这个人」做这个决定**。划卡的唯一入口＝做删除动作的那台、在删除那一刻说的那一句。
 *
 * 于是这一层只剩两只手：
 * 1. `retreatCloudBook(deps, creds, key)`——**按那一枚字节指纹**把这一本在我名下的那五格摘掉（书架点「从书架移除」那一刻调）。
 * 2. `replayRetreats(deps, pending)`——把那本**待办账**里"云上那半句还没说出口"的重说一遍（下一次同步那一趟调，
 *    说完即从账上消失＝它记的是"这句话还没说完"，不是"我删过什么"的历史存档）。
 *
 * 射程只有一格宽，越界就是别人的数据：
 * - 只碰 `cloud_data` 里**我自己名下**那五类（进度／笔记／摘要／地图／图谱），`key`＝那本书的字节指纹；
 * - **`preferences` 不在册**：那一格不属于任何一本书（㉜ 改写句，`key` 是固定字面 `global`），摘它会把整套口味打掉；
 * - **池子里那本原文不在这只手的射程里**（㉝／㊀-E）：`cloud_books` 那一行与桶里那只对象是全用户共用的，
 *   删它会把别人书架上那本「以后还能取回」一起打掉，那一发只归管理页。静态判据按源码扫着钉住这件事
 *   （`__tests__/cloud-no-user-facing-delete.test.ts`），所以这里只描述、不去碰那两只名字。
 *
 * 固有代价（制作人 10-12 午认过的两条，话术批次要逐句写满）：
 * ①退掉一本就是**连那五样一起退**——以后从池子把那本正文取回来，得到的是干净的正文，
 *   笔记／摘要／地图／图谱回不来（除非另一台本机还留着它们、之后又往云上推一次）；
 * ②卡是并集＋新设备自动搬 ⇒ **一台导入或取回的书会自动出现在这个账号的所有设备上**。
 *
 * 开关闸在这一层**自己设一道**（`openCloudGate`，与 `cell.ts`／`stack.ts`／`prefs.ts` 同一形状；不共用一只是故意的，
 * 判据见 `cloud-enable-gate.test.ts`）。
 */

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

/** 这一本那一记的账：`asked` 与 `dropped` 差出来的那几格＝云端回了成功却没落地 */
export interface CloudRetreatSummary {
  status: "done" | "failed";
  /** 这一本的指纹＝`cloud_data` 那一列的 `key`（回执与日志都要能点名是哪一本） */
  key: string;
  /** 这一发要摘的格数与云端**交回来的**格数（`asked > dropped`＝那一发 2xx 但没落地，坑 81／217） */
  asked: number;
  dropped: number;
  byKind: Record<CloudShelfKind, number>;
  /**
   * **列到的**格数（与 `byKind`＝交回来的格数分家）：失败那句要点名"哪几格挂着"只能力争说准，
   * 而那一发 DELETE 挂掉时 `byKind` 里全是 0，光拿它挑不出真挂着的那几类（#355）。
   * 列那一发就红的类**不进这本账**（压根没数过，写 0 会被读成"云上没东西"）。
   */
  askedByKind: Record<CloudShelfKind, number>;
  /**
   * **这一发说的话是不是全说完了**（`asked === dropped` 且这一趟没抛错）。
   *
   * `status` 只说"没抛错"——`"done"` 里**也**包含"DELETE 回了 2xx 却一格都没交回"那一形
   * （`asked > 0, dropped = 0`）。两个调用方据此划账（删书那一手的 `markCloudDelivered` 与
   * `replayRetreats` 的 `delivered`）⇒ 拿 `status` 当"说完了"，那句「下次同步这台会再说一遍」
   * 就成了空话，而云上那几格留着会被别的设备当"新增"搬回来（#363 审查抓到并在真桩上复演过）。
   * **要判"说完了"就读这一枚**，不要再读 `status`。
   */
  landed: boolean;
  failedKind?: CloudShelfKind;
  reason?: CloudErrorKind;
}

const emptyByKind = (): Record<CloudShelfKind, number> => ({ progress: 0, notes: 0, summaries: 0, maps: 0, graphs: 0 });

/** 待办账里"云上那半句还没说出口"的那些行（账本在 `src/sync/pending-leave.ts`，由调用方把行取来） */
export interface PendingRetreat {
  novelId: string;
  /** `cloud_data.key`＝那本书的字节指纹。空＝这台算不出它（旧格式的账／没上过云又没指认过的行） */
  contentHash: string;
}

/** 重放那一趟的账：每一条要么说完划掉，要么留着下次再说 */
export interface CloudReplaySummary {
  /** 闸挡掉的落点：`off`＝云总开关关着，`signed_out`＝本机没有活的云会话（两种都不许往云上打一个字，也不许把账上的行划掉） */
  skipped?: "off" | "signed_out";
  /** 云上那半句已经说完、可以从账上划掉的行 */
  delivered: PendingRetreat[];
  /** 这一趟没说完、要留在账上下次再说的行 */
  held: PendingRetreat[];
}

/** 这一层每只出口自己的那道闸（口径 ⑩／㉒）：开关没开或本机没会话，一发请求都不许出去 */
export async function openCloudGate(
  deps: ReconcileDeps = {},
): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/**
 * 退仓那一发：**按那一枚字节指纹**把这一本在我名下的那五格摘掉（书架上点「从书架移除」那一刻调）。
 *
 * 为什么按 `key` 而不是按书架（㊁ 的核心，也是 ㊀-C 被拆掉的原因）：书架是**这台设备**的事实，
 * 而云上那一格是**这个账号**的资产；拿前者当判据，任何一台都能替整个账号（连带另一台正在读的那本）做决定。
 * 按 `key` 打只有两种落点：这一本我退了 ⇒ 摘；这一本我没碰过 ⇒ 一个字不动。
 *
 * 先列后删（多那五发 GET 是买来的，不是浪费）：`dropCloudCells` 带 `Prefer: return=representation`，
 * 回 0 行有两种原因——「云上本来没这一格」与「那一发没落地」——**光数交回来的行分不开这两件**。
 * 先列一次才有 `asked`：`asked>0 而 dropped=0` 才许喊「没摘掉」（坑 81／217），
 * 而云上压根没格时一句都不喊（不许把"没东西可摘"写成胜利）。
 *
 * 这一发**自己不许抛**：五类各走各的，错误收进 summary。它是删除的**尾巴**，
 * 不许因为云上没连上就把本机那一下硬删撤销，也不许盖掉别的回执。
 */
export async function retreatCloudBook(
  deps: ReconcileDeps,
  creds: { cfg: CloudConfig; session: CloudSession },
  key: string,
): Promise<CloudRetreatSummary> {
  const s: CloudRetreatSummary = { status: "done", key, asked: 0, dropped: 0, byKind: emptyByKind(), askedByKind: emptyByKind(), landed: true };
  if (!key) return s;
  let firstError: { kind: CloudShelfKind; reason: CloudErrorKind } | null = null;
  for (const kind of CLOUD_SHELF_KINDS) {
    let mine: CloudDataRow[];
    try {
      // `includeDeleted`：㉝③ 那批日子里写进去的墓碑也是这一本名下的一格，一起摘掉才干净
      mine = (await listCloudData(creds.cfg, creds.session, kind, { cloudFetch: deps.cloudFetch, includeDeleted: true })).filter((r) => r.key === key);
    } catch (e) {
      firstError ??= { kind, reason: e instanceof CloudError ? e.kind : "server" };
      continue;
    }
    // 列到了就记一笔（哪怕 0 格）：失败那句要点名"哪几格挂着"，靠的是这本账而不是 `firstError` 那一枚排在前面的类
    s.askedByKind[kind] = mine.length;
    if (mine.length === 0) continue;
    try {
      const gone = await dropCloudCells(creds.cfg, creds.session, kind, [key], { cloudFetch: deps.cloudFetch });
      s.asked += mine.length;
      s.dropped += gone.length;
      s.byKind[kind] += gone.length;
      console.log(`[retreat] 退掉那一本：${CLOUD_SHELF_KIND_LABEL[kind]}那一类名下 ${mine.length} 格，云端交回 ${gone.length} 格`);
    } catch (e) {
      firstError ??= { kind, reason: e instanceof CloudError ? e.kind : "server" };
    }
  }
  // 「说完了」＝要摘的那几格**全交回来了**、而且这一趟没抛错（清单那五类里有一类红了也不算说完）。
  // 少了这一句，`status:"done"` 会把"2xx 却 0 行"也放行成说完（#363 审查那一形）。
  s.landed = !firstError && s.asked === s.dropped;
  if (firstError) return { ...s, status: "failed", failedKind: firstError.kind, reason: firstError.reason };
  return s;
}

/**
 * 退仓那一记的界面那句（**唯一出处**：书架那一只手读这里，别在组件里拼）。
 *
 * 三种落点各一句：云上本来没这一本的格 ⇒ 一个字都不喊（没发生的事不许凑字数）；摘掉了 ⇒ 报格数并按类各点一次名；
 * 没摘掉 ⇒ **不许写成"摘掉了"，也不许沉默**——那几格还挂在云上，会被任何一台读到那五类的设备当"新增"搬回去，
 * 而这一句是这台唯一一次说实话的机会（下一趟同步 `replayRetreats` 替它把话说完）。
 *
 * 失败那一句**点谁的名由「列到却没摘掉的那几类」决定**（`askedByKind - byKind`），不是由 `firstError` 决定（#355）：
 * 那一枚是"循环里第一个红"，而循环从进度起手 ⇒ 网络整趟断时它永远说「进度那一格」，
 * 真云 `21-退仓那句读点.mjs` Q5 量到的正是这一形（挂着的是笔记＋地图，进度那一格压根没写过东西）。
 * 列那一发就红的类**不点名**（没数过，编一个类名就是假话），那时只说「那些格」，格子总数也不许编。
 */
export function retreatCloudBookText(s: CloudRetreatSummary): string {
  const parts = CLOUD_SHELF_KINDS.filter((k) => s.byKind[k] > 0).map((k) => `${CLOUD_SHELF_KIND_LABEL[k]} ${s.byKind[k]}`);
  const held = s.asked - s.dropped;
  const retry = "，下次同步时会自动重试";
  if (s.status === "failed") {
    // 原因那段用「，原因：」接，**不再套一层外层括号**——`offline` 那句文案自带括号
    // （`连不上云端（网络或地址不通）`），先前后会读成 `（连不上云端（网络或地址不通））`，两层叠着（真云 31 跑读到）
    const why = s.reason ? `，原因：${new CloudError(s.reason, 0, "").message}` : "";
    const missing = CLOUD_SHELF_KINDS
      .filter((k) => s.askedByKind[k] > s.byKind[k])
      .map((k) => ({ kind: k, n: s.askedByKind[k] - s.byKind[k] }));
    const missingTotal = missing.reduce((sum, m) => sum + m.n, 0);
    if (missing.length === 0) return `这本书在云端的数据没有清除${why}${retry}`;
    const tally = `${missing.map((m) => `${CLOUD_SHELF_KIND_LABEL[m.kind]} ${m.n}`).join("／")}${s.dropped > 0 ? `，另有 ${s.dropped} 条已清除` : ""}`;
    return `这本书在云端还有 ${missingTotal} 条数据没有清除（${tally}）${why}${retry}`;
  }
  if (s.asked === 0) return "";
  if (s.dropped === 0) return `这本书在云端还有 ${s.asked} 条数据没有清除（云端回了成功却没有删除任何记录，这次操作可能没有生效）${retry}`;
  return `这本书在云端的数据已一并清除 ${s.dropped} 条（${parts.join("／")}${held > 0 ? `，另有 ${held} 条云端没有确认${retry}` : ""}）`;
}

/**
 * 把待办账里"云上那半句还没说出口"的重说一遍（挂点＝下一次同步那一趟，与后端 `leave` 的补发同一处）。
 *
 * 三条规矩：
 * - **闸在这一开**（云总开关关着／没登录 ⇒ 整趟停手、一个字不发，也**不许**把账上的行划掉：那句话只是此刻不能说）；
 * - **只有真摘成才从账上划掉**（`status==="failed"` 留着下次再说；`asked===0`＝云上本来没这一格，算把话说完了）；
 * - `contentHash` 为空的行**直接划掉**：这台算不出那一本的指纹，这句话永远说不出口，
 *   留在账上只会每趟同步重试到永远（旧格式那本账就是这一形，兼容读在 `pending-leave.ts`）。
 */
export async function replayRetreats(
  deps: ReconcileDeps,
  pending: PendingRetreat[],
  creds?: { cfg: CloudConfig; session: CloudSession },
): Promise<CloudReplaySummary> {
  if (pending.length === 0) return { delivered: [], held: [] };
  const gate = creds ? { ok: true as const, ...creds } : await openCloudGate(deps);
  if (!gate.ok) return { skipped: gate.why, delivered: [], held: pending };
  const delivered: PendingRetreat[] = [];
  const held: PendingRetreat[] = [];
  for (const row of pending) {
    if (!row.contentHash) { delivered.push(row); continue; }
    const s = await retreatCloudBook(deps, gate, row.contentHash);
    // 「说完了」看 `landed`（要摘的格全交回来了且没抛错），**不看 `status`**——`done` 里还包含
    // "2xx 却 0 行"那一形，拿它划账会让账上那句"下次再说"永远等不到第二次（#363 审查）。
    if (s.landed) delivered.push(row);
    else held.push(row);
  }
  return { delivered, held };
}
