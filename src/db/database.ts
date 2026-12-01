import Dexie, { type Table } from "dexie";
import { ENGINES } from "@/rag/engines";

// ── Record interfaces ──

export interface NovelRecord {
  id: string;
  title: string;
  author?: string;
  fileName: string;
  fileFormat: "txt" | "epub";
  totalChars: number;
  /**
   * **那一次解析**切出几章（口径丁之后甲的形状比对用它认"同一份字节换了一种读法"）。
   * 可选是因为只有这一次改动之后写的行才有它，老行压根没这一格——那一格"不知道"不能当 0。
   * 它和书架卡片上那个月「共 N 章」不是一个意思：卡片那把是 `loadAllNovelMeta` **现数章节**，
   * 会跟着读者删章变；这一格冻在导入那一刻，专门用来跟上一次的读法对照。不进索引，不必升 Dexie 版本。
   */
  chapterCount?: number;
  createdAt: number;
  updatedAt: number;
  /** 原文内容的 sha256（口径 ㉜：书架上"同一本"只认它，不认文件名）。不进索引——只有云端那条链读写它 */
  contentHash?: string;
}

export interface ChapterRecord {
  id: string;
  novelId: string;
  index: number;
  title: string;
  /**
   * A5：正文**不在这张表上了**（v7 起）。IndexedDB 读一行就是整行字节，没有投影查询，
   * 所以只要正文还住在这一行，"只要目录"的读法就必然把整本书搬进内存
   * （实测 3000 章那档：白读 11.7MB、只输出 82KB）。正文住在 `chapterBodies`，按章 id 一对一。
   * 类型上直接拿掉这一格是刻意的：让编译器把还在读 `chapters` 行取正文的地方全报出来，
   * 不靠人眼 grep（漏一处的症状是"正文变空白"这种静默错）。
   */
  startOffset: number;
  /** 缺这格的旧行由 v7 迁移一次补成确定值；运行时不许再拿"正文长度"兜底（A5 破坏性第 7 条） */
  endOffset: number;
  deleted?: number;
}

/** A5：章节正文单独一张表，`id` 就是那一章的 `ChapterRecord.id` */
export interface ChapterBodyRecord {
  id: string;
  novelId: string;
  content: string;
}

export interface SummaryRecord {
  id: string;
  chapterId: string;
  chapterTitle: string;
  novelId: string;
  content: string;
  tokensUsed: number;
  createdAt: number;
  updatedAt: number;
  type: string;
  usedFallback?: boolean;
  /** 原文没送全（超出上下文预算被截断）。与 usedFallback 一样：缺字段＝不知道，别当"没截断" */
  truncated?: boolean;
  deleted?: number;
}

export interface SettingsRecord {
  key: string;
  value: unknown;
}

export interface NoteRecord {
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

export interface RAGCacheRecord {
  id: string;           // composite key: "${novelId}-${engine}"
  novelId: string;      // raw novel UUID
  engine: string;
  vectorsBuffer: ArrayBuffer;  // Float32Array 二进制数据
  chunks: { id: string; content: string; chapterIndex?: number }[];
  dim: number;
  chunkCount: number;   // chunk 数量
  createdAt: number;
  lastAccessed?: number;  // 最后访问时间（用于智能淘汰）
  accessCount?: number;   // 访问次数（用于智能淘汰）
  extraData?: string;     // JSON 序列化的附加数据（TF-IDF 存 idfMap）
}

/**
 * 被整叠换掉的那一份（三期口径甲，制作人 2026-10-10 深夜「按照甲」）。
 * 云上那一叠比本机这叠新 ⇒ 整叠换，但换掉的这份**不许静默没了**：留在这里，界面上读得到、能换回来。
 * `from` 说清这份是怎么没的：`cloud`＝被另一台那份换掉；`back`＝刚才手动换回来，被顶掉的是云上那一份。
 */
export interface SupersededStack {
  data: unknown;
  updatedAt: number;
  deleted?: number;
  /** 这台把它换掉的时刻（界面上那句"（那台写的时刻 …）"读的是 `updatedAt`，不是这一格） */
  replacedAt: number;
  from: "cloud" | "back";
}

export interface MapRecord {
  id: string;           // novelId
  novelId: string;
  data: unknown;        // MapData JSON
  createdAt: number;
  updatedAt: number;
  deleted?: number;
  superseded?: SupersededStack;
}

export interface GraphRecord {
  id: string;           // novelId
  novelId: string;
  data: unknown;        // GraphData JSON
  createdAt: number;
  updatedAt: number;
  deleted?: number;
  superseded?: SupersededStack;
}

/**
 * 还没传上云的那本原文（口径 ㉖-A「失败挂着、手动补发」）。
 *
 * **为什么要连字节一起存**：待传那一本可能在**下一次开机**才补发（人在外面用流量导入、
 * 回到 wifi 才点「补发」），而本机库存的是解析后的章节，不是他选的那个文件——
 * 只记账不存字节，"补发"这颗按钮在重新打开页面之后就是颗死的。
 * 存的是**用户选的那份原文本身**（txt 或 epub 的二进制），与 §4.2 上传到桶里的字节同一份，
 * 所以它的 `content_hash` 与对象路径永远对得上。
 */
export interface CloudPendingBlobRecord {
  /** 主键＝原文字节的 SHA-256（与 `cloud_books.content_hash` 同一只手算出来的） */
  hash: string;
  novelId: string;
  fileName: string;
  /**
   * 原文字节。存 `ArrayBuffer` 而不是 `Blob`：真浏览器两种都收，而**台架那一侧要能读回来**
   * ——jsdom/`fake-indexeddb` 还回来的 Blob 没有可用的 `arrayBuffer()`（坑 92 同族：
   * jsdom 的 `File`／`Blob` 装不住字节级判据），拿 `Blob` 存会让补发这一腿在单测里天生跑不通。
   */
  bytes: ArrayBuffer;
  savedAt: number;
}

// ── Shared database (settings + ragCache, not per-user) ──

class SharedDB extends Dexie {
  settings!: Table<SettingsRecord, string>;
  ragCache!: Table<RAGCacheRecord, string>;

  constructor() {
    super("ai-novel-reader-shared");
    this.version(1).stores({
      settings: "key",
      ragCache: "id, novelId, engine, createdAt",
    });
    // 添加 lastAccessed 和 accessCount 索引
    this.version(2).stores({
      settings: "key",
      ragCache: "id, novelId, engine, createdAt, lastAccessed, accessCount",
    });
    /**
     * v3（2026-12-01）：清掉**不再属于白名单**的 RAG 索引缓存。
     *
     * 起因：默认嵌入引擎从 `Xenova/bge-small-zh-v1.5`（512 维）换成 `Xenova/bge-base-zh-v1.5`（768 维）。
     * 引擎 id 变了 ⇒ 旧缓存行的 `id`（`${novelId}-${engine}`）再也不会被命中，但它们**仍占着
     * IndexedDB 配额**（一本 3000 章的书能有几十 MB），靠 LRU 淘汰要等到配额吃紧才轮到。
     * 这里在版本升级时一次性删掉，用户不必开设置页、也不必手动清缓存。
     *
     * 为什么放在 Dexie 升级而不是启动时扫一遍：升级**只跑一次、原子**，且不依赖任何界面路径。
     * 判据：`src/db/__tests__/shared-db-v3-ragcache.test.ts`。
     */
    this.version(3).stores({
      settings: "key",
      ragCache: "id, novelId, engine, createdAt, lastAccessed, accessCount",
    }).upgrade(async (tx) => {
      const valid = new Set(Object.keys(ENGINES));
      const table = tx.table("ragCache");
      const stale = await table.filter((r: RAGCacheRecord) => !valid.has(r.engine)).toArray();
      if (stale.length > 0) {
        await table.bulkDelete(stale.map((r: RAGCacheRecord) => r.id));
      }
    });
  }
}

// ── User database (novels, chapters, summaries, notes, maps per-user) ──

class UserDB extends Dexie {
  novels!: Table<NovelRecord, string>;
  chapters!: Table<ChapterRecord, string>;
  /** A5：章节正文（`id` 与 `chapters` 那一行同一个） */
  chapterBodies!: Table<ChapterBodyRecord, string>;
  summaries!: Table<SummaryRecord, string>;
  notes!: Table<NoteRecord, string>;
  maps!: Table<MapRecord, string>;
  graphs!: Table<GraphRecord, string>;
  cloudPendingBlobs!: Table<CloudPendingBlobRecord, string>;

  constructor(username: string) {
    super(`ai-novel-reader-${username}`);
    this.version(1).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
    });
    // 添加复合索引以优化查询性能
    this.version(2).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
    });
    // 添加 maps 表
    this.version(3).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted",
    });
    // 添加 graphs 表（人物图谱，按用户隔离）。
    // **不搬旧数据**：旧版存在 `sharedDB.settings["character-graph:<用户>"]` 的那一份不会被读出来
    // 写进这张表（这里没有 `upgrade()`），`loadGraph` 也只查这张表、没有回退（`repositories.ts`）
    // ⇒ 从"图谱还在 settings 里"那个版本直接升上来的存档读不到那份图谱。
    // 本仓库产出的存档不受影响（这张表自首个提交就在），所以这一格只把口径写成实话、不补迁移
    // （2026-10-15 审查 E8：原注释"从 sharedDB.settings 迁移至此"在代码里找不到对应动作）。
    this.version(4).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted",
      graphs: "id, novelId, updatedAt, deleted",
    });
    // 添加复合索引优化同步收集与 cleanupDeletedRecords 查询
    this.version(5).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      graphs: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
    });
    // 云端写腿（口径 ㉖-A）：还没传上云的那本原文。放在**按用户分的这个库**而不是 sharedDB.settings：
    // ① 那是几十 MB 的二进制，不是"设置"；② 删用户走 `deleteUserDB` 一整库消失，
    // 不会留下"上一个人的待传正文还躺在机器上"这种残留（与 `cloud-*` 那几枚钥匙同一口径）。
    this.version(6).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      graphs: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      cloudPendingBlobs: "hash, novelId, savedAt",
    });
    /**
     * A5（2026-10-22）：把正文从 `chapters` 那一行拆进新的 `chapterBodies`。
     *
     * 为什么一次做完、不分"先搬后摘"两阶段：只要正文还住在目录行里，"只要目录"的读法就仍然把整本书
     * 搬进内存（实测 3000 章那档白读 11.7MB、只输出 82KB），中间那个版本收益是零，等于让人白升一次。
     * 代价制作人已点头：**升到这一版之后装回旧版本，旧版读 `chapters` 就没有正文了**。
     *
     * 整个 upgrade 跑在 Dexie 的**一个事务**里：先只取主键清单，再按 500 一批读行、两张表一起落。
     * 中途抛错＝整事务回滚、库留在 v6 原样，重开从头再来，不会留下"目录在、正文没了"的半份真相；
     * 两张表都按同一个 id `bulkPut` ⇒ 重跑不造双份。
     * 顺手把缺 `endOffset` 的旧行补成确定值（那时正文还在手上，量得到）——运行时就不许再拿
     * `content.length` 兜底了（那是白读的第二个入口）。
     * 这里**不许**发云请求、不许读 localStorage：迁移在开库那一刻跑，外部失败会让整个库打不开。
     */
    this.version(7).stores({
      novels: "id, createdAt",
      chapters: "id, novelId, index",
      chapterBodies: "id, novelId",
      summaries: "id, novelId, chapterId, type, updatedAt, deleted, [novelId+chapterId+type], [novelId+type]",
      notes: "id, novelId, chapterId, source, createdAt, updatedAt, deleted",
      maps: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      graphs: "id, novelId, updatedAt, deleted, [deleted+updatedAt]",
      cloudPendingBlobs: "hash, novelId, savedAt",
    }).upgrade(async (tx) => {
      type LegacyChapterRow = ChapterRecord & { content?: string };
      const chapters = tx.table<LegacyChapterRow>("chapters");
      const bodies = tx.table<ChapterBodyRecord>("chapterBodies");
      const BATCH = 500;
      const flush = async (bodyBatch: ChapterBodyRecord[], rowBatch: LegacyChapterRow[]) => {
        // 覆盖回"不含 content 的整行"＝把那一格摘掉（Dexie 的 delete 只删整行）
        if (bodyBatch.length) await bodies.bulkPut(bodyBatch);
        if (rowBatch.length) await chapters.bulkPut(rowBatch);
      };
      // 先只取主键（轻），再按批 bulkGet：一次事务里不把整本书的正文同时握在手上
      const ids = await chapters.toCollection().primaryKeys();
      for (let i = 0; i < ids.length; i += BATCH) {
        const rows = (await chapters.bulkGet(ids.slice(i, i + BATCH))).filter((r): r is LegacyChapterRow => !!r);
        const bodyBatch: ChapterBodyRecord[] = [];
        const rowBatch: LegacyChapterRow[] = [];
        for (const row of rows) {
          const content = typeof row.content === "string" ? row.content : "";
          bodyBatch.push({ id: row.id, novelId: row.novelId, content });
          // **整行照抄再摘掉正文那一格**：迁移只该动"正文住在哪"这一件事。
          // 逐字段重建会把我没想到的老字段一起抹掉（那一格掉了没有任何报错，症状是"升级后某个界面空了"）。
          const stripped: LegacyChapterRow = { ...row };
          delete stripped.content;
          stripped.startOffset = row.startOffset ?? 0;
          stripped.endOffset = row.endOffset ?? content.length;
          rowBatch.push(stripped);
        }
        await flush(bodyBatch, rowBatch);
      }
    });
  }
}

// ── Exports ──

/** Shared database — settings and ragCache, always available */
export const sharedDB = new SharedDB();

/** Current user's database — set via setCurrentUser() after login */
let _userDB: UserDB | null = null;

/** Switch to a user's database */
export function setCurrentUser(username: string) {
  const dbName = `ai-novel-reader-${username}`;
  // 幂等：已是指定用户的数据库实例时直接复用，不重建、不关闭。
  // 修复：重新登录同一用户/重复初始化时，旧实例上正在进行的异步操作
  // （如 loadAllNovelMeta 书架加载）会被 close() 打断并抛 DatabaseClosedError，
  // 导致书架加载失败返回空列表（"刷新后书架消失"的根因之一）。
  if (_userDB && _userDB.name === dbName) return;
  const oldDB = _userDB;
  // 创建新数据库实例
  _userDB = new UserDB(username);
  // 关闭旧数据库（在新数据库准备好之后）
  if (oldDB) {
    try {
      oldDB.close();
    } catch (e) {
      console.debug("[database] 关闭旧数据库连接失败:", e instanceof Error ? e.message : e);
    }
  }
}

/** Get the current user's database. Auto-initializes from localStorage if needed. */
export function getUserDB(): UserDB {
  if (!_userDB) {
    const username = localStorage.getItem("sync-username");
    if (username) {
      setCurrentUser(username);
    } else {
      throw new Error("未登录，无法访问用户数据库");
    }
  }
  return _userDB!;
}

/**
 * Delete a user's entire database.
 *
 * `onBlocked` 不是"删失败了"：别的连接还开着这个库时，`deleteDatabase` 的请求会一直悬着，
 * 直到对方放手才真正删掉。静态 `Dexie.delete(name)` 拿不到实例也就听不到这一声，
 * 所以这里自己 new 一个：调用方要能把"在等"和"删完了"分开讲给用户听。
 */
export async function deleteUserDB(username: string, opts?: { onBlocked?: () => void }) {
  const dbName = `ai-novel-reader-${username}`;
  // Close the connection if this is the current user's database
  if (_userDB && _userDB.name === dbName) {
    _userDB.close();
    _userDB = null;
  }
  const db = new Dexie(dbName);
  if (opts?.onBlocked) db.on("blocked", opts.onBlocked);
  await db.delete();
}
