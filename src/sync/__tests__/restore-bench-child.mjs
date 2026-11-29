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
  await new Promise((r) => { setTimeout(r, 1500); });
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

if (arm === "nosnap") {
  db.insertNovel({ id: "live-1", title: "快照失败也要活着", author: null, fileName: "e.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  const backupPath = await db.createBackup();
  // 预测 snapshot 文件名：固定时间与随机后缀，然后在那个位置摆一只目录，
  // 让 db.backup 打不开目的地（比改权限可靠，Windows 上 chmod 不挡写）
  const RealDate = Date;
  const fixed = new RealDate("2026-01-01T00:00:00.000Z");
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixed.getTime()])); }
    static now() { return fixed.getTime(); }
  };
  const realRandom = Math.random;
  Math.random = () => 0.5;
  const ts = new RealDate(fixed.getTime()).toISOString().replace(/[:.]/g, "-").slice(0, 23);
  const snapshotDir = path.join(path.dirname(backupPath), `snapshot-${ts}-i.db`);
  fs.mkdirSync(snapshotDir);
  try {
    await db.restoreBackup(path.basename(backupPath));
    out.unexpected = "restore 没因快照失败中止";
  } catch (e) {
    out.rejected = String(e?.message ?? e);
  }
  Math.random = realRandom;
  globalThis.Date = RealDate;
  out.liveStillThere = !!db.getNovel("live-1");
  try {
    db.insertNovel({ id: "live-2", title: "快照失败后还能写", author: null, fileName: "f.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
    out.stillWritable = true;
  } catch { out.stillWritable = false; }
  out.isRestoring = db.isRestoringBackup();
  out.stagingGone = !fs.existsSync(process.env.BENCH_DB_PATH + ".restoring");
  out.backupExists = fs.existsSync(backupPath);
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  process.exit(0);
}

if (arm === "snaphalf") {
  // 第九轮 P2-4：快照 db.backup 写到一半才失败（落下半截 *.db 再 reject）——
  // 旧形状 catch 只翻旗不清理，listBackups 会把半截快照列进可恢复名单。
  db.insertNovel({ id: "live-1", title: "快照半截失败也要活着", author: null, fileName: "e.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  const backupPath = await db.createBackup();
  const realBackupFn = db.db.backup.bind(db.db);
  let halfPath = null;
  db.db.backup = async (dest) => {
    halfPath = dest;
    fs.writeFileSync(dest, Buffer.from("SQLite format 3\0" + "half".repeat(16))); // 半截库：头对、内容断
    throw new Error("模拟快照写一半时 I/O 失败");
  };
  try {
    await db.restoreBackup(path.basename(backupPath));
    out.unexpected = "restore 没因快照失败中止";
  } catch (e) {
    out.rejected = String(e?.message ?? e);
  }
  db.db.backup = realBackupFn;
  out.halfPath = halfPath;
  out.halfResidue = halfPath ? fs.existsSync(halfPath) : false;
  // 只看这一趟的半截快照是否进了 listBackups 的名单（同目录里别的臂留下的完整快照不算）
  out.halfListed = halfPath ? fs.readdirSync(path.dirname(backupPath)).includes(path.basename(halfPath)) : false;
  out.liveStillThere = !!db.getNovel("live-1");
  out.isRestoring = db.isRestoringBackup();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  process.exit(0);
}

if (arm === "swapfail") {
  db.insertNovel({ id: "keep-1", title: "换库失败前的书", author: null, fileName: "g.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  const backupPath = await db.createBackup();
  db.insertNovel({ id: "after-backup", title: "备份后新增的书", author: null, fileName: "h.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  // 只打坏 swap 那一步（dest 是主库路径）：快照的 tmp→.db 改名必须照常成功，
  // 否则这臂量的是"快照失败"而不是"换库失败"（第九轮 P2-4 快照也走 rename 了）。
  const fsDefault = (await import("node:fs")).default;
  const realRename = fsDefault.renameSync;
  const swapTarget = path.resolve(process.env.BENCH_DB_PATH);
  fsDefault.renameSync = (src, dest) => {
    if (path.resolve(String(dest)) === swapTarget) throw new Error("simulated rename failure");
    return realRename(src, dest);
  };
  try {
    await db.restoreBackup(path.basename(backupPath));
    out.unexpected = "restore 没因换库失败中止";
  } catch (e) {
    out.rejected = String(e?.message ?? e);
  }
  fsDefault.renameSync = realRename;
  const Database = (await import("better-sqlite3")).default;
  const fresh = new Database(process.env.BENCH_DB_PATH, { readonly: true });
  out.novels = fresh.prepare("select id from novels order by id").all();
  fresh.close();
  out.stagingGone = !fs.existsSync(process.env.BENCH_DB_PATH + ".restoring");
  out.isRestoring = db.isRestoringBackup();
  out.snapshotExists = fs.readdirSync(path.dirname(backupPath)).some((f) => f.startsWith("snapshot-") && f.endsWith(".db"));
  out.backupExists = fs.existsSync(backupPath);
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  // 产品在换库失败分支安排 exit(1)；若它没退，这里 1.5s 后自己退，父进程按退出码判红
  await new Promise((r) => { setTimeout(r, 1500); });
  process.exit(0);
}

if (arm === "race") {
  db.insertNovel({ id: "keep-1", title: "并发恢复只留备份那份", author: null, fileName: "i.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  const backupPath = await db.createBackup();
  db.insertNovel({ id: "after-backup", title: "并发期间该消失", author: null, fileName: "j.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });

  const wrap = (p) => p.then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e?.message ?? e) }));
  // 三发同步打进去：第一发 restore 在第一个 await 前就占锁，后两发必须立即被拒
  const p1 = wrap(db.restoreBackup(path.basename(backupPath)));
  const p2 = wrap(db.restoreBackup(path.basename(backupPath)));
  let backupResult;
  try { await db.createBackup(); backupResult = { ok: true }; }
  catch (e) { backupResult = { ok: false, error: String(e?.message ?? e) }; }
  const r1 = await p1;
  const r2 = await p2;

  const Database = (await import("better-sqlite3")).default;
  const fresh = new Database(process.env.BENCH_DB_PATH, { readonly: true });
  out.afterRestoreNovels = fresh.prepare("select id from novels order by id").all();
  fresh.close();
  out.race = {
    restore1: r1,
    restore2: r2,
    backup: backupResult,
    stagingGone: !fs.existsSync(process.env.BENCH_DB_PATH + ".restoring"),
    isRestoring: db.isRestoringBackup(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  await new Promise((r) => { setTimeout(r, 1500); });
  process.exit(0);
}

if (arm === "snapwindow") {
  db.insertNovel({ id: "keep-1", title: "快照窗里的书", author: null, fileName: "k.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: now, updatedAt: now });
  const backupPath = await db.createBackup();
  const realBackup = db.db.backup.bind(db.db);
  // 把快照拖慢：恢复旗必须在 db.backup 还开着的时候就挂上（否则这一段写入会被换库吞掉）
  db.db.backup = async (dest) => {
    out.duringSnapshot = db.isRestoringBackup();
    await new Promise((r) => { setTimeout(r, 300); });
    return realBackup(dest);
  };
  const p = db.restoreBackup(path.basename(backupPath));
  await new Promise((r) => { setTimeout(r, 80); });
  out.flagDuring = db.isRestoringBackup();
  await p;
  out.flagAfter = db.isRestoringBackup();
  const Database = (await import("better-sqlite3")).default;
  const fresh = new Database(process.env.BENCH_DB_PATH, { readonly: true });
  out.novels = fresh.prepare("select id from novels order by id").all();
  fresh.close();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  await new Promise((r) => { setTimeout(r, 1500); });
  process.exit(0);
}

// 未知 arm
fs.writeFileSync(OUT, JSON.stringify({ error: `unknown arm ${arm}` }, null, 2));
process.exit(2);
