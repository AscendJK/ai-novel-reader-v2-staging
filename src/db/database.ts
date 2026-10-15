import Dexie, { type Table } from "dexie";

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
  content: string;
  startOffset: number;
  endOffset: number;
  deleted?: number;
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
  }
}

// ── User database (novels, chapters, summaries, notes, maps per-user) ──

class UserDB extends Dexie {
  novels!: Table<NovelRecord, string>;
  chapters!: Table<ChapterRecord, string>;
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

/** Delete a user's entire database */
export async function deleteUserDB(username: string) {
  const dbName = `ai-novel-reader-${username}`;
  // Close the connection if this is the current user's database
  if (_userDB && _userDB.name === dbName) {
    _userDB.close();
    _userDB = null;
  }
  await Dexie.delete(dbName);
}
