import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { dataPath, resolveDataDir } from "./lib/data-paths.mjs";
import { VALID_ENGINES } from "./lib/engine-config.js";

// 支持通过环境变量覆盖 DB 路径（测试时可用 ":memory:" 避免污染生产库）
const DB_PATH = process.env.NOVEL_READER_DB_PATH || dataPath("novels.db");
export { DB_PATH };

// Ensure data directory exists
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
export { db };

// 内部键：active_device 仅服务端用于单设备在线判定——不随同步下发（gatherSyncData 的
// 读取侧）、也不许从 push 写入（sync-handler mergeAndSave 的写入侧）。两边共用这一份，
// 别再各写一套（第六轮 R6F-2：写入侧原先只挡 isSensitiveKey，手写载荷能改写在线判定）。
const INTERNAL_SYNC_KEYS = new Set(["active_device", "active_device_at"]);
export { INTERNAL_SYNC_KEYS };

// ── Schema ──────────────────────────────────────────────────

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS novels (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT,
    file_name TEXT,
    file_format TEXT DEFAULT 'txt',
    total_chars INTEGER DEFAULT 0,
    chapter_count INTEGER DEFAULT 0,
    content_hash TEXT,
    created_at INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL,
    index_num INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    start_offset INTEGER DEFAULT 0,
    end_offset INTEGER DEFAULT 0,
    FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_chapters_novel ON chapters(novel_id, index_num);

  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    created_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS user_novels (
    username TEXT NOT NULL,
    novel_id TEXT NOT NULL,
    added_at INTEGER DEFAULT 0,
    -- 账号级删除墓碑（第八轮 P1）：leave 不再删行而是落 left_at——
    -- 没有它，另一台"本机还有副本"的设备见 joined=false 就自动 join，把删除撤销掉
    left_at INTEGER,
    PRIMARY KEY (username, novel_id),
    FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS reading_progress (
    username TEXT NOT NULL,
    novel_id TEXT NOT NULL,
    chapter_id TEXT,
    chapter_index INTEGER DEFAULT 0,
    last_opened INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (username, novel_id)
  );

  CREATE TABLE IF NOT EXISTS summaries (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL,
    chapter_id TEXT,
    chapter_title TEXT,
    username TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    tokens_used INTEGER DEFAULT 0,
    created_at INTEGER,
    type TEXT DEFAULT 'chapter'
  );
  CREATE INDEX IF NOT EXISTS idx_summaries_novel_user ON summaries(novel_id, username, type);

  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL,
    chapter_id TEXT,
    chapter_title TEXT,
    username TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    source TEXT DEFAULT 'user',
    source_label TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_notes_novel_user ON notes(novel_id, username, chapter_id);

  CREATE TABLE IF NOT EXISTS user_settings (
    username TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT,
    PRIMARY KEY (username, key)
  );

  CREATE TABLE IF NOT EXISTS rag_indices (
    novel_id TEXT NOT NULL,
    -- 默认值只对"新建库且插入时不带 engine"的行生效；真正的白名单在 lib/engine-config.js。
    -- 2026-12-01 默认引擎升级到 base（768 维），这里跟着改，免得新建库里躺一个已退役的默认值。
    engine TEXT NOT NULL DEFAULT 'Xenova/bge-base-zh-v1.5',
    status TEXT NOT NULL DEFAULT 'none',
    chunks_json TEXT NOT NULL DEFAULT '[]',
    vectors_blob BLOB,
    dim INTEGER DEFAULT 0,
    chunk_count INTEGER DEFAULT 0,
    build_time INTEGER DEFAULT 0,
    error_msg TEXT,
    source_fingerprint TEXT,
    PRIMARY KEY (novel_id, engine),
    FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
  );
`;
db.exec(SCHEMA_SQL);

// ── Migration: add updated_at to summaries/notes ──────────
try { db.exec("ALTER TABLE summaries ADD COLUMN updated_at INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE notes ADD COLUMN updated_at INTEGER DEFAULT 0"); } catch {}
db.exec("UPDATE summaries SET updated_at = created_at WHERE updated_at = 0");
db.exec("UPDATE notes SET updated_at = created_at WHERE updated_at = 0");


// ── Migration: add deleted flag to notes (soft delete) ────
try { db.exec("ALTER TABLE notes ADD COLUMN deleted INTEGER DEFAULT 0"); } catch {}

// ── Migration: add deleted/used_fallback to summaries ─────
try { db.exec("ALTER TABLE summaries ADD COLUMN deleted INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE summaries ADD COLUMN used_fallback INTEGER DEFAULT 0"); } catch {}
// 章节摘要的"原文没送全"标记：本地存住了不够——下行合并是整行覆盖，服务端没这一列
// 就等于第一次同步之后提示永久消失（better-sqlite3 对多余的键静默忽略，不会报错）
try { db.exec("ALTER TABLE summaries ADD COLUMN truncated INTEGER DEFAULT 0"); } catch {}

// ── Migration: add updated_at to reading_progress ────
try { db.exec("ALTER TABLE reading_progress ADD COLUMN updated_at INTEGER DEFAULT 0"); } catch {}

// ── Migration: user_novels 账号级删除墓碑（第八轮 P1）────
try { db.exec("ALTER TABLE user_novels ADD COLUMN left_at INTEGER"); } catch {}


// ── Migration: add maps table ────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS maps (
    id TEXT NOT NULL,
    username TEXT NOT NULL,
    novel_id TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    deleted INTEGER DEFAULT 0,
    PRIMARY KEY (id, username),
    FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_maps_novel_user ON maps(novel_id, username);
`);

// ── Migration: add graphs table (character graph, per-user) ──
db.exec(`
  CREATE TABLE IF NOT EXISTS graphs (
    id TEXT NOT NULL,
    username TEXT NOT NULL,
    novel_id TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0,
    deleted INTEGER DEFAULT 0,
    PRIMARY KEY (id, username),
    FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_graphs_novel_user ON graphs(novel_id, username);
`);

// ── 同步增量的读索引（2026-10-17 性能审查丙）────────────────
// gatherSyncData 的四张表按 (username, updated_at) 增量拉。summaries/notes 的 updated_at
// 是上面那条迁移加的列、maps/graphs 整表都在这条线之后才建，所以索引块放这里（放
// SCHEMA_SQL 里会撞"列不存在/表不存在"）。没有它们就是每 30 秒同步回合全表扫，
// better-sqlite3 同步执行会阻塞整个事件循环。
db.exec("CREATE INDEX IF NOT EXISTS idx_summaries_user_updated ON summaries(username, updated_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_notes_user_updated ON notes(username, updated_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_maps_user_updated ON maps(username, updated_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_graphs_user_updated ON graphs(username, updated_at)");

// ── 迁移：maps/graphs 的主键 id → (id, username) ────────────────
// 旧结构下客户端把主键写成 novelId，两人共读同一本书时：后来者的 upsert 命中
// 同一行、把 data 覆盖掉而 username 仍是第一个人 → 第一个人看到别人的地图，
// 第二个人因 getMaps 按 username 过滤而永远读不到自己刚存的东西（round 2 R-05）。
function migrateUserScopedKeys() {
  for (const table of ["maps", "graphs"]) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!row) continue;
    if (/PRIMARY KEY\s*\(\s*id\s*,\s*username\s*\)/i.test(row.sql)) continue; // 已迁移
    console.log(`[db] 迁移 ${table}: 主键 id → (id, username)，每用户各存一份`);
    db.transaction(() => {
      db.exec(`
        CREATE TABLE ${table}__new (
          id TEXT NOT NULL,
          novel_id TEXT NOT NULL,
          username TEXT NOT NULL,
          data TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER DEFAULT 0,
          updated_at INTEGER DEFAULT 0,
          deleted INTEGER DEFAULT 0,
          PRIMARY KEY (id, username),
          FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE
        );
        INSERT INTO ${table}__new (id, novel_id, username, data, created_at, updated_at, deleted)
          SELECT id, novel_id, username, data, created_at, updated_at, deleted FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE ${table}__new RENAME TO ${table};
      `);
    })();
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_novel_user ON ${table}(novel_id, username);`);
    // R6F-1：上面那对 *_user_updated 索引是在**迁移前**建的，DROP TABLE 会把它们随表带走；
    // 这里必须补回来，否则从旧 schema 升级的那个运行周期里（到下次重启为止）每 30 秒的
    // 同步增量查询都是全表扫，better-sqlite3 同步执行会阻塞整个事件循环。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_user_updated ON ${table}(username, updated_at);`);
  }
}
migrateUserScopedKeys();

// ── 迁移：rag_indices 增加 source_fingerprint 列 ────────────────
// 用于判断"status=ready 的索引"是否还和当前正文一致（重传/改章后旧向量必须
// 作废，否则检索结果与用户读到的文字长期对不上且无自愈路径，round 2 R-09）。
// 老行留 NULL 即视为"指纹未知"→ 下次构建请求触发一次重建，方向是安全的。
{
  const cols = db.prepare("PRAGMA table_info(rag_indices)").all().map((c) => c.name);
  if (cols.length && !cols.includes("source_fingerprint")) {
    try {
      db.exec("ALTER TABLE rag_indices ADD COLUMN source_fingerprint TEXT");
      console.log("[db] 迁移 rag_indices: 增加 source_fingerprint 列（旧索引将在下次构建时重建）");
    } catch (e) {
      console.error("[db] rag_indices 指纹列迁移失败:", e.message);
    }
  }
}

// ── 迁移：清掉**不在白名单里**的引擎索引（2026-12-01 默认引擎 512→768 维）────────
// 默认嵌入引擎从 `Xenova/bge-small-zh-v1.5` 换成 `Xenova/bge-base-zh-v1.5`，维度不同 ⇒
// 老引擎那批索引**永远用不上了**（拿它检索会和新查询向量维度对不上），但它们在盘上照旧占着
// BLOB（一本 3000 章的书几十 MB）。这里启动时一次性删掉；那些书下次要用时按新引擎重建。
// 只删"引擎 id 不在白名单"的行——同引擎的正常索引一行不动。
{
  try {
    const engines = db.prepare("SELECT DISTINCT engine FROM rag_indices").all().map((r) => r.engine);
    const stale = engines.filter((e) => !VALID_ENGINES.has(e));
    if (stale.length) {
      const del = db.prepare("DELETE FROM rag_indices WHERE engine = ?");
      let removed = 0;
      db.transaction(() => { for (const e of stale) removed += del.run(e).changes; })();
      console.log(`[db] 清理 ${removed} 行失效引擎的 RAG 索引（${stale.join(", ")}）——这些书下次用到时会重建`);
    }
  } catch (e) {
    console.error("[db] 清理失效引擎索引失败:", e.message);
  }
}

// ── 迁移：novels 增加 content_hash 列（口径丁那一枚字节指纹）────────
// 云端书库的六类小数据整格都挂在这枚 sha256 上（`cloud_data.key`），可后端这一副本今天没有它
// ⇒「本机／后端／云端」三份里后端那一份缺身份，且同步的自愈那一腿整行覆盖时会把本机算出的指纹抹掉
//（`useSyncOrchestration.ts` 的下载分支）。老行留 NULL＝"这台不知道它的指纹"，下次上传由客户端补上
//（写入侧 fill-once，见 `insertNovel`），**不许**在这里按文件名或字数猜——那是 §51 摘掉的那种闸。
{
  const cols = db.prepare("PRAGMA table_info(novels)").all().map((c) => c.name);
  if (cols.length && !cols.includes("content_hash")) {
    try {
      db.exec("ALTER TABLE novels ADD COLUMN content_hash TEXT");
      console.log("[db] 迁移 novels: 增加 content_hash 列（旧行留空，下次上传由客户端补）");
    } catch (e) {
      console.error("[db] novels 指纹列迁移失败:", e.message);
    }
  }
}

// ── 启动自检：CREATE 里声明的列，实际表里必须都在（2026-10-15 审查 E13）──────
// schema 是「CREATE TABLE IF NOT EXISTS ＋ 挑着 ALTER」：往 CREATE 里加一列却忘了配 ALTER 时，
// 新库一切正常、老库会在**某一条 SELECT** 上 500，而这条链上没有东西会提前红
// （复演量到的形状：`no such column: chapter_count`）。这里把"声明"与"实有"比一遍：
// 缺了就点名，能安全补的顺手补（带 NOT NULL 又没 DEFAULT 的 SQLite 本来就加不进去，只点名）。
function ensureDeclaredColumns(sql) {
  const tables = new Map();
  const re = /CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\s{2}\);/g;
  let m;
  while ((m = re.exec(sql))) tables.set(m[1], m[2]);
  for (const [table, body] of tables) {
    const declared = body.split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .filter((line) => line && !/^(PRIMARY KEY|FOREIGN KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line))
      .map((line) => line.match(/^(\w+)\s+([\s\S]+)$/))
      .filter(Boolean)
      .map((x) => ({ name: x[1], decl: x[2] }));
    const actual = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const col of declared) {
      if (actual.has(col.name)) continue;
      console.warn(`[db] ⚠️ 老库缺列 ${table}.${col.name}：CREATE 里有、实际表里没有（少了一次 ALTER 迁移）`);
      if (/NOT NULL/i.test(col.decl) && !/DEFAULT/i.test(col.decl)) continue;
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.decl}`);
        console.log(`[db] 已补列 ${table}.${col.name}`);
      } catch (e) {
        console.error(`[db] 补列 ${table}.${col.name} 失败:`, e.message);
      }
    }
  }
}
ensureDeclaredColumns(SCHEMA_SQL);

// ── Prepared statements ─────────────────────────────────────

// ── Novels (shared library) ──

export function insertNovel(novel) {
  // 不能用 INSERT OR REPLACE：SQLite 的 REPLACE 命中同 id 时是"先 DELETE 再 INSERT"，
  // 而 chapters/user_novels/rag_indices/maps/graphs 都挂着 ON DELETE CASCADE
  // （foreign_keys 在文件顶部开着）——同一本书二次入库会把别人的书架关系和
  // 已生成的地图/关系图/索引一起删掉，路由那边只重建章节。见 round 3 R-72。
  // SET 列表刻意不含 created_at：重传带来的是客户端那份旧值，不该改写入库时间。
  // `content_hash` 走 **fill-once**（`COALESCE(库里那枚, 新来的那枚)`）：一记下就不许被后来的上传改写
  //（它是"这一份字节"的历史身份，改写等于把别人按它挂着的进度／笔记那一格甩掉）；空着时由下一次上传补上。
  const stmt = db.prepare(`
    INSERT INTO novels (id, title, author, file_name, file_format, total_chars, chapter_count, content_hash, created_at, updated_at)
    VALUES (@id, @title, @author, @fileName, @fileFormat, @totalChars, @chapterCount, @contentHash, @createdAt, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      title = @title,
      author = @author,
      file_name = @fileName,
      file_format = @fileFormat,
      total_chars = @totalChars,
      chapter_count = @chapterCount,
      content_hash = COALESCE(novels.content_hash, @contentHash),
      updated_at = @updatedAt
  `);
  // 命名参数少一枚会抛、多一枚才静默忽略（上面 `summaries.truncated` 那条注释记的就是这一族），
  // 所以这里显式造参数对象而不是把调用方那份直接塞进去：探针与测试拿的是半份字段，缺指纹该落成 NULL，不该 500
  return stmt.run({ ...novel, contentHash: novel.contentHash ?? null });
}

/**
 * 落这一本的章节。**全量替换语义**：传进来的这一批就是那本书的**全部**章节 ⇒
 * 先把同书旧章摘掉再插。少了这一步，"同一本重传、章集合变了"会在服务器上留下
 * 新旧混合（2026-10-15 复演量到：3 章重传成 1 章后 `GET /:id/chapters` 仍数到 3 条，
 * 别的设备取回／本机"章节缺失自愈重下"都会拿到这份混合体）。
 */
export function insertChapters(chapters) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO chapters (id, novel_id, index_num, title, content, start_offset, end_offset)
    VALUES (@id, @novelId, @index, @title, @content, @startOffset, @endOffset)
  `);
  const del = db.prepare("DELETE FROM chapters WHERE novel_id = ?");
  const tx = db.transaction((chaps) => {
    for (const novelId of new Set(chaps.map((c) => c.novelId).filter(Boolean))) del.run(novelId);
    for (const c of chaps) stmt.run(c);
  });
  tx(chapters);
}

/**
 * 上传那一发的唯一入口：novel 那一行与它的章节**要么都落、要么都不落**。
 * 分开调两次时，章那一发抛错（缺命名参数之类）会留下"书在、0 章"的半截行
 * （2026-10-15 审查 E1）。
 */
export function upsertNovelWithChapters(novel, chapters) {
  return db.transaction(() => {
    insertNovel(novel);
    insertChapters(chapters);
  })();
}

/**
 * 给**老书**补上那一格 `content_hash`（第五轮「补指纹升级」块 2；本机那只手是
 * `src/db/repositories.ts` 的 `setNovelContentHash`，这里是它的服务端那一半）。
 *
 * 为什么要有这一只手：老书（指纹功能上线之前导的）在本机与后端两处都没有这一格，
 * 而它正是**别的设备**按内容认出这本、以及管理页那一栏的唯一凭据；客户端指认原文件之后
 * 只补得动自己那一行，后端这一行没人补就永远是空的。
 *
 * **fill-once**：与 `insertNovel` 里那句 `COALESCE(novels.content_hash, @contentHash)` 同一口径——
 * 一记下就不许被后来的补写改写（它是"这一份字节"的历史身份，改写等于把别人按它挂着的那几格甩掉）。
 * 返回 true＝真改了（原来空着）；false＝原来已经有一枚（路由那边已经先 404 掉不存在的 id，
 * 所以 false 只会是"已有一枚"这一种，客户端据此如实说"没改写"）。
 */
export function setNovelContentHash(novelId, contentHash) {
  const info = db.prepare(
    "UPDATE novels SET content_hash = ? WHERE id = ? AND (content_hash IS NULL OR content_hash = '')"
  ).run(contentHash, novelId);
  return info.changes > 0;
}

export function listNovels() {
  return db.prepare(`
    SELECT id, title, author, file_name AS "fileName", file_format AS "fileFormat",
           total_chars AS "totalChars", chapter_count AS "chapterCount",
           content_hash AS "contentHash",
           created_at AS "createdAt", updated_at AS "updatedAt"
    FROM novels ORDER BY updated_at DESC
  `).all();
}

export function getNovel(novelId) {
  return db.prepare(`
    SELECT id, title, author, file_name AS "fileName", file_format AS "fileFormat",
           total_chars AS "totalChars", chapter_count AS "chapterCount",
           content_hash AS "contentHash",
           created_at AS "createdAt", updated_at AS "updatedAt"
    FROM novels WHERE id = ?
  `).get(novelId);
}

export function getChapterList(novelId) {
  return db.prepare(`
    SELECT id, novel_id AS "novelId", index_num AS "index", title,
           start_offset AS "startOffset", end_offset AS "endOffset"
    FROM chapters WHERE novel_id = ? ORDER BY index_num
  `).all(novelId);
}

export function getAllChapters(novelId) {
  return db.prepare(`
    SELECT id, novel_id AS "novelId", index_num AS "index", title, content,
           start_offset AS "startOffset", end_offset AS "endOffset"
    FROM chapters WHERE novel_id = ? ORDER BY index_num
  `).all(novelId);
}

export function getChapter(novelId, indexNum) {
  return db.prepare(`
    SELECT id, novel_id AS "novelId", index_num AS "index", title, content,
           start_offset AS "startOffset", end_offset AS "endOffset"
    FROM chapters WHERE novel_id = ? AND index_num = ?
  `).get(novelId, indexNum);
}

export function deleteNovel(novelId) {
  db.transaction(() => {
    db.prepare("DELETE FROM user_novels WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM summaries WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM notes WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM maps WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM graphs WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM reading_progress WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM rag_indices WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM chapters WHERE novel_id = ?").run(novelId);
    db.prepare("DELETE FROM novels WHERE id = ?").run(novelId);
  })();
}

// ── User-novel association ──

/**
 * 加入书架。第八轮 P1：`rejoin=false`（同步的自动恢复腿）撞上账号级删除墓碑（left_at）
 * 时拒绝——那是"另一台本机还有副本就把 A 的删除撤销掉"的那扇门；只有显式导入/书库手动
 * 加入那两条腿带 `rejoin=true` 才摘墓碑。返回 `{blocked}` 由路由翻成 410。
 */
export function joinNovel(username, novelId, rejoin = false) {
  const existing = db.prepare("SELECT left_at FROM user_novels WHERE username = ? AND novel_id = ?").get(username, novelId);
  if (existing && existing.left_at) {
    if (!rejoin) return { blocked: true };
    db.prepare("UPDATE user_novels SET left_at = NULL, added_at = ? WHERE username = ? AND novel_id = ?").run(Date.now(), username, novelId);
    return { rejoined: true };
  }
  db.prepare("INSERT OR IGNORE INTO user_novels (username, novel_id, added_at) VALUES (?, ?, ?)").run(username, novelId, Date.now());
  return { ok: true };
}

/**
 * 账号级退出。第八轮 P1：user_novels 行不再删，改落 `left_at` 墓碑——行没了的话，
 * "这台本机还有副本"的设备看到的就是一个普通的 joined=false，自动 join 一发就把
 * 整个账号的删除撤销掉（那六张表照旧硬删：内容不留，墓碑只记"这个人说过了"）。
 */
export function leaveNovel(username, novelId) {
  db.transaction(() => {
    db.prepare(`
      INSERT INTO user_novels (username, novel_id, added_at, left_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(username, novel_id) DO UPDATE SET left_at = excluded.left_at
    `).run(username, novelId, Date.now(), Date.now());
    db.prepare("DELETE FROM summaries WHERE username = ? AND novel_id = ?").run(username, novelId);
    db.prepare("DELETE FROM notes WHERE username = ? AND novel_id = ?").run(username, novelId);
    db.prepare("DELETE FROM maps WHERE username = ? AND novel_id = ?").run(username, novelId);
    db.prepare("DELETE FROM graphs WHERE username = ? AND novel_id = ?").run(username, novelId);
    db.prepare("DELETE FROM reading_progress WHERE username = ? AND novel_id = ?").run(username, novelId);
  })();
}

export function getUserNovelIds(username) {
  return db.prepare("SELECT novel_id FROM user_novels WHERE username = ? AND left_at IS NULL").all(username).map(r => r.novel_id);
}

export function listNovelsWithUserStatus(username) {
  const novels = db.prepare(`
    SELECT n.*, un.username IS NOT NULL as joined
    FROM novels n
    LEFT JOIN user_novels un ON n.id = un.novel_id AND un.username = ? AND un.left_at IS NULL
    ORDER BY n.updated_at DESC
  `).all(username);

  return novels.map(n => ({
    id: n.id, title: n.title, author: n.author,
    fileName: n.file_name, fileFormat: n.file_format,
    totalChars: n.total_chars, chapterCount: n.chapter_count,
    contentHash: n.content_hash,
    createdAt: n.created_at, updatedAt: n.updated_at,
    joined: !!n.joined,
  }));
}

// ── Users ──

export function userExists(username) {
  return !!db.prepare("SELECT 1 FROM users WHERE username = ?").get(username);
}

export function createUser(username) {
  db.prepare("INSERT OR IGNORE INTO users (username, created_at) VALUES (?, ?)").run(username, Date.now());
}

// ── Reading progress ──

export function getProgress(username) {
  const rows = db.prepare(`
    SELECT novel_id AS "novelId", chapter_id AS "chapterId", chapter_index AS "chapterIndex", last_opened AS "lastOpened", updated_at AS "updatedAt"
    FROM reading_progress WHERE username = ?
  `).all(username);
  const readingPositions = {};
  const lastOpened = {};
  for (const r of rows) {
    readingPositions[r.novelId] = { chapterId: r.chapterId, chapterIndex: r.chapterIndex, updatedAt: r.updatedAt || 0 };
    lastOpened[r.novelId] = r.lastOpened;
  }
  return { readingPositions, lastOpened };
}

export function saveProgress(username, novelId, chapterId, chapterIndex, updatedAt) {
  const now = updatedAt || Date.now();
  db.prepare(`
    INSERT INTO reading_progress (username, novel_id, chapter_id, chapter_index, last_opened, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(username, novel_id) DO UPDATE SET
      chapter_id = excluded.chapter_id,
      chapter_index = excluded.chapter_index,
      last_opened = excluded.last_opened,
      updated_at = excluded.updated_at
    WHERE excluded.updated_at >= updated_at
  `).run(username, novelId, chapterId, chapterIndex, now, now);
}

// ── Summaries ──

export function getSummaries(username, novelId) {
  return db.prepare("SELECT * FROM summaries WHERE username = ? AND novel_id = ? AND (deleted IS NULL OR deleted = 0) ORDER BY created_at").all(username, novelId);
}

export function upsertSummary(s) {
  db.prepare(`
    INSERT INTO summaries (id, novel_id, chapter_id, chapter_title, username, content, tokens_used, created_at, type, updated_at, deleted, used_fallback, truncated)
    VALUES (@id, @novelId, @chapterId, @chapterTitle, @username, @content, @tokensUsed, @createdAt, @type, @updatedAt, @deleted, @usedFallback, @truncated)
    -- summaries.id 是客户端生成的 UUID，跨用户不会相撞，故单列主键即可
    -- 第八轮 P1#5：novel_id/chapter_id/chapter_title 必须随更新回写——认亲（同字节书改挂
    -- serverId）后的编辑不带这三列回写的话，行永远挂在旧 id（可能已删）名下，别的设备按
    -- 新书拉永远拉不到：行在库但不可见。LWW 的 WHERE 仍守着旧时间戳不许盖回。
    ON CONFLICT(id) DO UPDATE SET
      novel_id = @novelId, chapter_id = @chapterId, chapter_title = @chapterTitle,
      content = @content, tokens_used = @tokensUsed, type = @type, updated_at = @updatedAt, deleted = @deleted, used_fallback = @usedFallback, truncated = @truncated
    WHERE username = @username AND @updatedAt >= updated_at
  `).run({ ...s, updatedAt: s.updatedAt || Date.now(), deleted: s.deleted || 0, usedFallback: s.usedFallback ? 1 : 0, truncated: s.truncated ? 1 : 0 });
}

// ── Notes ──

export function getNotes(username, novelId) {
  return db.prepare("SELECT * FROM notes WHERE username = ? AND novel_id = ? AND (deleted IS NULL OR deleted = 0) ORDER BY created_at DESC").all(username, novelId);
}

export function upsertNote(n) {
  db.prepare(`
    INSERT INTO notes (id, novel_id, chapter_id, chapter_title, username, content, source, source_label, created_at, updated_at, deleted)
    VALUES (@id, @novelId, @chapterId, @chapterTitle, @username, @content, @source, @sourceLabel, @createdAt, @updatedAt, @deleted)
    -- 第八轮 P1#5：同 upsertSummary——认亲后的编辑必须把 novel_id/chapter_id/chapter_title 回写
    ON CONFLICT(id) DO UPDATE SET
      novel_id = @novelId, chapter_id = @chapterId, chapter_title = @chapterTitle,
      content = @content, source = @source, source_label = @sourceLabel, updated_at = @updatedAt, deleted = @deleted
    WHERE username = @username AND @updatedAt >= updated_at
  `).run({ ...n, updatedAt: n.updatedAt || Date.now(), deleted: n.deleted || 0 });
}

/**
 * ⚠ 死导出防误接（第七轮 P3）：server 侧零调用（同名在前端 Dexie 层），且语义是
 * **物理级翻转墓碑之外的硬操作**——真要接进路由必须走软删语义并过 username 隔离，
 * 直接接线会绕过 LWW 与删用户对账。
 */
export function deleteNote(noteId, username) {
  // 强制按用户删除，避免误删其他用户的笔记；无 username 时不执行
  if (!username) return;
  db.prepare("DELETE FROM notes WHERE id = ? AND username = ?").run(noteId, username);
}

/** ⚠ 同上：死导出防误接（第七轮 P3）。 */
export function deleteNotesByChapter(username, novelId, chapterId) {
  db.prepare("DELETE FROM notes WHERE username = ? AND novel_id = ? AND chapter_id = ?").run(username, novelId, chapterId);
}

// ── Maps ──

export function getMaps(username, novelId) {
  return db.prepare("SELECT * FROM maps WHERE username = ? AND novel_id = ? AND (deleted IS NULL OR deleted = 0) ORDER BY updated_at").all(username, novelId);
}

export function upsertMap(m) {
  db.prepare(`
    INSERT INTO maps (id, novel_id, username, data, created_at, updated_at, deleted)
    VALUES (@id, @novelId, @username, @data, @createdAt, @updatedAt, @deleted)
    ON CONFLICT(id, username) DO UPDATE SET
      data = @data, updated_at = @updatedAt, deleted = @deleted
    WHERE @updatedAt >= updated_at
  `).run({ ...m, updatedAt: m.updatedAt || Date.now(), deleted: m.deleted || 0 });
}

// ── Graphs ──

export function getGraphs(username, novelId) {
  return db.prepare("SELECT * FROM graphs WHERE username = ? AND novel_id = ? AND (deleted IS NULL OR deleted = 0) ORDER BY updated_at").all(username, novelId);
}

export function upsertGraph(g) {
  db.prepare(`
    INSERT INTO graphs (id, novel_id, username, data, created_at, updated_at, deleted)
    VALUES (@id, @novelId, @username, @data, @createdAt, @updatedAt, @deleted)
    ON CONFLICT(id, username) DO UPDATE SET
      data = @data, updated_at = @updatedAt, deleted = @deleted
    WHERE @updatedAt >= updated_at
  `).run({ ...g, updatedAt: g.updatedAt || Date.now(), deleted: g.deleted || 0 });
}

// ── Settings ──

export function getSetting(username, key) {
  try {
    const r = db.prepare("SELECT value FROM user_settings WHERE username = ? AND key = ?").get(username, key);
    return r ? JSON.parse(r.value) : null;
  } catch { return null; }
}

export function setSetting(username, key, value) {
  try {
    const v = JSON.stringify(value);
    db.prepare("INSERT OR REPLACE INTO user_settings (username, key, value) VALUES (?, ?, ?)").run(username, key, v);
  } catch (e) {
    // Log SQLite errors; ignore JSON.stringify errors for corrupt data
    if (!e.code || e.code.startsWith("SQLITE_")) {
      console.error("[db] setSetting error:", e);
    }
  }
}

// ── Sync: gather all user data for push (return camelCase for client) ──

/**
 * 跨设备比戳的容差（R3-3）。`since` 是**推的那台**的墙钟，而 `updated_at` 存的是**写的那台**的钟——
 * 两台差一点，慢钟那台的记录就会被 `updated_at > since` 永远滤掉，两侧却都只看到成功。
 * 这里把下界按 24 小时放宽：最多把一天内的行重发一遍，合并在客户端是 LWW 幂等的，代价只是带宽。
 * 云上那条腿早就有同职的 24h 离谱钟闸（`effectiveProgressTime`），后端这条腿一直缺。
 */
const SYNC_SINCE_SKEW_MS = 24 * 60 * 60 * 1000;
export function gatherSyncData(username, since = 0) {
  // 只在"增量"这一支放宽（`since > 0` 仍是增量与全量的分界），比较时用放宽后的下界
  const floor = since > 0 ? Math.max(0, since - SYNC_SINCE_SKEW_MS) : 0;
  // 全量也必须带墓碑：登录会把客户端水位清 0，而客户端落地是"只合并不删"——
  // 全量过滤掉 deleted 行，另一台删掉的笔记/摘要/地图/图谱就会在这台重新登录后
  // 一直躺着，用户再编辑一次还会把删除结果顶回去。
  const summaries = since > 0
    ? db.prepare(`
        SELECT id, novel_id AS "novelId", chapter_id AS "chapterId", chapter_title AS "chapterTitle",
               username, content, tokens_used AS "tokensUsed", created_at AS "createdAt", updated_at AS "updatedAt", type,
               deleted, used_fallback AS "usedFallback", truncated
        FROM summaries WHERE username = ? AND updated_at > ?
      `).all(username, floor)
    : db.prepare(`
        SELECT id, novel_id AS "novelId", chapter_id AS "chapterId", chapter_title AS "chapterTitle",
               username, content, tokens_used AS "tokensUsed", created_at AS "createdAt", updated_at AS "updatedAt", type,
               deleted, used_fallback AS "usedFallback", truncated
        FROM summaries WHERE username = ?
      `).all(username);

  const notes = since > 0
    ? db.prepare(`
        SELECT id, novel_id AS "novelId", chapter_id AS "chapterId", chapter_title AS "chapterTitle",
               username, content, source, source_label AS "sourceLabel", created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM notes WHERE username = ? AND updated_at > ?
      `).all(username, floor)
    : db.prepare(`
        SELECT id, novel_id AS "novelId", chapter_id AS "chapterId", chapter_title AS "chapterTitle",
               username, content, source, source_label AS "sourceLabel", created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM notes WHERE username = ?
      `).all(username);

  const maps = since > 0
    ? db.prepare(`
        SELECT id, novel_id AS "novelId", username, data, created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM maps WHERE username = ? AND updated_at > ?
      `).all(username, floor)
    : db.prepare(`
        SELECT id, novel_id AS "novelId", username, data, created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM maps WHERE username = ?
      `).all(username);

  const graphs = since > 0
    ? db.prepare(`
        SELECT id, novel_id AS "novelId", username, data, created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM graphs WHERE username = ? AND updated_at > ?
      `).all(username, floor)
    : db.prepare(`
        SELECT id, novel_id AS "novelId", username, data, created_at AS "createdAt", updated_at AS "updatedAt", deleted
        FROM graphs WHERE username = ?
      `).all(username);

  const progress = getProgress(username);

  // Never return API key / cloud credential settings to clients (prefix match for user-specific keys)
  const SENSITIVE_PREFIXES = ["api-providers", "api-active-provider", "cloud-config", "cloud-auth", "cloud-pending"];
  // 内部键：不随同步下发给客户端（active_device 仅服务端用于单设备在线判定）
  const settingRows = db.prepare("SELECT key, value FROM user_settings WHERE username = ?").all(username);
  const settings = {};
  for (const s of settingRows) {
    if (INTERNAL_SYNC_KEYS.has(s.key)) continue;
    if (SENSITIVE_PREFIXES.some((p) => s.key.startsWith(p))) continue; // 与客户端 isSensitiveSettingKey 同款谓词（P3 镜像窄半格）
    try { settings[s.key] = JSON.parse(s.value); } catch { settings[s.key] = s.value; }
  }

  // Novel IDs the user has joined (novel deleted from server → ID disappears via CASCADE)
  const joinedNovelIds = db.prepare("SELECT novel_id FROM user_novels WHERE username = ? AND left_at IS NULL").all(username).map(r => r.novel_id);

  // Convert integer flags back to client-expected types
  for (const s of summaries) {
    s.usedFallback = !!s.usedFallback;
    s.truncated = !!s.truncated;
    s.deleted = s.deleted || undefined;
  }
  for (const n of notes) {
    n.deleted = n.deleted || undefined;
  }
  // Parse map data JSON
  for (const m of maps) {
    try { m.data = JSON.parse(m.data); } catch { m.data = {}; }
    m.deleted = m.deleted || undefined;
  }
  // Parse graph data JSON
  for (const g of graphs) {
    try { g.data = JSON.parse(g.data); } catch { g.data = {}; }
    g.deleted = g.deleted || undefined;
  }

  return { summaries, notes, maps, graphs, settings, progress, joinedNovelIds };
}

// ── Backup & maintenance ────────────────────────────────────

export function checkpointWAL() {
  db.pragma("wal_checkpoint(TRUNCATE)");
}

// ── Backup management ──

// 备份目录跟随 DB 所在目录（此前硬编码 server/data/backups，与 NOVEL_READER_DB_PATH
// 指向别处的场景不一致，也让备份/恢复无法在临时目录里做隔离测试）。
// ⚠ 但"跟随 dirname(DB_PATH)"对 `:memory:`／相对路径这种**不是文件系统位置**的值不成立：
// `path.dirname(":memory:")` 是 "."，备份会落到进程的 cwd 里（2026-10-15 审查 E14）。
// 那种形状退回 `resolveDataDir()`；**不改成一律用它**——那会把上面那条"临时目录里做隔离测试"
// 的能力一起撤掉（十只探针正是靠它把落盘全部退到临时目录）。
const backupBaseDir = DB_PATH === ":memory:" || !path.isAbsolute(DB_PATH) ? resolveDataDir() : dataDir;
const BACKUP_DIR = process.env.NOVEL_READER_BACKUP_DIR || path.join(backupBaseDir, "backups");
const BACKUP_CONFIG_FILE = path.join(backupBaseDir, "backup-config.json");

const DEFAULT_BACKUP_CONFIG = {
  maxCount: 5,
  retainDays: 7,
  intervalHours: 24,
};

// 第八轮 P1#11：备份间隔上限 596h——720×3600×1000 > 2^31-1ms，Node 把这种定时器压成
// 1ms（TimeoutOverflowWarning）＝每秒上千次全库备份打满磁盘/事件循环，且配置落盘重启仍犯。
// 596×3600×1000 = 2,145,600,000 < 2,147,483,647。写侧与读侧都钳：读侧防的是旧版本
// 已落盘的 720 配置，重启即风暴。
const MAX_BACKUP_INTERVAL_HOURS = 596;

export function getBackupConfig() {
  try {
    if (fs.existsSync(BACKUP_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(BACKUP_CONFIG_FILE, "utf-8"));
      const merged = { ...DEFAULT_BACKUP_CONFIG, ...raw };
      merged.intervalHours = Math.max(1, Math.min(MAX_BACKUP_INTERVAL_HOURS, Number(merged.intervalHours) || DEFAULT_BACKUP_CONFIG.intervalHours));
      return merged;
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_BACKUP_CONFIG };
}

export function setBackupConfig(config) {
  const current = getBackupConfig();
  const updated = {
    maxCount: Math.max(1, Math.min(50, parseInt(config.maxCount, 10) || current.maxCount)),
    retainDays: Math.max(1, Math.min(365, parseInt(config.retainDays, 10) || current.retainDays)),
    intervalHours: Math.max(1, Math.min(MAX_BACKUP_INTERVAL_HOURS, parseInt(config.intervalHours, 10) || current.intervalHours)),
  };
  fs.writeFileSync(BACKUP_CONFIG_FILE, JSON.stringify(updated, null, 2), "utf-8");
  return updated;
}

export function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith(".db"))
    .map((f) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, f));
      return {
        filename: f,
        size: stat.size,
        createdAt: stat.mtimeMs,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * 备份文件名。必须带毫秒与随机后缀并用不同前缀区分用途：
 * 原先常规备份与"恢复前快照"都用 novels-<秒级时间戳>.db，同一秒内两者同名——
 * 恢复时快照会把正待恢复的那份源文件覆盖掉，于是"恢复成功"却把当前库原样
 * 装了回去（静默无效恢复），而且源数据就此丢失。
 */
function newBackupPath(kind = "novels") {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23); // 含毫秒
  const rand = Math.random().toString(36).slice(2, 6);
  return path.join(BACKUP_DIR, `${kind}-${ts}-${rand}.db`);
}

export function createBackup() {
  // 第八轮 P2：同步段的两处同步抛（恢复互斥守卫、mkdirSync 的文件系统错误）也要走
  // reject 而不是 sync throw——调用方全是 `createBackup().catch(...)`，sync throw 会
  // 绕过 .catch 直接炸进全局（index.js 没有 uncaughtException 处理器）。
  // db.backup() 是异步任务（线程池执行）。异步段不 catch 谎报成功的问题：失败以
  // reject 上抛，admin await 它把错误回给人，启动/定时器 .catch(log)。
  try {
    // 恢复换库期间主库连接会被 close，此刻备份会拿到半截状态或直接失败
    if (isRestoring || restoreInFlight) throw new Error("服务器正在恢复备份，暂不能创建备份");
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const backupPath = newBackupPath("novels");
    // 第八轮 P2：半截备份不许被列出/恢复——先落 .tmp，integrity_check 过了才原子改名
    // 成正式名。写一半的进程崩溃/断电留在盘上的只有 .tmp（listBackups 只认 .db 后缀、
    // restoreBackup 的文件名闸同样只放 .db），半截文件进不了正式名单。
    // 第九轮 P2-3：tmp 用**独立随机后缀**，不再绑 backupPath 那把毫秒+4位随机——
    // 两次 createBackup 同毫秒且随机撞车时，旧形状 tmp 同名，后到的 renameSync 会
    // 静默覆盖先完成的正式备份（回执已发出去，内容却悄悄换了）。撞名时还要显式失败。
    const tmpPath = `${backupPath}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    return db.backup(tmpPath)
      .then(() => {
        const probe = new Database(tmpPath, { readonly: true, fileMustExist: true });
        try {
          const verdict = probe.pragma("integrity_check", { simple: true });
          if (verdict !== "ok") throw new Error("备份完整性校验失败: " + verdict);
        } finally {
          probe.close();
        }
        // 第九轮 P2-3：正式名已被先到那发占住时显式失败，绝不 rename 覆盖别人的回执
        if (fs.existsSync(backupPath)) throw new Error(`备份目标已存在: ${path.basename(backupPath)}`);
        fs.renameSync(tmpPath, backupPath);
        console.log("[backup] created: " + backupPath);
        cleanOldBackups();
        return backupPath;
      })
      .catch((e) => {
        // 失败那一趟把 .tmp 收掉（integrity 不过/改名失败都不留垃圾；收不掉就算了）
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw e;
      });
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

let isRestoring = false;
/** 恢复流程互斥：并发两次 restore 会各自 close/rename 同一个 DB_PATH，必然互相踩 */
let restoreInFlight = false;

export function isRestoringBackup() {
  return isRestoring;
}

export async function restoreBackup(filename) {
  if (restoreInFlight || isRestoring) throw new Error("已有恢复任务正在进行，请稍后再试");
  restoreInFlight = true;
  try {
    return await restoreBackupInner(filename);
  } finally {
    restoreInFlight = false;
  }
}

async function restoreBackupInner(filename) {
  // Validate filename FIRST before constructing path
  if (!filename.endsWith(".db") || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw new Error("无效的文件名");
  }
  const backupPath = path.join(BACKUP_DIR, filename);
  if (!fs.existsSync(backupPath)) throw new Error("备份文件不存在");

  // 0. 预检：只读打开待恢复的备份，确认它是含 novels 表的合法 SQLite 库。
  //    必须放在动主库之前——恢复最坏的代价是"主库已 close、新库没换上"
  try {
    const probe = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      const { c } = probe
        .prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='novels'")
        .get();
      if (!c) throw new Error("备份里没有 novels 表，不是本项目的数据库备份");
    } finally {
      probe.close();
    }
  } catch (e) {
    throw new Error(`备份文件无法读取，已中止恢复: ${e?.message ?? e}`, { cause: e });
  }

  // 1. 恢复前快照：必须 await 完成再 close，否则 close 会杀死异步备份，
  //    等于"号称有快照可回退但文件根本不存在"
  const snapshotPath = newBackupPath("snapshot");
  if (snapshotPath === backupPath) throw new Error("快照文件名与待恢复备份同名，已中止恢复");
  // 第九轮 P2-4：快照也走 .tmp→integrity_check→rename（与 createBackup 同口径）。
  // 旧形状直接 db.backup(snapshotPath)，写到一半失败会留下 snapshot-*.db；
  // listBackups 只按 .db 列出，半截库就混进可恢复名单（预检只看 sqlite_master，
  // schema 页完整时照样过关，日后恢复在缺表/列上 500 甚至丢数据）。
  const snapshotTmp = `${snapshotPath}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  // 恢复期 503 必须覆盖“快照”这一段：快照要复制整个库，期间照常接写请求，
  // 那些写入会被随后换上的备份覆盖掉——客户端却拿到了成功。旗子从这里挂起；
  // 快照/暂存失败（数据库未被触碰）时落回，换库失败则保持到进程退出。
  isRestoring = true;
  try {
    await db.backup(snapshotTmp);
    const probe = new Database(snapshotTmp, { readonly: true, fileMustExist: true });
    try {
      const verdict = probe.pragma("integrity_check", { simple: true });
      if (verdict !== "ok") throw new Error("恢复前快照完整性校验失败: " + verdict);
    } finally {
      probe.close();
    }
    fs.renameSync(snapshotTmp, snapshotPath);
    console.log(`[backup] pre-restore snapshot: ${snapshotPath}`);
  } catch (e) {
    isRestoring = false;
    try { if (fs.existsSync(snapshotTmp)) fs.unlinkSync(snapshotTmp); } catch { /* ignore */ }
    // 快照失败：数据库未被触碰，直接中止（比覆盖后无快照可回退安全得多）
    throw new Error(`恢复前快照失败，已中止恢复: ${e?.message ?? e}`, { cause: e });
  }

  // 2. 先把备份复制成同卷暂存文件。这一步主库连接完好，任何失败都能干净中止；
  //    换库（close + rename）因此只剩极窄的失败窗口
  const stagingPath = DB_PATH + ".restoring";
  try {
    fs.copyFileSync(backupPath, stagingPath);
  } catch (e) {
    try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
    isRestoring = false;
    throw new Error(`备份复制失败，数据库未做任何改动: ${e?.message ?? e}`, { cause: e });
  }

  // 3. 换库。不再尝试"重开连接"：better-sqlite3 的 db.open 是布尔属性不是方法，
  //    调用它必抛 TypeError；而真要重开得重建所有模块持有的导出绑定。
  //    这里也不调 cleanOldBackups——恢复是一次性高危操作，绝不应顺手删任何备份
  try {
    db.close();
    // close 后残留的 stale WAL/-shm 会在下次启动时被回放进刚恢复的库，
    // 而 stop 脚本用的是强杀（Stop-Process -Force），必须显式清掉
    for (const suffix of ["-wal", "-shm"]) {
      try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch { /* ignore */ }
    }
    fs.renameSync(stagingPath, DB_PATH);
  } catch (e) {
    console.error("[backup] restore failed during swap:", e);
    try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
    setTimeout(() => process.exit(1), 500);
    throw new Error(
      `备份恢复在换库阶段失败，服务即将退出。人工回退：停服后把 ${snapshotPath} 复制覆盖为 ${DB_PATH} 再重启`,
      { cause: e }
    );
  }

  console.log(`[backup] restored: ${filename}`);
  // 旗子落回：换库已成功，"恢复中"到此为止。500ms 的退出窗口里主库连接已 close
  //（请求打过来是死的，不缺这枚旗保护）；不复位的真实风险是 exit 被环境拦下时
  //（PM2 等守护进程重启策略）全站永久 503。失败路径不落回——那 500ms 里 503 是对的。
  isRestoring = false;
  // Schedule graceful shutdown so the response can be sent first
  // 第九轮 P1-2：恢复成功用专用退出码 75（POSIX EX_TEMPFAIL），四只启动脚本只认它
  // 重启。信号退出（Ctrl+C 等）仍是 0——旧形状两者同为 0，脚本分不出，用户按
  // 脚本里写的 Ctrl+C 停服会被 3 秒后自动拉起。
  const RESTART_EXIT_CODE = 75;
  setTimeout(() => {
    console.log("[backup] shutting down for restore...");
    process.exit(RESTART_EXIT_CODE);
  }, 500);
  // 按四只启动脚本（start*.bat/sh）会自动拉起；守护进程/手动 node 用户需自己重启。
  return { ok: true, message: "备份已恢复，服务器进程即将退出；按 start.bat / start.sh 启动的会自动重启（设 ANR_NO_AUTO_RESTART=1 可关），手动 node 启动的请自行重启后再刷新页面。" };
}

export function deleteBackup(filename) {
  // Validate filename FIRST before constructing path
  if (!filename.endsWith(".db") || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw new Error("无效的文件名");
  }
  const backupPath = path.join(BACKUP_DIR, filename);
  if (!fs.existsSync(backupPath)) throw new Error("备份文件不存在");
  fs.unlinkSync(backupPath);
  console.log(`[backup] deleted: ${filename}`);
}

export function cleanOldBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return;
  const config = getBackupConfig();
  const cutoff = Date.now() - config.retainDays * 24 * 60 * 60 * 1000;
  // 第九轮 P3-5：强杀（stop.bat 的 Stop-Process -Force）时正写着的 .tmp 没人收——
  // listBackups 只认 .db，管理页看不见，cleanOldBackups 旧形状也只 filter .db，
  // 于是孤儿 .tmp 无上限占盘。按 mtime 超过保留期就收（与正式备份同一把尺）。
  for (const f of fs.readdirSync(BACKUP_DIR)) {
    if (!f.endsWith(".tmp")) continue;
    const p = path.join(BACKUP_DIR, f);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    } catch { /* 读不到/已被别人收走，忽略 */ }
  }
  const files = fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith(".db"))
    .map((f) => {
      try {
        return { name: f, path: path.join(BACKUP_DIR, f), mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs };
      } catch { return null; } // File may have been deleted between readdir and stat
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime); // newest first

  let cleaned = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const tooOld = f.mtime < cutoff;
    const overLimit = i >= config.maxCount;
    if (tooOld || overLimit) {
      try { fs.unlinkSync(f.path); cleaned++; } catch { /* already deleted */ }
    }
  }
  if (cleaned > 0) console.log(`[backup] cleaned ${cleaned} old backup(s)`);
}

// ── Garbage collection for soft-deleted records ──

const GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function cleanupDeletedRecords() {
  const cutoff = Date.now() - GC_MAX_AGE_MS;
  const s = db.prepare("DELETE FROM summaries WHERE deleted > 0 AND updated_at < ?").run(cutoff);
  const n = db.prepare("DELETE FROM notes WHERE deleted > 0 AND updated_at < ?").run(cutoff);
  const m = db.prepare("DELETE FROM maps WHERE deleted > 0 AND updated_at < ?").run(cutoff);
  const g = db.prepare("DELETE FROM graphs WHERE deleted > 0 AND updated_at < ?").run(cutoff);
  if (s.changes || n.changes || m.changes || g.changes) {
    console.log(`[gc] cleaned ${s.changes} summaries, ${n.changes} notes, ${m.changes} maps, ${g.changes} graphs (deleted > 30 days ago)`);
  }
}
