/**
 * 后端 `novels.content_hash` 探针（文档 §54，制作人 2026-10-10「一起做」）。
 *
 * 这一支要钉的是三件"单测与浏览器档都够不着"的事：
 * 1. **旧库升上来有没有这一列**——本仓库加列靠的是那排 `try { ALTER } catch {}`，
 *    空 catch 会把"没加成功"一起咽掉；所以先用**旧九列**建一只库、塞一行旧数据，
 *    再让 `database.js` 去升它，读回来的必须是"列有了、旧行还在、旧行那格是 NULL"。
 *    （只对新建的库验 CREATE TABLE 是假绿：那条路永远不会走 ALTER。）
 * 2. **fill-once**：`content_hash` 一经记下，后来的上传**不许改写**它（那是"这一份字节"的历史身份，
 *    改写会把别人按它挂着的进度／笔记那一格甩掉）；空着的时候才由下一次上传补上。
 * 3. **四处下发真的带得出这一格**：`listNovels`／`getNovel`／`listNovelsWithUserStatus` 三处都是
 *    显式列清单＋字段白名单，漏一处就等于"本机永远拿不到、自愈时也带不回指纹"（＝§54.1 那一洞的另外半边）。
 *
 * 全程只在系统临时目录建库，不碰 `server/data` 下他的真库。
 * 用法：node scripts/probe-novel-hash.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-novel-hash-probe-"));
const DB_PATH = path.join(workDir, "novels.db");
const dbModuleUrl = pathToFileURL(path.join(repoRoot, "server", "database.js")).href;
const hashModuleUrl = pathToFileURL(path.join(repoRoot, "server", "lib", "content-hash.mjs")).href;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

// ── 第一步：按**旧形状**（没有 content_hash 的九列）建库并塞一行旧数据 ──
// 这段照 `server/database.js:23-33` 改动前的原文抄，抄错一列就会让迁移臂假通过
{
  const raw = new Database(DB_PATH);
  raw.exec(`
    CREATE TABLE novels (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT,
      file_name TEXT,
      file_format TEXT DEFAULT 'txt',
      total_chars INTEGER DEFAULT 0,
      chapter_count INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 0,
      updated_at INTEGER DEFAULT 0
    );
    INSERT INTO novels (id, title, file_name, total_chars, chapter_count, created_at, updated_at)
      VALUES ('legacy-1', '升级前就在的那本', 'legacy.txt', 100, 2, 111, 222);
  `);
  const cols = raw.prepare("PRAGMA table_info(novels)").all().map((c) => c.name);
  raw.close();
  check("前置：手工建的旧库确实**没有** content_hash 这一列", !cols.includes("content_hash"), cols.join(","));
}

// ── 第二步：让 database.js 去升这只库，并在同一只子进程里把三件事实读回来 ──
const CHILD = `
  (async () => {
    const db = await import(${JSON.stringify(dbModuleUrl)});
    const { sanitizeContentHash } = await import(${JSON.stringify(hashModuleUrl)});
    const cols = db.db.prepare("PRAGMA table_info(novels)").all().map((c) => c.name);
    const legacy = db.getNovel('legacy-1');

    const base = { author: null, fileName: "n1.txt", fileFormat: "txt", totalChars: 100, chapterCount: 2, createdAt: 1 };
    const put = (over) => db.insertNovel({ id: "n1", title: "指纹测试书", ...base, ...over, updatedAt: Date.now() });
    put({});                       // 客户端没送指纹（升级前的旧客户端）
    put({ contentHash: ${JSON.stringify(HASH_A)} });  // 第一次带上
    const afterA = db.getNovel("n1")?.contentHash;
    put({ contentHash: ${JSON.stringify(HASH_B)} });  // 第二次带另一枚 ⇒ 该纹丝不动
    const afterB = db.getNovel("n1")?.contentHash;
    put({});                        // 第三次干脆没送 ⇒ 也不该被抹空
    const afterNone = db.getNovel("n1")?.contentHash;

    // 空着的那格下发出来该是 null（不是 undefined、更不是抛错）
    db.insertNovel({ id: "n2", title: "没指纹的一本", author: null, fileName: "n2.txt", fileFormat: "txt",
      totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1 });
    const listed = db.listNovels().find((n) => n.id === "n1");
    const withUser = db.listNovelsWithUserStatus("alice").find((n) => n.id === "n1");
    const emptyOne = db.listNovels().find((n) => n.id === "n2");

    console.log("RESULT=" + JSON.stringify({
      cols, legacy: legacy ? { title: legacy.title, contentHash: legacy.contentHash === undefined ? "<字段缺席>" : legacy.contentHash } : null,
      afterA, afterB, afterNone,
      fromList: listed ? listed.contentHash : "<listNovels 读不到>",
      fromWithUser: withUser ? withUser.contentHash : "<listNovelsWithUserStatus 读不到>",
      emptyHash: emptyOne ? emptyOne.contentHash : "<n2 读不到>",
      // 外部输入那一格：只认 64 位小写十六进制，其余一律落 NULL
      sane: [
        sanitizeContentHash(${JSON.stringify(HASH_A)}),
        sanitizeContentHash("A".repeat(64)),
        sanitizeContentHash("abc"),
        sanitizeContentHash(null),
        sanitizeContentHash(42),
        sanitizeContentHash(${JSON.stringify(HASH_A)} + "g"),
      ],
    }));
  })().catch((e) => { console.log("ERR=" + (e && e.stack ? e.stack : e)); process.exit(3); });
`;

let parsed = null;
try {
  const r = spawnSync(process.execPath, ["-e", CHILD], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, NOVEL_READER_DB_PATH: DB_PATH, NOVEL_READER_BACKUP_DIR: path.join(workDir, "backups") },
  });
  const out = (r.stdout || "") + (r.stderr || "");
  const line = out.match(/^RESULT=(.*)$/m);
  if (line) parsed = JSON.parse(line[1]);
  else check("子进程给出数据", false, out.replace(/\s+/g, " ").slice(0, 260));
  check("补跑链路与迁移全程不抛错", r.status === 0, out.replace(/\s+/g, " ").slice(0, 200));
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}

if (parsed) {
  check("旧库升上来有 content_hash 这一列（ALTER 那条路真走通了，不是 CREATE TABLE 顺手给的）",
    parsed.cols.includes("content_hash"), parsed.cols.join(","));
  check("升级不动旧行：标题还在、那一格是 NULL（＝这台不知道它的指纹）",
    parsed.legacy && parsed.legacy.title === "升级前就在的那本" && parsed.legacy.contentHash === null, JSON.stringify(parsed.legacy));
  check("客户端第一次送上来就补进去", parsed.afterA === HASH_A, String(parsed.afterA).slice(0, 16));
  check("第二次带**另一枚**不许改写（fill-once：身份属于这一份字节，不是后到的赢）",
    parsed.afterB === HASH_A, `读到 ${String(parsed.afterB).slice(0, 8)}…，送的是 ${HASH_B.slice(0, 8)}…`);
  check("第三次干脆没送也不许把已有那枚抹空", parsed.afterNone === HASH_A, String(parsed.afterNone).slice(0, 16));
  check("listNovels 带得出这一格", parsed.fromList === HASH_A, String(parsed.fromList).slice(0, 16));
  check("listNovelsWithUserStatus（书架那一份列表）带得出这一格", parsed.fromWithUser === HASH_A, String(parsed.fromWithUser).slice(0, 16));
  check("没指纹的行下发出来是 null 而不是 undefined／抛错", parsed.emptyHash === null, JSON.stringify(parsed.emptyHash));
  check("外部输入那格只认 64 位小写十六进制（大写／短串／非串／多一位都不存）",
    parsed.sane[0] === HASH_A && parsed.sane.slice(1).every((v) => v === null), JSON.stringify(parsed.sane.map((v) => (v === null ? "null" : String(v).slice(0, 6)))));
}

const failed = results.filter((x) => !x.ok);
console.log(`\n探针结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
