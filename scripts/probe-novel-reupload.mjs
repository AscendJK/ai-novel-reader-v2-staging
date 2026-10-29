/**
 * 同 id 二次上传不得删掉派生数据（round 3 批次 A / R-72）
 *
 * 症状：`insertNovel` 用 `INSERT OR REPLACE`，在 `foreign_keys = ON` 下命中同 id 会先
 * DELETE 再 INSERT，于是 `chapters / user_novels / rag_indices / maps / graphs` 五张
 * `ON DELETE CASCADE` 的子表被一起清掉。上传路由随后只重建章节，所以**共享关系、地图、
 * 人物关系图、服务端 RAG 索引没有任何重建路径**——别人书架上这本书会直接消失。
 * 自动触发器是同步侧的孤儿补传（`useSyncOrchestration.ts handleOrphaned`）与登录补传，
 * 它们都拿客户端 id 再 POST 一次。
 *
 * 断言的是"重传之后派生数据还在、元数据以后到的为准、created_at 不被改写"，
 * 而不是某条 SQL 的写法。全程只在系统临时目录建库，不触碰 server/data 下的真实库。
 *
 * 用法：node scripts/probe-novel-reupload.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-reupload-probe-"));
const DB_PATH = path.join(workDir, "novels.db");
const dbModuleUrl = pathToFileURL(path.join(repoRoot, "server", "database.js")).href;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// 一次"上传"= 路由里对 db 的那两次调用（novels.js: insertNovel → insertChapters）
// createdAt 由客户端带来：重传时它可能与库里已存的值不同，用来验"created_at 不被改写"
const UPLOAD = `
  const upload = (title, updatedAt, createdAt) => {
    mod.insertNovel({
      id: "book-1", title, author: "作者", fileName: "book.txt", fileFormat: "txt",
      totalChars: 20, chapterCount: 2, createdAt, updatedAt,
    });
    mod.insertChapters([
      { id: "book-1-ch0", novelId: "book-1", index: 0, title: "第一章", content: "aa", startOffset: 0, endOffset: 2 },
      { id: "book-1-ch1", novelId: "book-1", index: 1, title: "第二章", content: "bb", startOffset: 2, endOffset: 4 },
    ]);
  };
`;

const CHILD = `
  (async () => {
    const mod = await import(${JSON.stringify(dbModuleUrl)});
    const sqlite = mod.db;
    const count = (sql, ...a) => sqlite.prepare(sql).get(...a).c;
    ${UPLOAD}

    // ── 首传：两个人加入书架，并各自产出派生数据 ──
    upload("书（首传）", 100, 1000);
    mod.joinNovel("alice", "book-1");
    mod.joinNovel("bob", "book-1");
    mod.upsertMap({ id: "map-1", novelId: "book-1", username: "alice", data: JSON.stringify({ places: ["酒馆"] }), createdAt: 1, updatedAt: 1, deleted: 0 });
    mod.upsertGraph({ id: "graph-1", novelId: "book-1", username: "alice", data: JSON.stringify({ nodes: ["甲"] }), createdAt: 1, updatedAt: 1, deleted: 0 });
    sqlite.prepare("INSERT INTO rag_indices (novel_id, engine, status, chunks_json, chunk_count, source_fingerprint) VALUES ('book-1','tfidf','ready','[]',3,'fp-1')").run();
    mod.upsertSummary({ id: "sum-1", novelId: "book-1", chapterId: "book-1-ch0", chapterTitle: "第一章", content: "第一章的总结", tokensUsed: 5, createdAt: 1, updatedAt: 1, type: "chapter", username: "alice" });

    const before = {
      chapters: count("SELECT COUNT(*) c FROM chapters"),
      members: count("SELECT COUNT(*) c FROM user_novels"),
      maps: count("SELECT COUNT(*) c FROM maps"),
      graphs: count("SELECT COUNT(*) c FROM graphs"),
      rag: count("SELECT COUNT(*) c FROM rag_indices"),
    };

    // ── 二次上传（孤儿补传就是这个形状：同 id 再入库一次） ──
    upload("书（重传）", 200, 7777);
    const after = {
      chapters: count("SELECT COUNT(*) c FROM chapters"),
      members: count("SELECT COUNT(*) c FROM user_novels"),
      maps: count("SELECT COUNT(*) c FROM maps"),
      graphs: count("SELECT COUNT(*) c FROM graphs"),
      rag: count("SELECT COUNT(*) c FROM rag_indices"),
    };
    const members = sqlite.prepare("SELECT username FROM user_novels WHERE novel_id='book-1' ORDER BY username").all().map((r) => r.username);
    const mapData = (mod.getMaps("alice", "book-1")[0] || {}).data;
    const summarySurvives = count("SELECT COUNT(*) c FROM summaries");

    // ── 第三次：幂等，不得"第一次重传删、第二次不删" ──
    upload("书（再传）", 300, 8888);
    const third = {
      members: count("SELECT COUNT(*) c FROM user_novels"),
      maps: count("SELECT COUNT(*) c FROM maps"),
      rag: count("SELECT COUNT(*) c FROM rag_indices"),
    };
    const novel = mod.getNovel("book-1");

    // ㊀ 退仓那条腿（制作人 2026-10-12 口径：rag_indices 跟着小说正文走——正文不被删它就不被删，
    // 只有 admin 那条 deleteNovel 删得动；leave 只是"从这台书架取下"）。这里不按源码扫（源码里
    // 少一行 SQL 是静默的），直接在真 SQLite 上打这两发，读"被写过的那些行"本身：
    // 六张按人记的表、那张按书共享的索引、书库那一行。
    // ⚠ 这一段整块待在 CHILD 的模板字面量里，所以**不许出现反引号**（出现就把外层字符串截断了）。
    mod.upsertNote({ id: "note-1", novelId: "book-1", chapterId: "book-1-ch0", chapterTitle: "第一章", username: "alice", content: "alice 的笔记", source: "manual", sourceLabel: "手动", createdAt: 1, updatedAt: 1, deleted: 0 });
    mod.saveProgress("alice", "book-1", "book-1-ch1", 1, 1);
    mod.saveProgress("bob", "book-1", "book-1-ch0", 0, 1);
    // bob 那格要**六张表都有行**：K3 砍出来的形状是"某一发漏掉 username 过滤"，只有一张表有样本时那条负向臂是空的（坑 115／171）
    mod.upsertNote({ id: "note-2", novelId: "book-1", chapterId: "book-1-ch0", chapterTitle: "第一章", username: "bob", content: "bob 的笔记", source: "manual", sourceLabel: "手动", createdAt: 1, updatedAt: 1, deleted: 0 });
    mod.upsertMap({ id: "map-2", novelId: "book-1", username: "bob", data: JSON.stringify({ places: ["码头"] }), createdAt: 1, updatedAt: 1, deleted: 0 });
    mod.upsertGraph({ id: "graph-2", novelId: "book-1", username: "bob", data: JSON.stringify({ nodes: ["乙"] }), createdAt: 1, updatedAt: 1, deleted: 0 });
    mod.upsertSummary({ id: "sum-2", novelId: "book-1", chapterId: "book-1-ch0", chapterTitle: "第一章", content: "bob 那一章的总结", tokensUsed: 5, createdAt: 1, updatedAt: 1, type: "chapter", username: "bob" });
    // 第八轮 P1：user_novels 不再删行——leave 落 left_at 墓碑。内容五张表与 join 行分开数，
    // user_novels 的活跃行与墓碑行也分开数（旧行形状把六张表加总清零，墓碑落场后恒为 1）。
    const PER_USER_TABLES = ["summaries", "notes", "maps", "graphs", "reading_progress"];
    const perUser = (who) => count("SELECT " + PER_USER_TABLES
      .map((t) => "(SELECT COUNT(*) FROM " + t + " WHERE username=?)").join(" + ") + " AS c",
      who, who, who, who, who);
    const joinsOf = (who) => ({
      active: count("SELECT COUNT(*) c FROM user_novels WHERE username=? AND left_at IS NULL", who),
      tombstones: count("SELECT COUNT(*) c FROM user_novels WHERE username=? AND left_at IS NOT NULL", who),
    });

    const leaveBefore = { aliceContent: perUser("alice"), aliceJoins: joinsOf("alice"), bobContent: perUser("bob"), bobJoins: joinsOf("bob"), rag: count("SELECT COUNT(*) c FROM rag_indices") };
    mod.leaveNovel("alice", "book-1");
    const afterLeave = {
      aliceContent: perUser("alice"), aliceJoins: joinsOf("alice"),
      bobContent: perUser("bob"), bobJoins: joinsOf("bob"),
      rag: count("SELECT COUNT(*) c FROM rag_indices"),
      novel: !!mod.getNovel("book-1"),
    };
    // 正控臂（坑 115）：上面那句"索引还在"要成立，我的读手必须能在**另一条路径**上数到它没了
    mod.deleteNovel("book-1");
    const afterDelete = { rag: count("SELECT COUNT(*) c FROM rag_indices"), novel: !!mod.getNovel("book-1") };

    console.log("RESULT=" + JSON.stringify({
      before, after, third, members, mapData, summarySurvives,
      title: novel && novel.title, createdAt: novel && novel.createdAt, updatedAt: novel && novel.updatedAt,
      leaveBefore, afterLeave, afterDelete,
    }));
    process.exit(0);
  })().catch((e) => { console.error("CHILD_CRASH=" + (e && e.stack ? e.stack : e)); process.exit(9); });
`;

let parsed = null;
try {
  const r = spawnSync(process.execPath, ["-e", CHILD], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, NOVEL_READER_DB_PATH: DB_PATH, NOVEL_READER_BACKUP_DIR: path.join(workDir, "backups") },
  });
  const out = (r.stdout || "") + (r.stderr || "");
  const line = out.match(/^RESULT=(.*)$/m);
  if (line) parsed = JSON.parse(line[1]);
  check("补传链路全程不抛错", r.status === 0, out.replace(/\s+/g, " ").slice(0, 180));
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}

if (!parsed) {
  console.log("\n探针结果：0/1 通过（子进程没给出数据，按失败算）");
  process.exit(1);
}

const { before, after, third, members, mapData, summarySurvives, title, createdAt, updatedAt, leaveBefore, afterLeave, afterDelete } = parsed;
check("前置条件：首传后五张表都有数据", before.chapters === 2 && before.members === 2 && before.maps === 1 && before.graphs === 1 && before.rag === 1,
  JSON.stringify(before));
check("重传后两位成员的书架关系都还在", after.members === 2 && members.join(",") === "alice,bob", `user_novels=${after.members} [${members.join(",")}]`);
check("重传后 alice 的地图还在（内容未变）", after.maps === 1 && mapData === JSON.stringify({ places: ["酒馆"] }), `maps=${after.maps} data=${mapData}`);
check("重传后人物关系图还在", after.graphs === 1, `graphs=${after.graphs}`);
check("重传后服务端 RAG 索引还在", after.rag === 1, `rag_indices=${after.rag}`);
check("重传后章节仍可正常读到", after.chapters === 2, `chapters=${after.chapters}`);
check("第三次重传同样不删派生数据（幂等）", third.members === 2 && third.maps === 1 && third.rag === 1, JSON.stringify(third));
check("元数据以后到那次为准（正文重传生效）", title === "书（再传）" && updatedAt === 300, `title=${title} updatedAt=${updatedAt}`);
check("created_at 不被重传改写", createdAt === 1000, `createdAt=${createdAt}`);
check("无 FK 级联的 summaries 不受影响", summarySurvives === 1, `summaries=${summarySurvives}`);

// ── ㊀ 退仓那条腿：`leave` 只清这台自己的账，按书共享的 RAG 索引跟着**正文**走（制作人 2026-10-12）──
check("前置条件：leave 之前 alice 与 bob 各有一叠按人记的行", leaveBefore.aliceContent >= 4 && leaveBefore.aliceJoins.active >= 1 && leaveBefore.bobContent >= 2 && leaveBefore.bobJoins.active >= 1 && leaveBefore.rag === 1,
  JSON.stringify(leaveBefore));
check("leave 把 alice 名下五张内容表清干净", afterLeave.aliceContent === 0, `summaries+notes+maps+graphs+reading_progress=${afterLeave.aliceContent}`);
check("leave 落下账号级删除墓碑（第八轮 P1：行不删、left_at 落戳，挡住另一台的自动 join）", afterLeave.aliceJoins.tombstones === 1 && afterLeave.aliceJoins.active === 0,
  `user_novels 墓碑=${afterLeave.aliceJoins.tombstones} 活跃=${afterLeave.aliceJoins.active}`);
check("leave 不许碰 bob 那一格（㊀-D 跨用户红线）", afterLeave.bobContent === leaveBefore.bobContent && afterLeave.bobJoins.active === leaveBefore.bobJoins.active && afterLeave.bobJoins.tombstones === 0,
  `bob 内容: ${leaveBefore.bobContent} -> ${afterLeave.bobContent}；join: ${leaveBefore.bobJoins.active} -> ${afterLeave.bobJoins.active}（墓碑 ${afterLeave.bobJoins.tombstones}）`);
check("leave 之后服务端 RAG 索引照旧在（它按书共享，不按人）", afterLeave.rag === 1, `rag_indices=${afterLeave.rag}`);
check("leave 不删服务器书库里的那本书本身", afterLeave.novel === true, `novels 那一行还在＝${afterLeave.novel}`);
check("正控：admin 那条 deleteNovel 会把索引连着正文一起带走（同生同死）", afterDelete.rag === 0 && afterDelete.novel === false,
  `rag_indices=${afterDelete.rag} novel=${afterDelete.novel}`);

const failed = results.filter((x) => !x.ok);
console.log(`\n探针结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
