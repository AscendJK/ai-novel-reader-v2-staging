import { sharedDB, getUserDB, deleteUserDB } from "./database";
import type { Table } from "dexie";
import type { Novel, NovelMeta } from "@/parsers/types";
import type { SummaryItem } from "@/stores/summary-store";
import type { ChapterRecord, MapRecord, GraphRecord, SettingsRecord } from "./database";
import { useRAGStore } from "@/stores/rag-store";
import { clearCache } from "@/rag/index";
import { withQuotaRetry } from "@/lib/quota-guard";
import { userKey, userKeyFor, getCurrentUsername } from "@/lib/user-utils";
// 期末③甲之后口味也是按人一把键，删用户那一趟要按名带走（名单见 `deleteUserData` 第 6 步）
import { prefsUserKeys } from "@/lib/prefs";
// 只拿云端水位那一格（`cloud/marks.ts` 不 import 库，起不成循环依赖）
import { cloudCellMarks, CLOUD_CELL_MARK_KEY, dropCellMarks } from "@/cloud/marks";
import { PENDING_LEAVE_KEY } from "@/sync/pending-leave";
import { RETIRED_BOOKS_KEY } from "@/sync/retired-books";
import type { GraphData } from "@/hooks/useSummarizer";

export type { MapRecord, GraphRecord };

/**
 * 写入一本小说及其章节。
 *
 * 配额降级必须在事务**外**重试：withQuotaRetry 的降级链要 await
 * navigator.storage.estimate() 与动态 import（非 IDB 操作），在 Dexie 事务内
 * 一让这些微任务跑完事务就已自动提交，后续 bulkPut 只会拿到
 * TransactionInactiveError——真正的"配额不足"于是被替换成看不懂的次生错误。
 * 整体重跑是安全的：novels.put 按 id 覆盖、章节先按 novelId 删再批量写。
 */
export async function saveNovel(novel: Novel): Promise<void> {
  const db = getUserDB();
  try {
    await withQuotaRetry(() => writeNovelOnce(db, novel));
  } catch (e) {
    // 不能静默吞掉：导入路径（useFileParser）依赖抛错来中止后续的
    // 服务器上传与进书架，静默失败会让用户看到章节内容缺失的"幽灵书"
    console.error("saveNovel failed:", e);
    throw e;
  }
}

/**
 * A5：`ChapterRecord` 不再带正文（目录行读一行＝整行字节，正文住在这张表里就必然白读整本书）。
 * 对外的形状仍是"带正文的章节"，所以读法一律过 `bodiesByIds` 合一次；类型上留着 `content`
 * 是让下游（朗读／滚动／摘要／RAG）不必跟着改，只有**直接摸表**的地方要显式取正文。
 */
export type ChapterWithBody = ChapterRecord & { content: string };

/** 按章 id 批量取正文：一次 `bulkGet` 一批，缺的那格回空串（与旧的"未加载＝空"同一口径） */
async function bodiesByIds(db: ReturnType<typeof getUserDB>, ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const BATCH_SIZE = 500;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const rows = await db.chapterBodies.bulkGet(ids.slice(i, i + BATCH_SIZE));
    for (const r of rows) if (r) map.set(r.id, r.content);
  }
  return map;
}

/**
 * 一本书的全部正文（章 id → 文本）。给"要全文但必须保留目录行原有集合"的读法用
 * （如重传后端：它送的是表里那一套行，含软删章，不能换成 `loadNovel` 的过滤口径）。
 */
export async function loadChapterTexts(novelId: string): Promise<Map<string, string>> {
  const db = getUserDB();
  const ids = await db.chapters.where("novelId").equals(novelId).primaryKeys();
  return bodiesByIds(db, ids);
}

async function writeNovelOnce(db: ReturnType<typeof getUserDB>, novel: Novel): Promise<void> {
  await db.transaction("rw", db.novels, db.chapters, db.chapterBodies, async () => {
    await db.novels.put({
      id: novel.id,
      title: novel.title,
      author: novel.author,
      fileName: novel.fileName,
      fileFormat: novel.fileFormat,
      totalChars: novel.totalChars,
      chapterCount: novel.chapterCount,
      createdAt: novel.createdAt,
      updatedAt: novel.updatedAt,
      contentHash: novel.contentHash,
    });

    // **这一发是整本覆盖**：`novel.chapters` 里哪一章的 `content` 是空串，那一章的正文就会被抹掉
    // （拆表之前也是同一形状——旧写法同样按空串写行）。所以拿懒加载回来的 `Novel` 直接 saveNovel
    // 一直都会丢正文，拆表之后仍然会；要改哪一章就走 `loadChapter`＋整本重写那条路，别拿窗口糊回去。
    const chapterRecords = novel.chapters.map((ch) => ({
      id: ch.id,
      novelId: ch.novelId,
      index: ch.index,
      title: ch.title,
      startOffset: ch.startOffset,
      endOffset: ch.endOffset,
    }));
    const bodyRecords = novel.chapters.map((ch) => ({
      id: ch.id,
      novelId: novel.id,
      content: ch.content ?? "",
    }));

    await db.chapters.where("novelId").equals(novel.id).delete();
    await db.chapterBodies.where("novelId").equals(novel.id).delete();
    // 分批写入以防止 IndexedDB 事务超时（每批 500 条）
    const BATCH_SIZE = 500;
    for (let i = 0; i < chapterRecords.length; i += BATCH_SIZE) {
      await db.chapters.bulkPut(chapterRecords.slice(i, i + BATCH_SIZE));
      await db.chapterBodies.bulkPut(bodyRecords.slice(i, i + BATCH_SIZE));
    }
  });
}

/**
 * 只补 `contentHash` 那一格（口径 ㉜ 第 3 步）。
 *
 * 为什么不叫调用方用 `saveNovel`：那一只手要重写整本书的章节，而几十 MB 的正文
 * 在补发／取回这一刻根本没在手边；`update` 只碰那一行那一格，`novels` 里别的字段与 `chapters` 一个字都不动。
 * 返回 false 表示"这台机器上没有这一本"（本机删掉之后待传账还在，补发路上真会这样）。
 */
export async function setNovelContentHash(novelId: string, contentHash: string): Promise<boolean> {
  if (!novelId || !contentHash) return false;
  const db = getUserDB();
  try {
    const changed = await db.novels.update(novelId, { contentHash });
    return changed === 1;
  } catch (e) {
    console.error("setNovelContentHash failed:", e);
    return false;
  }
}

/**
 * 「这本是不是已经在书架上了」——按那份字节的指纹问（乙口径，制作人 2026-10-10
 * 原话「我不希望发生覆盖，书本已经存在了就跳过」）。
 *
 * 认两格，因为书架上有两个年代的行：`id`（口径丁之后新导的行，id 就是那枚指纹）与
 * `contentHash`（老行被书架上「指认原文件」那只手补过那一格的，id 仍是随机串）。
 * 只认前者会把补过指纹的老行认不出来，重导就真插出第二行；只认后者会让丁之后那些行漏在门外。
 *
 * 带回去的不止书名，还有**上一次解析留下的那把形状**（`totalChars` ＋ `chapterCount`）：甲口径（制作人
 * 「按你的推荐选甲」）要靠它分开工夫——同一枚指纹但这次读法不同（编码选错再导一次、或章节探测器换了切法），
 * 形状就对不上，那是"重读"不是"重复"，要写；两格都对得上才是重复，跳过。
 * 两格都只读**行上存着的那一把**（上一次导入写下的快照），不现数章节：现数的话一旦比快照小（读者删过一章）
 * 就会把"重导同一本"误判成"换种读法"，顺手把他刚删的那章静默放回来。
 * `chapterCount` 是 2026-10-10 格 1 才补进 `writeNovelOnce` 的，所以**老行压根没这一格** ⇒ 这里回 `null`
 * 而不是 0：调用方要把"这台不知道"和"那次切成 0 章"分清，拿 null 当 0 会让每一本老书重导一次就被重写一次。
 *
 * `contentHash` 没有索引（㉜ 第 3 步特意没升 Dexie 版本）⇒ 这里只能整表扫 `novels`：
 * 一个人名下几行，且**一格正文都不碰**——这一只手要的是"有没有"，不是内容。
 * 失败时往外抛：调用方（导入）要按"查不到＝没有"继续入库，宁可重复也不误拒，那个决定归它做，不在这里替它吞。
 */
export async function findShelfNovelByHash(contentHash: string): Promise<{
  id: string;
  title: string;
  fileName: string;
  totalChars: number;
  chapterCount: number | null;
} | null> {
  if (!contentHash) return null;
  const db = getUserDB();
  const rows = await db.novels.toArray();
  const hit = rows.find((r) => r.id === contentHash || r.contentHash === contentHash);
  if (!hit) return null;
  return {
    id: hit.id,
    title: hit.title,
    fileName: hit.fileName,
    totalChars: hit.totalChars,
    chapterCount: typeof hit.chapterCount === "number" ? hit.chapterCount : null,
  };
}

/**
 * 这本书第 `index` 章在本机叫什么 id（云端那份进度落回本机时要用）。
 *
 * 为什么云端不直接存 `chapterId`：那是导入那一刻现造的 UUID（`parsers/utils.ts:17-38`），
 * 同一本书在另一台设备上压根不是那串。所以云上只存**第几章**，回到本机再按索引查这一台的 id；
 * 查不到就是这一台的书没那么多章（换过文件／重导过），调用方要把它当"对不上"而不是当第 0 章。
 */
export async function getChapterIdAt(novelId: string, index: number): Promise<string | null> {
  if (!novelId || !Number.isInteger(index) || index < 0) return null;
  const db = getUserDB();
  try {
    const rows = await db.chapters.where("novelId").equals(novelId).toArray();
    const hit = rows.find((r) => r.index === index && !r.deleted);
    return hit?.id ?? null;
  } catch (e) {
    console.error("getChapterIdAt failed:", e);
    return null;
  }
}

export async function loadNovel(novelId: string, chapterIndex?: number, loadAllContent?: boolean): Promise<Novel | null> {
  const db = getUserDB();
  try {
    const record = await db.novels.get(novelId);
    if (!record) return null;

    const allChapterRecords = (await db.chapters.where("novelId").equals(novelId).sortBy("index"))
      .filter((ch) => !ch.deleted);
    const totalCount = allChapterRecords.length;

    // 确定需要加载内容的章节范围
    let chaptersToLoad = allChapterRecords;
    if (loadAllContent === false) {
      // 显式不要内容：加载全部标题，content 为空（用于只需章节目录的场景）
      chaptersToLoad = [];
    } else if (!loadAllContent && chapterIndex !== undefined && totalCount > 21) {
      // 懒加载：只加载当前章节及前后各10章的内容
      // 进度里记的"第几章"可能已经失效（章被删过／换过文件后再打开）。起点落在书尾之后
      // 时 `slice(start, end)` 是空数组——**整本书一段正文都不取**，界面停在空白章。
      // 钳进 [0, totalCount-1]：越界只影响从哪一段开始取，不再让整窗落空。
      const wanted = Number.isFinite(chapterIndex) ? Math.trunc(chapterIndex) : 0;
      const safeIndex = Math.min(Math.max(0, wanted), totalCount - 1);
      const start = Math.max(0, safeIndex - 10);
      const end = Math.min(totalCount, safeIndex + 11);
      chaptersToLoad = allChapterRecords.slice(start, end);
    }

    // 构建完整的章节目录（所有章节都有标题）。**只有窗口那几章去取正文**——
    // 拆表之前这里是 `ch.content` 直接读，那一发把整本书的正文都搬进了内存（A5 的病）。
    const loadedIds = new Set(chaptersToLoad.map(ch => ch.id));
    const bodies = await bodiesByIds(db, [...loadedIds]);
    const chapters = allChapterRecords.map((ch) => ({
      id: ch.id,
      novelId: ch.novelId,
      index: ch.index,
      title: ch.title,
      content: loadedIds.has(ch.id) ? (bodies.get(ch.id) ?? "") : "",  // 未加载的章节内容为空
      startOffset: ch.startOffset ?? 0,
      // 缺这格的旧行由 v7 迁移补成确定值；这里**不许**再拿正文长度兜底（那会把白读从另一条路带回来）
      endOffset: ch.endOffset ?? ch.startOffset ?? 0,
    }));

    return {
      id: record.id, title: record.title, author: record.author,
      fileName: record.fileName, fileFormat: record.fileFormat,
      totalChars: record.totalChars, chapterCount: totalCount,
      createdAt: record.createdAt, updatedAt: record.updatedAt,
      contentHash: record.contentHash,
      chapters,
    };
  } catch (e) {
    console.error("loadNovel failed:", e);
    return null;
  }
}

/** 加载指定章节（用于懒加载）。正文按这一章的 id 单独取，目录行本身不带它 */
export async function loadChapter(novelId: string, chapterIndex: number): Promise<ChapterWithBody | null> {
  const db = getUserDB();
  try {
    // Use index filter instead of loading all chapters
    const chapter = await db.chapters
      .where("novelId")
      .equals(novelId)
      .and((ch) => ch.index === chapterIndex && !ch.deleted)
      .first();
    if (!chapter) return null;
    const bodies = await bodiesByIds(db, [chapter.id]);
    return { ...chapter, content: bodies.get(chapter.id) ?? "" };
  } catch (e) {
    console.error("loadChapter failed:", e);
    return null;
  }
}

/** 批量加载章节（用于懒加载）：一次 bulkGet 拿这一窗口的正文，不许逐章一发 */
export async function loadChapters(novelId: string, startIndex: number, count: number): Promise<ChapterWithBody[]> {
  const db = getUserDB();
  try {
    // Use index filter instead of loading all chapters
    const rows = await db.chapters
      .where("novelId")
      .equals(novelId)
      .and((ch) => ch.index >= startIndex && ch.index < startIndex + count && !ch.deleted)
      .sortBy("index");
    const bodies = await bodiesByIds(db, rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, content: bodies.get(r.id) ?? "" }));
  } catch (e) {
    console.error("loadChapters failed:", e);
    return [];
  }
}

/** 判断错误是否为 Dexie 数据库已关闭错误 */
function isDatabaseClosedError(e: unknown): boolean {
  return !!(e && typeof e === "object" && (e as { name?: string }).name === "DatabaseClosedError");
}

export async function loadAllNovelMeta(): Promise<NovelMeta[]> {
  const db = getUserDB();
  try {
    const records = await db.novels.orderBy("createdAt").reverse().toArray();
    // 共享事务 + 并行查询：所有 count 在单个事务内并发执行，避免 N 次串行事务开销
    const countMap = new Map<string, number>();
    await db.transaction("r", db.chapters, async (tx) => {
      const counts = await Promise.all(
        // 过滤软删除，与 loadNovel 的 totalCount 口径保持一致，
        // 否则书架显示的章节数与打开书后的实际章节数不一致
        records.map((r) => tx.chapters.where("novelId").equals(r.id).filter((ch) => !ch.deleted).count())
      );
      records.forEach((r, i) => countMap.set(r.id, counts[i]));
    });
    return records.map((r) => ({
      id: r.id, title: r.title, author: r.author,
      fileName: r.fileName, fileFormat: r.fileFormat,
      totalChars: r.totalChars, chapterCount: countMap.get(r.id) || 0,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      contentHash: r.contentHash,
    }));
  } catch (e) {
    // 数据库被并发关闭（如切换用户/重新登录导致 setCurrentUser 关闭旧实例）：
    // 获取当前实例重试一次，避免书架加载失败返回空列表
    if (isDatabaseClosedError(e)) {
      const db2 = getUserDB();
      if (db2 !== db) return await loadAllNovelMeta();
    }
    console.error("loadAllNovelMeta failed:", e);
    return [];
  }
}

export async function loadAllNovels(): Promise<Novel[]> {
  const db = getUserDB();
  try {
    const records = await db.novels.orderBy("createdAt").reverse().toArray();
    // Load chapters per novel instead of all at once
    return await Promise.all(records.map(async (record) => {
      const chapterRecords = (await db.chapters
        .where("novelId")
        .equals(record.id)
        .sortBy("index")).filter((ch) => !ch.deleted);
      // 这一只是"整本都要正文"的读法（备份导出那类），所以按这本的章 id 一次取回正文
      const bodies = await bodiesByIds(db, chapterRecords.map((ch) => ch.id));
      return {
        id: record.id, title: record.title, author: record.author,
        fileName: record.fileName, fileFormat: record.fileFormat,
        totalChars: record.totalChars, chapterCount: chapterRecords.length,
        createdAt: record.createdAt, updatedAt: record.updatedAt,
        contentHash: record.contentHash,
        chapters: chapterRecords.map((ch) => ({
          id: ch.id, novelId: ch.novelId, index: ch.index,
          title: ch.title, content: bodies.get(ch.id) ?? "",
          startOffset: ch.startOffset ?? 0, endOffset: ch.endOffset ?? ch.startOffset ?? 0,
        })),
      };
    }));
  } catch (e) {
    // 数据库被并发关闭时重试一次（与 loadAllNovelMeta 相同的兜底）
    if (isDatabaseClosedError(e)) {
      const db2 = getUserDB();
      if (db2 !== db) return await loadAllNovels();
    }
    console.error("loadAllNovels failed:", e);
    return [];
  }
}

/**
 * 这台设备上还有没有别的本机用户留着这本（口径 ㊀-C 的那条红线）。
 * 读手与删用户那段共用同一只（`readUserNovelIds`），不另造一套按书名数的算法。
 *
 * 严重度要说准：别的用户**不是读不到书**——正文与那四样都在各自的用户库里；
 * 被清掉的只是设备级共享那份语义索引，后果是**下次问答／建库重算一遍嵌入**（花厂商额度＋慢）。
 * @returns 还留着这本的那个用户名；没人留 ⇒ null
 */
async function findOtherLocalUserKeepingNovel(novelId: string): Promise<string | null> {
  const me = localStorage.getItem("sync-username");
  for (const u of getLocalUsers()) {
    if (u === me) continue;
    const rows = await readUserNovelIds(`ai-novel-reader-${u}`);
    if (rows.some((r) => r.id === novelId)) return u;
  }
  return null;
}

/**
 * **书架退仓**（口径 ㊁，制作人 2026-10-12 午「我接受你的全部建议」；上游 ㊀ 那两条同一方向）：
 * 这本书在「这台 · 这个用户名下」的一切**当场物理消失**，不留作废章、不留收据、不留按书的水位。
 *
 * 三层各管一件事（设计 §1）：
 * - **本机这一层**（就是这一只手）：七张表按 `novelId` 物理删（`summaries` 一张表装四类：章节总结／全书总览／
 *   人物关系分析／剧情时间线，`summary-store.ts:12` ⇒ 一起走），加上按书的那几枚 localStorage 键。
 * - **设备共享那一层**（`sharedDB.ragCache`）：只有这台没有任何一个本机用户还留着这本才清。
 * - **账号那两处**（后端那张借书卡／云上那五格）：**这里不碰**，但**不是"留给对账"**——
 *   ㊁ 没有对账那一只手。它们由**调用这一只手的那一位**（`BookSelect.handleDelete`）在同一刻说出去：
 *   后端一发 `POST /leave`，云上按那一枚字节指纹摘那五格；送不到的那半句攥在待办账里，
 *   下一次同步补说（`src/sync/pending-leave.ts`）。删完之后"这台没有这本"这句话**永远不再由同步去猜**
 *   （旧 ㊀-C 那条比对腿已整条拆掉：`user_novels`／`cloud_data` 都没有设备那一维，
 *   拿"这台"当判据＝任何一台都能替整个账号退书，真云 18-退仓取回臂量到过）。
 */
/**
 * 本机硬删这一本：那七张按书键的表 + 按书记的水位 + 共享索引 + 几处 localStorage。
 *
 * **返回值＝本机那份到底删掉没有**（#363 审查 R2-1）：旧实现把整段吞进一个 `catch`，
 * 事务失败时既不抛也不报，调用方（`BookSelect` 那一手）于是照旧把卡片摘掉、回执照旧说
 * "摘掉 N 格"，而库里那几行一条没少（刷新后又回来）。**要说"删掉了"必须先拿到 `true`。**
 */
export async function deleteNovel(novelId: string): Promise<boolean> {
  // 入口就把"这本属于谁"钉住（R3-13）：库按这个身份取，下面顺手清 localStorage 的那几把键
  // 也按这个身份算。否则删除途中另一标签页换了身份，会变成"删甲的库、却去清乙的进度键"。
  const user = getCurrentUsername();
  const udb = getUserDB();
  try {
    // Dexie TS 重载最多支持 4 表参数，运行时支持更多，用类型断言绕过
    await (udb.transaction as (...args: unknown[]) => Promise<void>)("rw", udb.chapters, udb.chapterBodies, udb.summaries, udb.notes, udb.novels, udb.graphs, udb.maps, udb.cloudPendingBlobs, async () => {
      await udb.chapters.where("novelId").equals(novelId).delete();
      // A5：正文与目录行同生同死（漏这一发＝删掉的书还在机器上压着几十 MB，且 `storage-stats` 算它占用）
      await udb.chapterBodies.where("novelId").equals(novelId).delete();
      await udb.summaries.where("novelId").equals(novelId).delete();
      await udb.notes.where("novelId").equals(novelId).delete();
      await udb.graphs.where("novelId").equals(novelId).delete();
      await udb.maps.where("novelId").equals(novelId).delete();
      // 还没传上云的那本原文（几十 MB）：书架都没这本了，留着没人再读它
      await udb.cloudPendingBlobs.where("novelId").equals(novelId).delete();
      await udb.novels.delete(novelId);
    });
  } catch (e) {
    console.error("deleteNovel failed:", e);
    return false; // 那几行还在 ⇒ 调用方不许说"删掉了"
  }

  // 下面这些是**顺手清理**：上面那笔事务已经落地，它们失败不算删除失败（各自只留一行日志）
  try {
    // 四枚"这本这一类似乎已上云"的水位：按书记在本地的账，㊀-B 不留
    dropCellMarks(novelId);
    // 设备级共享索引：这台还有别人的书架在用就留着（上一条判据），没人用了才清
    const keeper = await findOtherLocalUserKeepingNovel(novelId);
    if (keeper) {
      console.log(`[retreat] 《${novelId.slice(0, 12)}… 的共享索引给本机用户〈${keeper}〉留着（他书架上还有这本）`);
    } else {
      const cacheEntries = await sharedDB.ragCache.where("novelId").equals(novelId).toArray();
      for (const entry of cacheEntries) {
        await sharedDB.ragCache.delete(entry.id);
        useRAGStore.getState().removeCachedKey(entry.id);
      }
      try {
        clearCache(novelId);
      } catch { /* ignore import errors */ }
    }

    try {
      // `user` 是入口钉住的那一个（R3-13），不在这里重读 sync-username
      const posKey = userKeyFor("novel-reader-positions", user);
      const stored = localStorage.getItem(posKey);
      if (stored) {
        const positions = JSON.parse(stored);
        delete positions[novelId];
        localStorage.setItem(posKey, JSON.stringify(positions));
      }
      const openedKey = userKeyFor("novel-reader-last-opened", user);
      const opened = localStorage.getItem(openedKey);
      if (opened) {
        const map = JSON.parse(opened);
        delete map[novelId];
        localStorage.setItem(openedKey, JSON.stringify(map));
      }
      // 清理 TTS 朗读断点（若指向被删小说）：隔离键（当前用户）+ 历史版本全局键
      try {
        for (const key of [userKeyFor("novel-reader-tts-position", user), "novel-reader-tts-position"]) {
          const ttsPosRaw = localStorage.getItem(key);
          if (!ttsPosRaw) continue;
          const ttsPos = JSON.parse(ttsPosRaw);
          if (ttsPos.novelId === novelId) localStorage.removeItem(key);
        }
      } catch { /* 忽略损坏数据 */ }
    } catch (e) { console.warn("[deleteNovel] cleanup error:", e); }
  } catch (e) {
    console.warn("[deleteNovel] 收尾清理失败（那几行已经删掉了，不算删除失败）:", e);
  }
  return true;
}

// 第八轮 P2：返回 boolean（与 saveMap/saveGraph 同一口径）——旧形状吞错只 console.error，
// 调用方把失败当成功：savedCount 照加、界面报成功、刷新即丢。
export async function saveSummary(summary: SummaryItem & { novelId: string }): Promise<boolean> {  try {
    await getUserDB().summaries.put({
      id: summary.id, novelId: summary.novelId,
      chapterId: summary.chapterId, chapterTitle: summary.chapterTitle,
      content: summary.content, tokensUsed: summary.tokensUsed,
      createdAt: summary.createdAt, updatedAt: summary.updatedAt, type: summary.type,
      usedFallback: summary.usedFallback, truncated: summary.truncated, deleted: summary.deleted,
    });
    return true;
  } catch (e) {
    console.error("saveSummary failed:", e);
    return false;
  }
}

/**
 * 第八轮 P2（制作人拍板④）：两标签并发总结同章——各自 uuid 落两条，云端各推一条、
 * 界面只显示一条。这里在 **IndexedDB 事务内**重查再写（同作用域事务跨标签由浏览器
 * 串行）：后到者复用先到者的 id，内容按 LWW 覆盖。不动 schema、不改 id 语义。
 * 返回 false＝写库失败（boolean 契约，同 saveSummary）。
 */
export async function saveSummaryDeduped(
  summary: { novelId: string; chapterId: string; type: SummaryItem["type"]; chapterTitle: string; content: string; tokensUsed?: number; usedFallback?: boolean; truncated?: boolean }
): Promise<boolean> {
  try {
    const db = getUserDB();
    await db.transaction("rw", db.summaries, async () => {
      const existing = await db.summaries
        .where({ novelId: summary.novelId, chapterId: summary.chapterId, type: summary.type })
        .first();
      await db.summaries.put({
        id: existing?.id || crypto.randomUUID(),
        novelId: summary.novelId,
        chapterId: summary.chapterId,
        chapterTitle: summary.chapterTitle,
        content: summary.content,
        tokensUsed: summary.tokensUsed ?? 0,
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: Date.now(),
        type: summary.type,
        usedFallback: summary.usedFallback,
        truncated: summary.truncated,
        deleted: 0,
      });
    });
    return true;
  } catch (e) {
    console.error("saveSummaryDeduped failed:", e);
    return false;
  }
}

export async function loadSummaries(novelId: string): Promise<(SummaryItem & { novelId: string })[]> {
  let db: ReturnType<typeof getUserDB> | undefined;
  try {
    db = getUserDB();
    const all = await db.summaries.where("novelId").equals(novelId).sortBy("createdAt");
    // SummaryRecord.type 是 string，运行时实际存储的是字面量联合类型值，安全断言
    return all.filter((s) => !s.deleted) as (SummaryItem & { novelId: string })[];
  } catch (e) {
    // 数据库被并发关闭时重试一次（与 loadAllNovelMeta:176-179 相同的兜底）。
    // 必须比实例而不是判真值：getUserDB() 永不返回假值，只写 `if (db2)` 的话
    // 拿回来还是同一个已关闭实例时会原地递归到 RangeError（round 3 R-78）
    if (isDatabaseClosedError(e)) {
      const db2 = getUserDB();
      if (db2 !== db) return await loadSummaries(novelId);
    }
    console.error("loadSummaries failed:", e);
    return [];
  }
}

export async function saveSetting(key: string, value: unknown): Promise<void> {
  try {
    await sharedDB.settings.put({ key, value });
  } catch (e) {
    console.error("saveSetting failed:", e);
  }
}

export async function loadSetting<T>(key: string): Promise<T | null> {
  try {
    const record = await sharedDB.settings.get(key);
    return record ? (record.value as T) : null;
  } catch (e) {
    console.error("loadSetting failed:", e);
    return null;
  }
}

// ── notes ───────────────────────────────────────────────────────────

export interface NoteItem {
  id: string;
  novelId: string;
  chapterId: string;
  chapterTitle: string;
  content: string;
  source: "user" | "ai";
  sourceLabel: string;
  createdAt: number;
  updatedAt: number;
  deleted?: number;
}

// 第八轮 P2：同 saveSummary——boolean 契约，失败不许吞成成功
export async function saveNote(note: NoteItem): Promise<boolean> {
  try { await getUserDB().notes.put({ ...note }); return true; }
  catch (e) { console.error("saveNote failed:", e); return false; }
}

export async function loadNotes(novelId: string): Promise<NoteItem[]> {
  try {
    const all = await getUserDB().notes.where("novelId").equals(novelId).reverse().sortBy("createdAt");
    return all.filter((n) => !n.deleted);
  }
  catch (e) { console.error("loadNotes failed:", e); return []; }
}

export async function loadAllNotes(): Promise<NoteItem[]> {
  try {
    const all = await getUserDB().notes.orderBy("createdAt").reverse().toArray();
    return all.filter((n) => !n.deleted);
  }
  catch (e) { console.error("loadAllNotes failed:", e); return []; }
}

export async function deleteNote(noteId: string): Promise<boolean> {
  // 第七轮 P3：失败如实说（回 false）——旧形状吞掉异常，界面乐观移除后用户以为删掉了，
  // 存储写满时刷新即「复活」；与 deleteMap/deleteGraph「失败必须如实说」的口径一致
  try {
    const db = getUserDB();
    const note = await db.notes.get(noteId);
    if (note) {
      await db.notes.put({ ...note, deleted: Date.now(), updatedAt: Date.now() });
    }
    return true;
  } catch (e) {
    console.error("deleteNote failed:", e);
    return false;
  }
}

/** Delete all notes for a given novel+chapter combination */
export async function deleteNotesByChapter(novelId: string, chapterId: string): Promise<void> {
  try {
    const db = getUserDB();
    const notes = await db.notes.where({ novelId, chapterId }).toArray();
    const now = Date.now();
    for (const n of notes) {
      if (!n.deleted) await db.notes.put({ ...n, deleted: now, updatedAt: now });
    }
  } catch (e) { console.error("deleteNotesByChapter failed:", e); }
}

// ── Maps ───────────────────────────────────────────────────────────

import type { MapData } from "@/agents/types";

/** 写那一格。返回成败：生成结果落不进本机时，调用方不许把"屏上有"当"存住了" */
export async function saveMap(novelId: string, data: MapData): Promise<boolean> {
  try {
    const db = getUserDB();
    const now = Date.now();
    const existing = await db.maps.get(novelId);
    await db.maps.put({
      id: novelId,
      novelId,
      data,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    return true;
  } catch (e) {
    console.error("saveMap failed:", e);
    return false;
  }
}

/** 清洗旧的/不规范的图谱数据，避免渲染时访问 undefined.length 崩溃 */
/**
 * 清洗图谱数据并**导出**（第七轮 P2）：DB 读路径与 SummaryPanel 的生成直通路径共用。
 * 除滤缺 id 节点外，group 缺省补「其他」——CharacterGraph 的 getColor(n.group) 对
 * undefined 调 .split 即崩（旧版本存量行与 AI 直通返回都会走到）。
 */
export function sanitizeGraphData(data: unknown): GraphData | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (!Array.isArray(d.nodes) || (d.nodes as unknown[]).length === 0) return null;
  // 过滤出含 id 的对象，并断言为 GraphData 的节点类型
  const nodes = (d.nodes as unknown[]).filter(
    (n): n is GraphData["nodes"][number] =>
      !!n && typeof n === "object" && typeof (n as { id?: unknown }).id === "string"
  );
  if (nodes.length === 0) return null;
  return {
    nodes: nodes.map((n) => (typeof (n as { group?: unknown }).group === "string" ? n : { ...n, group: "其他" })),
    edges: Array.isArray(d.edges) ? (d.edges as GraphData["edges"]) : [],
  };
}

/** 清洗旧的/不规范的地图数据，避免渲染时访问 undefined.length 崩溃 */
function sanitizeMapData(data: unknown): MapData | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  return {
    layers: Array.isArray(d.layers) ? (d.layers as MapData["layers"]) : [],
    places: Array.isArray(d.places) ? (d.places as MapData["places"]) : [],
    regions: Array.isArray(d.regions) ? (d.regions as MapData["regions"]) : [],
    forces: Array.isArray(d.forces) ? (d.forces as MapData["forces"]) : [],
  };
}

export async function loadMap(novelId: string): Promise<{ data: MapData | null; updatedAt?: number }> {
  try {
    const db = getUserDB();
    const record = await db.maps.get(novelId);
    if (record && !record.deleted) {
      const data = sanitizeMapData(record.data);
      return { data, updatedAt: record.updatedAt };
    }
    return { data: null };
  } catch (e) {
    console.error("loadMap failed:", e);
    return { data: null };
  }
}

/** 软删那一格。返回成败：吞掉异常会让调用方把"没删掉"报成"删掉了"（同 `deleteNovel` 那一刀） */
export async function deleteMap(novelId: string): Promise<boolean> {
  try {
    const db = getUserDB();
    const record = await db.maps.get(novelId);
    if (record) {
      await db.maps.put({ ...record, deleted: Date.now(), updatedAt: Date.now() });
    }
    return true;
  } catch (e) {
    console.error("deleteMap failed:", e);
    return false; // 那一行还在 ⇒ 调用方不许收掉它，也不许推云
  }
}

// ── Graphs (character graph, per-user) ──

/** 写那一格。返回成败，理由同 `saveMap` */
export async function saveGraph(novelId: string, data: GraphData): Promise<boolean> {
  try {
    const db = getUserDB();
    const now = Date.now();
    const existing = await db.graphs.get(novelId);
    await db.graphs.put({
      id: novelId,
      novelId,
      data,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    return true;
  } catch (e) {
    console.error("saveGraph failed:", e);
    return false;
  }
}

export async function loadGraph(novelId: string): Promise<{ data: GraphData | null; updatedAt?: number }> {
  try {
    const db = getUserDB();
    const record = await db.graphs.get(novelId);
    if (record && !record.deleted) {
      const data = sanitizeGraphData(record.data);
      return { data, updatedAt: record.updatedAt };
    }
    return { data: null };
  } catch (e) {
    console.error("loadGraph failed:", e);
    return { data: null };
  }
}

/** 软删那一格。返回成败，理由同 `deleteMap` */
export async function deleteGraph(novelId: string): Promise<boolean> {
  try {
    const db = getUserDB();
    const record = await db.graphs.get(novelId);
    if (record) {
      await db.graphs.put({ ...record, deleted: Date.now(), updatedAt: Date.now() });
    }
    return true;
  } catch (e) {
    console.error("deleteGraph failed:", e);
    return false;
  }
}

// ── Garbage collection for soft-deleted records ──

const GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const GC_BATCH_SIZE = 100; // 每批删除条数（防止大库一次性全量加载阻塞主线程）

/** 让出主线程（微任务 + 宏任务），避免 GC 长任务卡顿 UI */
function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 读取最近一次成功同步的 gather 起点（本地时钟，由 sync-client 写入）。
 * tombstone 的 deleted 时间戳一旦超过 GC 年龄，若其 updatedAt 晚于该值，
 * 说明删除操作还没推送成功——物理删除会让删除语义永久丢失（重新上线后
 * gather 查不到这条 tombstone，服务器与其他设备上的记录无法被删除）。
 */
function getLastPushTime(): number {
  try {
    return parseInt(localStorage.getItem(userKey("novel-reader-last-push-time")) || "0", 10) || 0;
  } catch { return 0; }
}

/**
 * 分批收集过期软删除记录（游标流式，不一次性加载全表）。
 * @param syncedBefore 传入 lastPushTime 时额外要求 updatedAt < syncedBefore
 *   （仅用于参与同步的 summaries/notes/graphs/maps）；未同步的 tombstone
 *   保留到推送成功后的下一轮 GC。updatedAt 缺失的记录同样保留——增量同步
 *   用 where("updatedAt") 查询，缺失字段从未被收集推送过。
 *   chapters 不参与同步（无 updatedAt 字段），不做此校验。
 * @param cloudMarkOf 云端（二期笔记／摘要＋三期地图／图谱）那一朵云的水位：**两个副本都得见过这条删除才许物理抹**。
 *   四张参与云端的表都传；`chapters` 没接云端，不传。
 *   水位 `undefined`＝这本这一类**从没成功上过云** ⇒ 云端可能有这份副本（只是这台不知道），
 *   墓碑不清——这是 GC 复活窗的堵法（第三轮审查实锤）：云关 30 天后开云第一次取回，
 *   云上那格还活着，墓碑先被抹掉＝删掉的记录在这台复活。旧判据"undefined 按老规矩走"
 *   正是地图/图谱三期点名修掉、笔记/摘要二期漏铺的那一格。
 *   代价＝从没上过云的书墓碑常驻本机（一条几十字节，可接受）。
 *   墓碑自证不适用的情况（整本书连 novels 行都没了）由 R-17 分支当场清，不受此限。
 */
async function collectExpired<T extends { id: string; deleted?: number; updatedAt?: number }>(
  table: Table<T, string>,
  cutoff: number,
  syncedBefore?: number,
  cloudMarkOf?: (rec: T) => number | undefined,
): Promise<T[]> {
  const expired: T[] = [];
  await table.each((rec) => {
    if (!rec.deleted || rec.deleted >= cutoff) return;
    if (syncedBefore !== undefined) {
      if (typeof rec.updatedAt !== "number") return;
      if (rec.updatedAt >= syncedBefore) return;
    }
    if (cloudMarkOf) {
      const mark = cloudMarkOf(rec);
      // 水位 undefined＝这台不知道云端有没有副本 ⇒ 保守保留（防复活）
      // 水位 0＝这本书没有指纹，结构上不可能上过云 ⇒ 云检查跳过（按后端水位那半判）
      // 有水位才按"两副本都见过"判（云水位比墓碑新 ⇒ 云已带上这次删除 ⇒ 可清）
      if (mark === undefined) return;
      if (mark > 0 && typeof rec.updatedAt === "number" && rec.updatedAt >= mark) return;
    }
    expired.push(rec);
  });
  return expired;
}

export async function cleanupDeletedRecords() {
  // 多标签页互斥：同一浏览器多个标签页同时 GC 可能重复删除（有事务保护但浪费）
  // navigator.locks 不可用（旧浏览器）时退化为直接执行
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    try {
      await navigator.locks.request("novel-reader-gc", { ifAvailable: true }, async (lock) => {
        if (!lock) return; // 其他标签页正在 GC，本页跳过
        await doCleanupDeletedRecords();
      });
      return;
    } catch { /* 锁不可用时退化为直接执行 */ }
  }
  await doCleanupDeletedRecords();
}

async function doCleanupDeletedRecords() {
  let db;
  try {
    db = getUserDB();
  } catch { return; } // 未登录时无用户库，跳过
  const cutoff = Date.now() - GC_MAX_AGE_MS;
  const lastPushTime = getLastPushTime();
  // 云端水位：一次读整份，逐条按 (类, 这本) 查（`cloud/marks.ts` 在推／取成功时盖章）。
  // 四枚都挂：notes／summaries 是二期，maps／graphs 是三期——**接上云端的那一刻起就必须挂**，
  // 否则有这个现场：这台删掉地图、云开关关着三十天 → 墓碑被 GC 物理抹掉 → 之后开云第一次取回，
  // 云上那格还活着 ⇒ **删掉的地图在这台复活**（制作人拍二期形状时点名的就是这一格，换了类不换病）。
  // 水位 undefined（这本书有指纹、但这一类从没成功上过云）＝"这台不知道云端有没有副本"
  // ⇒ 保守保留（GC 复活窗修复 2e3019c）；**这本书连指纹都没有** ⇒ 结构上不可能上过云
  // ⇒ 水位按 0（确认无副本）处理，照老规矩清——没有这条赦免，纯后端用户的墓碑全部永留
  //（对抗复审第四轮实锤的全局 GC 退化）。
  const cloudMarks = cloudCellMarks();
  // 每本的指纹（GC 复活窗修复的赦免分支用）：墓碑所属的书**没有指纹** ⇒ 结构上不可能上过云
  //（云推手第一步就是 no_hash 跳过，cell.ts:249-250）⇒ 云端不可能有副本，墓碑照老规矩清——
  // 没有这一赦免，纯后端用户（永远不配云）的墓碑会全部永留（对抗复审第四轮实锤：全局 GC 退化）。
  const hashByNovel = new Map<string, string | undefined>(
    (await db.novels.toArray()).map((n) => [n.id, n.contentHash ?? undefined]),
  );
  const cloudNoteMark = (rec: { novelId: string }) => {
    if (!hashByNovel.get(rec.novelId)) return 0; // 0＝"确认无云副本"，可清
    return cloudMarks.notes?.[rec.novelId];
  };
  const cloudSummaryMark = (rec: { novelId: string }) => {
    if (!hashByNovel.get(rec.novelId)) return 0;
    return cloudMarks.summaries?.[rec.novelId];
  };
  const cloudGraphMark = (rec: { novelId: string }) => {
    if (!hashByNovel.get(rec.novelId)) return 0;
    return cloudMarks.graphs?.[rec.novelId];
  };
  const cloudMapMark = (rec: { novelId: string }) => {
    if (!hashByNovel.get(rec.novelId)) return 0;
    return cloudMarks.maps?.[rec.novelId];
  };
  try {
    // 分批收集（游标流式，不一次性加载全表到内存）
    // 其余四表要求 tombstone 已推送（updatedAt < lastPushTime）才物理删除；
    // chapters 不参与同步、无水位语义，按年龄清理，但"所属 novels 行已删除"
    // 的墓碑必须保留标记（见下方 R-17 分支）
    const [oldChapters, oldSummaries, oldNotes, oldGraphs, oldMaps] = await Promise.all([
      collectExpired(db.chapters, cutoff),
      collectExpired(db.summaries, cutoff, lastPushTime, cloudSummaryMark),
      collectExpired(db.notes, cutoff, lastPushTime, cloudNoteMark),
      collectExpired(db.graphs, cutoff, lastPushTime, cloudGraphMark),
      collectExpired(db.maps, cutoff, lastPushTime, cloudMapMark),
    ]);
    let cCount = 0, sCount = 0, nCount = 0, gCount = 0, mCount = 0;

    // 分批删除，每批之间让出主线程
    const deleteInBatches = async <T extends { id: string }>(records: T[], table: Table<T, string>): Promise<number> => {
      let count = 0;
      for (let i = 0; i < records.length; i += GC_BATCH_SIZE) {
        const batch = records.slice(i, i + GC_BATCH_SIZE);
        await table.bulkDelete(batch.map((r) => r.id));
        count += batch.length;
        await yieldToMainThread();
      }
      return count;
    };

    // 口径 ㊀-B：书名行已经没了 ⇒ 那些作废章**不是"某一条删除"的凭据**，是历代退仓压箱底的收据。
    // 它们在两条上行腿上永远推不出去（`pushNovelCell`／`pushNovelStack` 都先按 `novels` 行取指纹，
    // 取不到就 `skipped:no_hash`），而"别再把它下载回来"那半句今天也不靠本机历史——㊁ 里没有对账那一只手，
    // 挡它的是**删除那一刻送出去的那发 `leave`**（后端不再把那本列成我的借书）＋没送到时攥着的那本待办账。
    // 既不传播任何东西、又不再有闸的作用 ⇒ 当场物理抹，不看年龄也不看双水位。
    // **反面那一半由判据 R3 第二条钉着：书还在书架上的条目级墓碑一律不动。**
    const existingNovelIds = new Set(await db.novels.toCollection().primaryKeys());
    const deleteIdsInBatches = async (ids: string[], table: Table<{ id: string }, string>): Promise<number> => {
      let count = 0;
      for (let i = 0; i < ids.length; i += GC_BATCH_SIZE) {
        const batch = ids.slice(i, i + GC_BATCH_SIZE);
        await table.bulkDelete(batch);
        count += batch.length;
        await yieldToMainThread();
      }
      return count;
    };
    let orphanCount = 0;
    const tombstoneTables = [db.chapters, db.summaries, db.notes, db.graphs, db.maps] as unknown as
      Array<Table<{ id: string; novelId: string; deleted?: number }, string>>;
    for (let ti = 0; ti < tombstoneTables.length; ti++) {
      const table = tombstoneTables[ti];
      const ids: string[] = [];
      await table.each((rec) => {
        if (!rec.deleted || existingNovelIds.has(rec.novelId)) return;
        ids.push(rec.id);
      });
      orphanCount += await deleteIdsInBatches(ids, table as unknown as Table<{ id: string }, string>);
      // A5：`tombstoneTables[0]` 就是 `chapters`。目录行被物理抹掉的那些章，正文不许留下
      //（留着＝每删一本书永久漏几十 MB，而且 `storage-stats` 还会把它算成本机占用）。
      if (ti === 0 && ids.length) {
        await deleteIdsInBatches(ids, db.chapterBodies as unknown as Table<{ id: string }, string>);
      }
    }

    const deletableChapters: typeof oldChapters = oldChapters.filter((c) => existingNovelIds.has(c.novelId));

    cCount = await deleteInBatches(deletableChapters, db.chapters);
    if (deletableChapters.length) {
      await deleteIdsInBatches(deletableChapters.map((c) => c.id), db.chapterBodies as unknown as Table<{ id: string }, string>);
    }
    sCount = await deleteInBatches(oldSummaries, db.summaries);
    nCount = await deleteInBatches(oldNotes, db.notes);
    gCount = await deleteInBatches(oldGraphs, db.graphs);
    mCount = await deleteInBatches(oldMaps, db.maps);
    if (cCount || sCount || nCount || gCount || mCount || orphanCount) {
      console.log(`[gc] cleaned ${cCount} chapters, ${sCount} summaries, ${nCount} notes, ${gCount} graphs, ${mCount} maps`
        + (orphanCount ? `；另有 ${orphanCount} 行属于已退仓的那本书（书名行已不存在），当场物理抹掉，不再等 30 天` : ""));
    }
  } catch (e) { console.error("[gc] cleanupDeletedRecords failed:", e); }
}

// ── Local user management ──

const LOCAL_USERS_KEY = "novel-reader-local-users";

/** Get all usernames that have been used on this device */
export function getLocalUsers(): string[] {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_USERS_KEY) || "[]");
  } catch (e) {
    console.debug("[repositories] 读取本地用户列表失败:", e instanceof Error ? e.message : e);
    return [];
  }
}

/** Add a username to the local users list */
export function addLocalUser(username: string) {
  const users = getLocalUsers();
  if (!users.includes(username)) {
    users.push(username);
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(users));
  }
}

/** Remove a username from the local users list */
export function removeLocalUser(username: string) {
  const users = getLocalUsers().filter((u) => u !== username);
  localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(users));
}

/**
 * 读取某用户库中的全部小说记录（id）。
 * 注意：indexedDB.open 对不存在的库会静默创建一个空库（无任何 objectStore），
 * 随后的事务必然失败且留下孤儿空库——检测到空库立即 deleteDatabase 清理，
 * 并按"无小说"处理。任何错误都 resolve 空数组而不 reject（删除用户数据的
 * 流程不应因此中断）。
 */
function readUserNovelIds(dbName: string): Promise<{ id: string }[]> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("novels")) {
          db.close();
          try { indexedDB.deleteDatabase(dbName); } catch { /* 忽略 */ }
          resolve([]);
          return;
        }
        try {
          const tx = db.transaction("novels", "readonly");
          const store = tx.objectStore("novels");
          const getAll = store.getAll();
          getAll.onsuccess = () => { resolve(getAll.result || []); db.close(); };
          getAll.onerror = () => { resolve([]); db.close(); };
        } catch {
          try { db.close(); } catch { /* 忽略 */ }
          resolve([]);
        }
      };
      req.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}

/** 共享库里跟这个用户绑定的钥匙（云端会话令牌／API Key／云端配置／待传账） */
function userSecretKeys(username: string): string[] {
  return [
    `api-providers:${username}`,
    `api-active-provider:${username}`,
    `cloud-config:${username}`,
    `cloud-auth:${username}`,
    `cloud-pending:${username}`,
    // 第七轮 P2：登出态写入落在 `_anonymous` 兜底格（api-store 的 userKeys 兜底）——
    // 这几行带着 API key 而旧形状里任何清理路径都够不着（这里只删按人精确键），
    // 谁删用户都带不走＝钥匙永驻本机。删账顺手扫掉无主钥匙：它们不属于任何现存用户。
    `api-providers:_anonymous`,
    `api-active-provider:_anonymous`,
    `cloud-config:_anonymous`,
    `cloud-auth:_anonymous`,
    `cloud-pending:_anonymous`,
  ];
}

/** 钥匙清理失败时的回滚：按快照原样写回（回填失败只警告，不再抛第二条把原因盖掉） */
async function restoreSettings(rows: SettingsRecord[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    await sharedDB.settings.bulkPut(rows);
  } catch (e) {
    console.warn("[deleteUserData] 回填云钥匙失败:", e);
  }
}

/** Delete a user's entire database and remove from local users list */
export async function deleteUserData(username: string, hooks?: { onBlocked?: () => void }) {
  // 1. 删除前先获取用户的 novelId 列表（读失败不拦：只影响下面 RAG 缓存清得准不准）
  const deletedUserNovelIds: string[] = [];
  try {
    const dbName = `ai-novel-reader-${username}`;
    const novels = await readUserNovelIds(dbName);
    for (const novel of novels) {
      if (novel.id) deletedUserNovelIds.push(novel.id);
    }
  } catch (e) { console.warn("[deleteUserData] 读取待删小说列表失败:", e); }

  // 2. 并行收集其他本地用户的 novelId，用于判断哪些 RAG 缓存可以安全删除
  const otherUsersNovelIds = new Set<string>();
  const otherUsers = getLocalUsers().filter((u) => u !== username);
  const otherNovelIdArrays = await Promise.all(
    otherUsers.map(async (u) => (await readUserNovelIds(`ai-novel-reader-${u}`)).map((n) => n.id))
  );
  for (const ids of otherNovelIdArrays) {
    for (const id of ids) otherUsersNovelIds.add(id);
  }

  // 3. 钥匙优先（他 10-22 拍丙）：先拍快照再删；删不掉就按快照放回并抛。
  //    走到这里之前用户库/名单/进度键/地图留手全都没动 ⇒ 失败＝什么都没发生，用户能再点一次。
  //    旧顺序把这一步放在删库之后、且把错误吞成一条 warn：正文库没了、名字摘了，云令牌与
  //    API Key 却留给下一个同名登录的人，而用户再没有重试入口。
  const secretKeys = userSecretKeys(username);
  const secretSnapshot = (await Promise.all(secretKeys.map((key) => sharedDB.settings.get(key))))
    .filter((row): row is SettingsRecord => !!row);
  try {
    // 逐把删（不用 Promise.all）：失败时要保证"已经删掉的那几把"都落定了，回填才不会被晚到的删除打穿
    for (const key of secretKeys) await sharedDB.settings.delete(key);
  } catch (e) {
    await restoreSettings(secretSnapshot);
    throw new Error(`云钥匙没清掉（${e instanceof Error ? e.message : String(e)}）`, { cause: e });
  }

  // 4. 删除用户专属 IndexedDB 数据库。失败 → 钥匙按快照放回，再抛（不留"数据还在、钥匙没了"的半截）
  try {
    await deleteUserDB(username, hooks);
  } catch (e) {
    await restoreSettings(secretSnapshot);
    throw e;
  }

  // 5. 删用户独占的 RAG 缓存（纯空间，失败不拦路）
  try {
    const allCacheEntries = await sharedDB.ragCache.toArray();
    for (const entry of allCacheEntries) {
      if (deletedUserNovelIds.includes(entry.novelId) && !otherUsersNovelIds.has(entry.novelId)) {
        await sharedDB.ragCache.delete(entry.id);
      }
    }
  } catch (e) { console.warn("[deleteUserData] 删除 RAG 缓存失败:", e); }

  // 6. 删除用户专属 localStorage 数据（含地图留手：纯派生缓存，放在库删成功之后）
  for (const id of deletedUserNovelIds) localStorage.removeItem(`map-data-${id}`);
  const userKeys = [
    `novel-reader-positions:${username}`,
    `novel-reader-last-opened:${username}`,
    `novel-reader-last-sync-time:${username}`,
    `novel-reader-last-push-time:${username}`, // GC 同步水位（sync-client 写入）
    `${CLOUD_CELL_MARK_KEY}:${username}`, // 二期云端水位（cloud/marks.ts 写入）——留着＝下一个人拿上一台的账判"已上云"
    `novel-reader-tts-position:${username}`, // TTS 朗读断点（按用户隔离）
    // 退书待办账（`src/sync/pending-leave.ts` 写入）：留着＝下一个用同名登录的人一同步就
    // 替他这个账号把后端那六张表硬删（R3-12）。键名从那边导出，不在这里再抄一遍字面量
    `${PENDING_LEAVE_KEY}:${username}`,
    // 「这台退过哪几本」（`src/sync/retired-books.ts` 写入，R4-5）：留着＝下一个用同名登录的人
    // 一同步就替上一台把这几本**跳过**（他明明没退过），而那一头服务器还认为 joined
    `${RETIRED_BOOKS_KEY}:${username}`,
    // H7（2026-10-15 夜）那两枚：**「服务器名单里见过这本」**与**「架上有、服务器上没有」的读数**。
    // 留着＝下一个用同名登录的人一同步就把上一台的"见过"当自己的（该问的确认框不弹／该自动补的反而去问）。
    // 键名照写不 import：`sync/seen-on-server.ts` 与 `sync/server-missing.ts` 都 import 库层，import 它们会起循环依赖。
    `novel-reader-seen-on-server:${username}`,
    `novel-reader-missing-on-server:${username}`,
    // H9 那两枚（`src/sync/sync-client.ts` 的 fullRescanKey/lastFullRescanKey 写入）：留着＝
    // 下一个用同名登录的人一开机就退回全量重扫一遍（半格：登录本身会把水位清 0，后果轻，
    // 但「这个人名下的一切当场消失」的账本契约不该有例外——第七轮 P3 键账本族）。
    `novel-reader-need-full-rescan:${username}`,
    `novel-reader-last-full-rescan:${username}`,
    // 历史全局键（旧版本写、现已按人分键）：裸键 `novel-reader-tts-position` 会被
    // useAudioPlayer 的兜底读捡起来跨用户恢复段落号；裸 `map-data-<novelId>` 已无写者，
    // 这里顺手清掉残页（第七轮 P3 键账本族）。
    "novel-reader-tts-position",
    ...deletedUserNovelIds.map((id) => `map-data-${id}`),
    // E4 那张「掉线期间改的那几格还没上云」的待补推账（`src/cloud/unsent.ts` 的 `UNSENT_KEY` 写入）：
    // 留着＝下一个用同名登录的人一开机就替他往那几格推一份内容。键名字面量照写不 import，
    // 是这份文件顶上那条规矩（`cloud/unsent.ts` import 库层，import 它会起循环依赖）；
    // 两边不许各改一半——`cloud-unsent.test.ts` 有一条静态判据钉着这两处是同一枚字面量。
    `novel-reader-cloud-unsent:${username}`,
    // 期末③甲之后口味也是**按人一把键**（十二格＋本机那把钟＋被换掉那套的留手）：
    // 名单漏一格的后果与进度键漏掉一样——下一个用同名登录的人直接继承上一个的字号与朗读参数
    ...prefsUserKeys(username),
  ];
  for (const key of userKeys) {
    localStorage.removeItem(key);
  }

  // 6b. R6E-6：旧版图谱（v4 之前）住在 `sharedDB.settings["character-graph:<用户>"]`——
  // 迁移注释（database.ts）明写那一行还在、只是不再被读。删用户的契约是"这个人名下的
  // 一切当场物理消失"，这行 AI 生成的图谱 JSON（可达几十 KB）不能当死残留留在盘上；
  // 同名登录的下一个人也不该继承它。
  await sharedDB.settings.delete(`character-graph:${username}`).catch((e) => {
    console.warn("[deleteUserData] 清理旧版图谱行失败:", e);
  });

  // 7. 从本地用户列表移除
  removeLocalUser(username);
}

/**
 * 改名时把 sharedDB 里按用户名分键的 API 配置搬过去，与 deleteUserData 的第 3 步成对。
 *
 * 只列白名单不做后缀扫描：用户名允许出现 ":"，`key.endsWith(":" + user)` 会把
 * "api-providers:甲:乙" 这类键错认成用户"乙"的。这两只键也正好是应用自己按名写的，
 * 同步下来的其他设置重新同步就能拿回来，而 API 配置永不上服务器——落下就取不回来。
 *
 * 目标键已存在时保留目标、来源原样留着：改名撞进一个已有用户是可能的，
 * 静默覆盖等于毁掉一边，宁可留一份看得见的残留。
 */
export async function renameUserScopedSettings(oldUsername: string, newUsername: string): Promise<number> {
  const prefixes = ["api-providers:", "api-active-provider:", "cloud-config:", "cloud-auth:", "cloud-pending:"];
  let moved = 0;
  for (const prefix of prefixes) {
    const from = prefix + oldUsername;
    const to = prefix + newUsername;
    const [source, target] = await Promise.all([sharedDB.settings.get(from), sharedDB.settings.get(to)]);
    if (!source) continue;
    if (target) {
      console.warn(`[repositories] ${to} 已有配置，改名不覆盖（${from} 原样保留，请手动处理）`);
      continue;
    }
    await sharedDB.settings.put({ key: to, value: source.value });
    await sharedDB.settings.delete(from);
    moved++;
  }
  return moved;
}
