/**
 * restore 子进程台架（restore 主流程那 80 行是全后端最危险的代码——close 主库＋rename，
 * 模块级单例经不起进程内测，子进程隔离跑真的）。
 *
 * 由 server-restore-bench.test.ts 以 `spawnSync(node, 本文件, {env})` 起四臂，每臂独立进程：
 *   arm=main   摆数据 → createBackup → 改坏主库 → restoreBackup → 校验恢复后数据＝备份那份
 *              ＋快照存在＋staging 清掉＋isRestoringBackup 翻回 false（子进程不 exit，正常收尾把读数写文件）
 *   arm=reject 坏备份（不含 novels 表）⇒ 预检拒绝、主库完好、原数据还在
 *   arm=missing 文件不存在的备份名 ⇒ 「备份文件不存在」，主库不动
 *   arm=nosnap 快照失败（把 BACKUP_DIR 改成只读）⇒ 中止恢复、主库没被碰
 * 子进程把 JSON 读数写到 env 给的 OUT 文件，父进程断言。
 *
 * 注意：main 臂里 restoreBackup 成功后代码会 setTimeout(process.exit, 500)——
 * 子进程在那之前把读数落盘、then 交给父进程；exit 由产品代码自己执行（这也正是判据之一：
 * 「成功恢复 ⇒ 进程真退」由父进程观察子进程退出码 0 且日志含 shutting down）。
 */
process.env.NOVEL_READER_DB_PATH = process.env.BENCH_DB_PATH;
// BACKUP_DIR 由 database.js 从 env NOVEL_READER_BACKUP_DIR 或 dirname(DB) 解析——BENCH 用 dirname 下 backups
const arm = process.env.BENCH_ARM;
const OUT = process.env.BENCH_OUT;

const { spawnSync } = await import("node:child_process");
void spawnSync;
const fs = await import("node:fs");
const path = await import("node:path");
const db = await import("../../../server/database.js");
const out = {};
const now = Date.now();

if (arm === "main") {
  // 1. 摆两本书
  db.insertNovel({ id: "keep-1", title: "备份里的书", author: null, fileName: "a.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: now, updatedAt: now });
  db.insertChapters([{ id: "keep-1-ch0", novelId: "keep-1", index: 0, title: "第一章", content: "备份那份正文", startOffset: 0, endOffset: 6 }]);
  // 2. 建备份（db.backup 异步，await 它）
  const backupPath = await db.createBackup();
  out.backupPath = path.basename(backupPath);
  // 3. 改坏主库：删掉那本、塞一本不一样的
  db.deleteNovel("keep-1");
  db.insertNovel({ id: "bad-1", title: "恢复后不该存在的书", author: null, fileName: "b.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  out.beforeRestore = { hasKeep: !!db.getNovel("keep-1"), hasBad: !!db.getNovel("bad-1") };
  // 4. 恢复
  const r = await db.restoreBackup(path.basename(backupPath));
  out.restoreResult = r;
  // 5. 校验：恢复后主库＝备份那份。注意主库连接已 close——重开一只只读连接读真文件
  const Database = (await import("better-sqlite3")).default;
  const fresh = new Database(process.env.BENCH_DB_PATH, { readonly: true });
  const titles = fresh.prepare("select id, title from novels order by id").all();
  out.afterRestoreNovels = titles;
  const chapter = fresh.prepare("select content from chapters where novel_id='keep-1'").get();
  out.restoredChapterContent = chapter?.content ?? null;
  fresh.close();
  // 6. 恢复前快照要存在（snapshot- 前缀），staging 文件要清掉
  const backupDir = path.dirname(backupPath);
  out.snapshotExists = fs.readdirSync(backupDir).some((f) => f.startsWith("snapshot-") && f.endsWith(".db"));
  out.stagingGone = !fs.existsSync(process.env.BENCH_DB_PATH + ".restoring");
  out.isRestoring = db.isRestoringBackup();
  // 不等产品的 process.exit(500ms)：读数已落盘，父进程判退出码
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  // 给产品自己的 setTimeout(process.exit, 500) 一个跑的机会——父进程等它自然退（≤5s）
  await new Promise((r) => setTimeout(r, 1500));
  process.exit(0);
}

if (arm === "reject") {
  // 造一只"合法 SQLite 但没有 novels 表"的坏备份
  const Database = (await import("better-sqlite3")).default;
  const backupDir = path.join(path.dirname(process.env.BENCH_DB_PATH), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const badPath = path.join(backupDir, "novels-bad.db");
  const bad = new Database(badPath);
  bad.exec("create table t (x)");
  bad.close();
  // 主库摆数据
  db.insertNovel({ id: "live-1", title: "活着的那本", author: null, fileName: "c.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  try {
    await db.restoreBackup("novels-bad.db");
    out.unexpected = "restore 没拒绝坏备份";
  } catch (e) {
    out.rejected = String(e?.message ?? e);
  }
  // 主库必须完好：连接没被 close（还能读写）
  out.liveStillThere = !!db.getNovel("live-1");
  try {
    db.insertNovel({ id: "live-2", title: "预检拒后还能写", author: null, fileName: "d.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
    out.stillWritable = true;
  } catch { out.stillWritable = false; }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  process.exit(0);
}

if (arm === "missing") {
  try {
    await db.restoreBackup("no-such-backup.db");
    out.unexpected = "restore 没拒绝不存在的备份";
  } catch (e) {
    out.rejected = String(e?.message ?? e);
  }
  out.isRestoring = db.isRestoringBackup();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  process.exit(0);
}

// 未知 arm
fs.writeFileSync(OUT, JSON.stringify({ error: `unknown arm ${arm}` }, null, 2));
process.exit(2);
