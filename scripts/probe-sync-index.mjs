/**
 * 同步增量查询走索引探针（2026-10-17 性能审查丙）
 *
 * gatherSyncData 的四张表（summaries/notes/maps/graphs）按 (username, updated_at) 增量拉，
 * 建索引之前 username 领头的查询用不上任何索引 ⇒ 每次同步回合（30 秒一轮）全表扫，
 * 且 better-sqlite3 同步执行会阻塞整个事件循环。
 *
 * 判据四条（EXPLAIN QUERY PLAN 原文逐条核，不数行数）：
 *   1. 四张表的增量查询（username=? AND updated_at>?）全部命中对应的 *_user_updated 索引
 *   2. 计划里不许出现 SCAN <表>（全表扫）
 *   3. 老库形状（先建表后补索引的顺序无关）下同样命中——本探针的库就是普通空库，
 *      database.js 自己把 schema 跑齐，等价于"老库升级后再启动"的那条路
 *   4. 全量支（username=? 无 updated_at）同样命中（合并腿走的是它）
 *
 * 用法：node scripts/probe-sync-index.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-syncidx-probe-"));
// 必须在 import database.js 之前设：那边的 DB_PATH 在模块加载时就定死
// （data-paths 的 resolveDataDir 也是模块级读 env）。隔壁 probe-maps-key 走子进程
// 是同一个原因。探针用完即删，绝不碰 server/data。
process.env.NOVEL_READER_DB_PATH = path.join(workDir, "novels.db");
const dbModuleUrl = pathToFileURL(path.join(repoRoot, "server", "database.js")).href;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const { db } = await import(dbModuleUrl);

// ── 0. maps 的增量 SQL 直接从产品源码里抠（R6H-1）──
// 这张探针原先四条 SQL 全是自己写死的——maps 那行还漂成了 `updated_at = ?`（产品发的是
// `> ?`）。`=` 与 `>` 恰好都命中同一把索引，旧探针就一直绿：它核的是自己的字符串，不是
// 产品实发的 SQL，产品这条腿漂成任何形状它都不红。现在 maps 这张最容易抄错的直接读
// database.js 源文：产品改了形状 ⇒ 探针要么跟着新形状跑 EXPLAIN，要么当场炸（不许悄悄少测）。
const dbSrc = fs.readFileSync(path.join(repoRoot, "server", "database.js"), "utf8");
const mapsIncremental = dbSrc.match(/FROM maps WHERE username = \? AND updated_at (=|>|>=|<=|<) \?/);
if (!mapsIncremental) {
  throw new Error("[probe-sync-index] database.js 的 maps 增量查询找不到（产品改了形状）：这张探针要跟着改，不许悄悄跳过");
}
if (mapsIncremental[1] !== ">") {
  check("maps 增量查询的语义还是「晚于水位」", false, `database.js 里抓到的是 updated_at ${mapsIncremental[1]} ?`);
}

const QUERIES = [
  ["summaries", "SELECT id FROM summaries WHERE username = ? AND updated_at > ?"],
  ["notes", "SELECT id FROM notes WHERE username = ? AND updated_at > ?"],
  ["maps", `SELECT id FROM maps WHERE username = ? AND updated_at ${mapsIncremental[1]} ?`],
  ["graphs", "SELECT id FROM graphs WHERE username = ? AND updated_at > ?"],
];

// ── 1. 四张增量查询全部命中各自的 *_user_updated 索引 ──
let allIndexed = true;
const plans = [];
for (const [table, sql] of QUERIES) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("someone", 1);
  const detail = rows.map((r) => r.detail).join(" | ");
  plans.push(`${table}: ${detail}`);
  const hit = rows.some((r) => r.detail.includes(`idx_${table}_user_updated`));
  if (!hit) allIndexed = false;
}
check("四张表的增量查询都命中 (username, updated_at) 索引", allIndexed, plans.join("  "));

// ── 2. 计划里不许出现全表扫 ──
const scanHits = plans.filter((p) => /SCAN \w+(?!_)/.test(p) && !p.includes("USING")).length;
check("EXPLAIN 计划里没有 SCAN <表>（全表扫）", scanHits === 0, scanHits ? plans.join("  ") : "");

// ── 3. 全量支（只按 username，不带 updated_at）也命中 ──
const fullBranch = QUERIES.map(([table]) => {
  const rows = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE username = ?`).all("someone");
  return { table, detail: rows.map((r) => r.detail).join(" | ") };
});
const fullAllIndexed = fullBranch.every(({ table, detail }) => detail.includes(`idx_${table}_user_updated`));
check("全量支（只按 username）也命中索引", fullAllIndexed, fullBranch.map((f) => `${f.table}: ${f.detail}`).join("  "));

// ── 4. 真数据下行为不变：种两用户各行，增量拉只回本人在窗口内的 ──
const now = Date.now();
const insS = db.prepare("INSERT INTO summaries (id, novel_id, chapter_id, username, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
insS.run("s-alice", "n1", "n1-ch0", "alice", "甲的摘要", now, now);
insS.run("s-alice-old", "n1", "n1-ch0", "alice", "甲的旧摘要", now - 90_000, now - 90_000);
insS.run("s-bob", "n1", "n1-ch0", "bob", "乙的摘要", now, now);
const { gatherSyncData } = await import(dbModuleUrl);
const inc = gatherSyncData("alice", now - 60_000);
// 下界被 SYNC_SINCE_SKEW_MS 故意放宽 24 小时（慢钟保护，database.js 顶部注释）：
// 90 秒前的旧行**应该**回来，bob 的（另一用户）不许回来。判的是过滤维度，不是窗口精度。
check("增量拉只含本人的行（bob 的不许进来；下界按 24h 放宽是口径，90 秒前的旧行在）",
  inc.summaries.length === 2 && inc.summaries.every((s) => s.username === "alice") && inc.summaries.some((s) => s.id === "s-alice"),
  `回 ${inc.summaries.length} 行：${inc.summaries.map((s) => s.id).join(",")}`);
const full = gatherSyncData("alice", 0);
check("全量拉（since=0）回本人全部行", full.summaries.length === 2,
  `回 ${full.summaries.length} 行`);

// 关掉 database.js 打开的句柄再删目录：Windows 上句柄没放 rmSync 会 EBUSY（隔壁探针同款）
db.close();
fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
const failed = results.filter((r) => !r.ok);
console.log(`\n探针结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
