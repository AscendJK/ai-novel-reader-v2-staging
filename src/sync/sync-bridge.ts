import type { SyncData } from "./types";
import type { SummaryItem } from "@/stores/summary-store";
import type { Collection, Table } from "dexie";
import { sharedDB, getUserDB } from "@/db/database";
import { useAPIStore } from "@/stores/api-store";
import { useNovelStore } from "@/stores/novel-store";
import { userKeyFor, getCurrentUsername, isSensitiveSettingKey } from "@/lib/user-utils";
import { getLocalUsers } from "@/db/repositories";
import { noteProgressSyncedFromServer } from "@/cloud/progress";
import { loadRetired } from "./retired-books";

/**
 * 后端那条腿的**钟离谱兜底**（F7②，2026-10-15 夜量到的那一格）：对面那行的设备戳**跑到未来超过一天**
 * ⇒ 不可信、**不采信**（保留本机那一份）。
 *
 * 为什么要有它：后端腿的收包只比设备的 `updatedAt`、没有任何"那把钟坏了"的判断 ⇒ 一台钟快一天的设备
 * **永远赢**（它每次推上去的行都比对面新，对面较新的编辑被反复盖回去）。云端那条腿早有这条规矩
 * （`cloud/progress.ts` 的 `effectiveProgressTime`：两把戳差过一天就改用云端到达时刻）；
 * 后端这边没得可比（表里只有设备那一把戳），所以退一步：**跑到未来的那把直接不采信**。
 *
 * 对称的代价（说清）：本机钟快时，它推上去的行在对面也会被同样拒掉——**这正是要的**（不再"钟快的永远赢"）；
 * 本机自己那份还是按本机的钟记（本机自洽）。本机没有这一行时照收（宁可留一条戳怪的，也别丢数据）。
 */
const BACKEND_CLOCK_ABSURD_MS = 24 * 60 * 60 * 1000;
export function fromFarFuture(ms: number | undefined | null, nowMs: number = Date.now()): boolean {
  return typeof ms === "number" && Number.isFinite(ms) && ms - nowMs > BACKEND_CLOCK_ABSURD_MS;
}

/**
 * 本机这四张表各有多少行（H9，2026-10-15 夜）。
 * 与服务器在 push 回包里报的那份（`tableCounts`）比：**服务器比本机少** ⇒ 这一边的历史在那边没了
 * （后端被清过／换过一台），客户端下一趟全量重扫一次。读不出就回 0（宁可不动，也别拿一个假数去触发重扫）。
 */
export async function countLocalRows(): Promise<Record<"summaries" | "notes" | "maps" | "graphs", number>> {
  try {
    const udb = getUserDB();
    // 第八轮 P2：与 gatherChanges 同一口径——retired 书的行不进 payload，也不许进这
    // 里的分母。旧形状数全表：退过书的设备从此永远"服务器比本机少"，每 24h 强制一次
    // 全量重扫重推。novelId 缺省的行照旧数（同 notRetired 的口径）。
    const retired = loadRetired();
    const countOf = async (table: { filter: (fn: (r: { novelId?: string }) => boolean) => { count: () => Promise<number> } }) =>
      retired.size === 0
        ? (table as unknown as { count: () => Promise<number> }).count().catch(() => 0)
        : table.filter((r) => !r.novelId || !retired.has(r.novelId)).count().catch(() => 0);
    const [summaries, notes, maps, graphs] = await Promise.all([
      countOf(udb.summaries),
      countOf(udb.notes),
      countOf(udb.maps),
      countOf(udb.graphs),
    ]);
    return { summaries, notes, maps, graphs };
  } catch {
    return { summaries: 0, notes: 0, maps: 0, graphs: 0 };
  }
}
import { showToast } from "@/lib/toast-store";

// 每批同步的最大记录数
const BATCH_SIZE = 50;

/** gatherChanges 的返回：data 之外附带分批元信息（推进增量收集游标用） */
export interface GatherResult {
  data: Partial<SyncData>;
  /** 按同一过滤条件，本批之后是否还有更多记录 */
  hasMore: boolean;
  /**
   * 下一批的收集起点。**必须保守**：取"本批被截断的那些表"各自批内最大
   * updatedAt 的最小值。若改用四表并集的最大值（曾经的实现），只要有一张表的
   * 一条新记录时间戳更大，游标就会越过其他表尚未推送的积压，且水位随后提交
   * → 那些记录永久不再上行。宁可重复推几条（服务端 upsert 幂等），也不能漏。
   * 没有任何表被截断时，它就是本批真实最大值。
   */
  maxUpdatedAt: number;
}

/** Gather user data for sync push (no novels/chapters — those are server-side) */
export async function gatherChanges(
  lastSyncTime: number,
  /** 已推记录 → **当时推上去的那一版时间戳**。按版本比，不按 id 比（R3-4）：
   *  只按 id 的话，批次间隙被编辑过的那条会连新版本一起被排除，水位再一跃而过就永久丢。 */
  excludeVersions?: ReadonlyMap<string, number>
): Promise<GatherResult> {
  const udb = getUserDB();

  // 一律按 updatedAt 升序取"游标之上最旧的若干条"。游标语义（拿批内最大
  // updatedAt 当下一批起点）只有在时间序下才成立；旧实现在 lastSyncTime===0
  // 时走 toCollection()（主键序），而 id 是随机 UUID → 每批实际是随机取样，
  // 起点却按批内最大值往前跳，未被抽到的记录就永久不再同步。
  // 用 aboveOrEqual（而非严格 above）：游标停在时间戳平局边界时，== 游标的
  // 未推送记录仍要能被取到（靠 excludeIds 排除已推送的那部分）。
  // 每张表都多取 1 条用于精确判断 hasMore（limit(BATCH_SIZE) 无法区分
  // "恰好 50 条"与"还有更多"），也避免把整表载入内存。
  const pending = async <T extends { id: string; updatedAt: number }>(
    table: Table<T, string>
  ): Promise<T[]> => {
    const q: Collection<T, string> = lastSyncTime > 0
      ? table.where("updatedAt").aboveOrEqual(lastSyncTime)
      : table.orderBy("updatedAt");
    const filtered = excludeVersions ? q.and((r) => excludeVersions.get(r.id) !== r.updatedAt) : q;
    return filtered.limit(BATCH_SIZE + 1).toArray();
  };

  // H7（2026-10-15 夜）：**这台不再往上推的那几本**（`retired-books` 的记号）——它们名下的行不进 payload。
  // 为什么要有这一刀：管理页把一本书从服务器删掉之后，还留着它的设备下一次有新改动就会把这些行推上去，
  // 后端判成孤儿（`server/sync-handler.js:250`）⇒ `handleOrphaned` 把整本书+章节补传回去 ⇒ **那次删除白删**。
  // 记号的两个来源都是"这台说过不要它了"：书架删除那一刻（R4-5）与 H7 确认框里用户点了"先不补"。
  // 快照取一次，别逐行重读 localStorage。
  const retired = loadRetired();
  const notRetired = <T extends { novelId?: string }>(rows: T[]): T[] =>
    retired.size === 0 ? rows : rows.filter((r) => !r.novelId || !retired.has(r.novelId));

  const summariesAll = notRetired(await pending(udb.summaries));
  const notesAll = notRetired(await pending(udb.notes));
  const mapsAll = notRetired(await pending(udb.maps));
  const graphsAll = notRetired(await pending(udb.graphs));

  // 分批：只取前 BATCH_SIZE 条记录
  const summaries = summariesAll.slice(0, BATCH_SIZE);
  const notes = notesAll.slice(0, BATCH_SIZE);
  const maps = mapsAll.slice(0, BATCH_SIZE);
  const graphs = graphsAll.slice(0, BATCH_SIZE);

  const summariesHasMore = summariesAll.length > BATCH_SIZE;
  const notesHasMore = notesAll.length > BATCH_SIZE;
  const mapsHasMore = mapsAll.length > BATCH_SIZE;
  const graphsHasMore = graphsAll.length > BATCH_SIZE;
  const hasMore = summariesHasMore || notesHasMore || mapsHasMore || graphsHasMore;

  // 如果有更多数据，记录日志
  if (summariesHasMore) {
    console.log(`[sync] summaries batch: ${summaries.length}/${summariesAll.length - 1}+`);
  }
  if (notesHasMore) {
    console.log(`[sync] notes batch: ${notes.length}/${notesAll.length - 1}+`);
  }
  if (mapsHasMore) {
    console.log(`[sync] maps batch: ${maps.length}+ (可能还有更多)`);
  }
  if (graphsHasMore) {
    console.log(`[sync] graphs batch: ${graphs.length}+ (可能还有更多)`);
  }

  // 身份在这一刻钉住（R3-8）：这一趟读的进度键、下面给它加前缀的设置，都按同一个身份算
  const username = getCurrentUsername();

  // Gather settings (RAG) — never sync API keys, character graphs moved to UserDB
  const settings: Record<string, unknown> = {};
  try {
    // 本机可能住着好几个账号：别人的那一份设置**不许**跟着这一趟上到"我"的后端账号上，
    // 那既把 B 的设置塞进 A 的名下，落库侧还会长成 `key:B:A` 这种没人读的键（R3-10）。
    const otherUsers = getLocalUsers().filter((u) => u !== username);
    const allSettings = await sharedDB.settings.toArray();
    for (const s of allSettings) {
      if (isSensitiveSettingKey(s.key)) continue;
      // character-graph 归 `UserDB.graphs`（按用户那张表），不再通过 settings 同步；
      // 注意那只治"不再上行"，**旧版留在 settings 里的那份不搬**（见 database.ts 的 v4 注释）
      if (s.key.startsWith("character-graph:")) continue;
      if (otherUsers.some((u) => s.key.endsWith(`:${u}`))) continue;
      settings[s.key] = s.value;
    }
  } catch (e) { console.warn("[sync] 读取 settings 失败:", e); }

  // Reading progress (per-user keys)
  let readingPositions = {};
  let lastOpened = {};
  try {
    readingPositions = JSON.parse(localStorage.getItem(userKeyFor("novel-reader-positions", username)) || "{}");
    // 同上：退役那几本的进度也不推（它的键就是本机 novelId）
    if (retired.size > 0) {
      const pos = readingPositions as Record<string, unknown>;
      for (const id of Object.keys(pos)) if (retired.has(id)) delete pos[id];
    }
    lastOpened = JSON.parse(localStorage.getItem(userKeyFor("novel-reader-last-opened", username)) || "{}");
  } catch (e) { console.warn("[sync] 读取阅读进度失败:", e); }

  // 调试日志
  console.log("[sync] gatherChanges:", {
    summaries: summaries.length,
    notes: notes.length,
    maps: maps.length,
    graphs: graphs.length,
    settings: Object.keys(settings).length,
  });

  // 保守游标：见 GatherResult.maxUpdatedAt 的注释
  const maxOf = (rows: { updatedAt?: number }[]) =>
    rows.reduce((m, r) => Math.max(m, Number(r.updatedAt) || 0), 0);
  const batchMaxUpdatedAt = Math.max(
    maxOf(summaries), maxOf(notes), maxOf(maps), maxOf(graphs)
  );
  const truncatedTableMaxes = [
    { hasMore: summariesHasMore, max: maxOf(summaries) },
    { hasMore: notesHasMore, max: maxOf(notes) },
    { hasMore: mapsHasMore, max: maxOf(maps) },
    { hasMore: graphsHasMore, max: maxOf(graphs) },
  ].filter((t) => t.hasMore).map((t) => t.max);
  const nextFloor = truncatedTableMaxes.length
    ? Math.min(...truncatedTableMaxes)
    : batchMaxUpdatedAt;

  return {
    data: {
      summaries: summaries.map((s) => ({ ...s, type: s.type as SummaryItem["type"] })),
      notes,
      maps,
      graphs,
      settings,
      progress: { readingPositions, lastOpened },
    },
    hasMore,
    maxUpdatedAt: nextFloor,
  };
}

/** Apply server data to local storage (after sync pull) */
export async function applyServerData(data: SyncData): Promise<void> {
  // 与上面几张表用的 `udb` 同一个身份（R3-8）：设置键的前缀与进度键的读数都按入口这一刻算，
  // 否则这一趟落在半路、别的标签页换了身份时，上一位的设置前缀与进度键会写进下一位的命名空间
  const username = getCurrentUsername();
  const udb = getUserDB();
  /**
   * 哪几张表**没落住**（#363 审查 R2-2）。
   *
   * 每张表各自 `try/catch` 是故意的（一张坏了不挡别的），但**不许把"没落住"吞成静默**：
   * 调用方（`sync-client.syncOnce`）拿到 ok 之后会无条件推进同步水位，而水位一过，
   * 服务器就不会再发这几条 ⇒ 这一批里没落住的行这台**永久看不到**。
   * 所以这里把失败的表名攒起来，末尾**抛出去**让上层决定扣住水位（最多让 3 轮）。
   */
  const failedTables: string[] = [];

  // Summaries — conflict resolution by updatedAt, merge to preserve local-only fields
  if (data.summaries?.length) {
    try {
      await udb.transaction("rw", udb.summaries, async () => {
        for (const s of data.summaries) {
          const existing = await udb.summaries.get(s.id);
          if (!existing || (!fromFarFuture(s.updatedAt) && (s.updatedAt || 0) >= (existing.updatedAt || 0))) {
            await udb.summaries.put({ ...existing, ...s });
          }
        }
      });
    } catch (e) { console.error("[sync] applyServerData summaries failed:", e); failedTables.push("summaries"); }
  }

  // Notes — conflict resolution by updatedAt, merge to preserve local-only fields
  if (data.notes?.length) {
    try {
      await udb.transaction("rw", udb.notes, async () => {
        for (const n of data.notes) {
          const existing = await udb.notes.get(n.id);
          if (!existing || (!fromFarFuture(n.updatedAt) && (n.updatedAt || 0) >= (existing.updatedAt || 0))) {
            await udb.notes.put({ ...existing, ...n });
          }
        }
      });
    } catch (e) { console.error("[sync] applyServerData notes failed:", e); failedTables.push("notes"); }
  }

  // Maps — conflict resolution by updatedAt, merge to preserve local-only fields
  if (data.maps?.length) {
    try {
      await udb.transaction("rw", udb.maps, async () => {
        for (const m of data.maps) {
          const existing = await udb.maps.get(m.id);
          if (!existing || (!fromFarFuture(m.updatedAt) && (m.updatedAt || 0) >= (existing.updatedAt || 0))) {
            await udb.maps.put({ ...existing, ...m });
          }
        }
      });
    } catch (e) { console.error("[sync] applyServerData maps failed:", e); failedTables.push("maps"); }
  }

  // Graphs — conflict resolution by updatedAt (per-user isolation), merge to preserve local-only fields
  if (data.graphs?.length) {
    try {
      await udb.transaction("rw", udb.graphs, async () => {
        for (const g of data.graphs) {
          const existing = await udb.graphs.get(g.id);
          if (!existing || (!fromFarFuture(g.updatedAt) && (g.updatedAt || 0) >= (existing.updatedAt || 0))) {
            await udb.graphs.put({ ...existing, ...g });
          }
        }
      });
    } catch (e) { console.error("[sync] applyServerData graphs failed:", e); failedTables.push("graphs"); }
  }

  // Settings (shared database) — prefix with username for isolation
  if (data.settings) {
    const incoming = Object.entries(data.settings).filter(([, v]) => v !== null && v !== undefined);
    // 服务器也不许往这台机器写 API 配置：钥匙与"请求发去哪"只能由用户自己在界面上填。
    // 正常后端不会下发（它那两份 SENSITIVE_PREFIXES 从不入库），走到这一步说明那头
    // 有问题或被换掉了，所以丢弃要留一行日志——静默收下是事故，静默丢掉也是。
    const entries = incoming.filter(([k]) => !isSensitiveSettingKey(k));
    const dropped = incoming.length - entries.length;
    if (dropped > 0) {
      // 只写控制台等于没写：这条链是"后端有问题或被换掉"时最后一道闸门，用户必须当着面
      // 看见它挡下了东西（与备份导入那一侧同一口径，见 `lib/export.ts` 的 ignoredSettings）
      showToast(`服务器下发的 ${dropped} 条 API 配置已丢弃：钥匙只在界面上由你自己填`, "warn");
      console.warn(`[sync] 服务器下发了 ${dropped} 条 API 配置，已丢弃`);
    }
    if (entries.length > 0) {
      await sharedDB.transaction("rw", sharedDB.settings, async () => {
        for (const [key, value] of entries) {
          const alreadyPrefixed = username && key.endsWith(`:${username}`);
          const needsPrefix = !key.startsWith("api-providers:") && !key.startsWith("api-active-provider:") && !alreadyPrefixed;
          const storeKey = needsPrefix && username ? `${key}:${username}` : key;
          await sharedDB.settings.put({ key: storeKey, value });
        }
      });
    }
    try {
      await useAPIStore.getState().loadFromDB();
    } catch { /* ok */ }
  }

  // Progress (per-user localStorage)——键按入口钉住的身份算（R3-8）
  if (data.progress) {
    try {
      if (data.progress.readingPositions) {
        const existing = JSON.parse(localStorage.getItem(userKeyFor("novel-reader-positions", username)) || "{}");
        const merged = { ...existing };
        for (const [novelId, serverPos] of Object.entries(data.progress.readingPositions)) {
          const existingPos = existing[novelId];
          if (!existingPos || (!fromFarFuture(serverPos.updatedAt) && (serverPos.updatedAt || 0) >= (existingPos.updatedAt || 0))) {
            // 服务器数据更新，但保留本地独有字段（scrollTop, chapterOffset）
            merged[novelId] = { ...existingPos, ...serverPos };
          }
        }
        localStorage.setItem(userKeyFor("novel-reader-positions", username), JSON.stringify(merged));
        // 对抗复审 A4：后端落地的进度要记一笔**云推送账**（同一公式），不然 useCloudProgressSync
        // 盯着 store 的 updatedAt 变化会把它们当"本机改动"8 秒后白推一发上云——竞态窗内还会
        // 让后端旧值抢先盖掉云上更新的进度。key＝那本书的字节指纹（找不到就跳过，没指纹的书
        // 云推手自己也会 no_hash 跳过）。
        try {
          const notes = await getUserDB().novels.toArray();
          const hashOf = new Map(notes.filter((n) => n.contentHash).map((n) => [n.id, n.contentHash as string]));
          for (const [novelId, serverPos] of Object.entries(data.progress.readingPositions)) {
            const key = hashOf.get(novelId);
            if (key) noteProgressSyncedFromServer(key, serverPos.chapterIndex, serverPos.scrollTop, undefined, serverPos.updatedAt || 0);
          }
        } catch (e) { console.warn("[sync] 记进度回声账失败（不影响落库）:", e); }
        // 修复：服务器进度写入 localStorage 后，立即同步到 store，避免后续
        // setCurrentNovel/saveReadingPosition 因 store 无进度而回落第一章 0
        try {
          useNovelStore.getState().reloadReadingPositions();
        } catch (e) {
          console.warn("[sync] reloadReadingPositions failed:", e);
        }
      }
      if (data.progress.lastOpened) {
        const existing = JSON.parse(localStorage.getItem(userKeyFor("novel-reader-last-opened", username)) || "{}") as Record<string, number>;
        // 第八轮 P2：取 max——推送腿每轮带整张 lastOpened，无条件覆盖的话旧设备
        // 每轮都把本机较新的「最近打开」拉回去（服务端那条腿同步改了 MAX）。
        const merged: Record<string, number> = { ...existing };
        for (const [novelId, openedAt] of Object.entries(data.progress.lastOpened)) {
          if ((Number(openedAt) || 0) > (Number(merged[novelId]) || 0)) merged[novelId] = Number(openedAt);
        }
        localStorage.setItem(userKeyFor("novel-reader-last-opened", username), JSON.stringify(merged));
      }
    } catch (e) { console.warn("[sync] 应用阅读进度失败:", e); }
  }

  // 有表没落住 ⇒ 抛出去：上层据此**扣住同步水位**（否则那几条这台永远不再拉，见上面注释）
  if (failedTables.length > 0) {
    throw new Error(`服务端下发的数据没落住：${failedTables.join("／")}`);
  }
}
