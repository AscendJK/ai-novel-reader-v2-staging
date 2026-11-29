/**
 * server/database.js 备份/恢复/GC 分支补测（44.7% → 补）：
 * backupConfig 夹取与持久化、listBackups、deleteBackup 的文件名校验、cleanOldBackups
 * 双规则（超龄＋超量）、cleanupDeletedRecords 的 30 天窗、checkpointWAL。
 * 恢复主流程不测（它会 process.exit + close 主库——模块级单例经不起这一手），
 * 只测 restoreBackup 的文件名校验那一格（动主库之前的纯闸）。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "anr-backup-"));
(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_BACKUP_DIR = path.join(TMP, "backups");
// 第八轮顺带：数据目录一起指进临时区——旧形状 backup-config.json 落 server/data（测试污染生产数据目录）
(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DATA_DIR = TMP;
// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上（借 mergeAndSave 的 tableCounts 当行数口）
const syncHandler = await import("../../../server/sync-handler.js");

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => {
  try { fs.rmSync(path.join(TMP, "backups"), { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(path.join(TMP, "backup-config.json"), { force: true }); } catch { /* ignore */ }
});

describe("backupConfig", () => {
  // 第八轮 P1#11：上限从 720 降到 596——720×3600×1000 > 2^31-1，Node 把这种定时器
  // 压成 1ms（TimeoutOverflowWarning）＝每秒上千次全库备份风暴，且配置落盘重启仍犯。
  it("夹取边界：超上限到 50、intervalHours 上限 596（2^31-1ms 之内）", () => {
    const updated = db.setBackupConfig({ maxCount: 999, retainDays: 30, intervalHours: 5000 });
    expect(updated.maxCount).toBe(50);
    expect(updated.retainDays).toBe(30);
    expect(updated.intervalHours, "720 会溢出成 1ms 定时器").toBe(596);
    // 低于下限走「|| 保持当前」：不是夹到下限，是维持刚写入的值
    const kept = db.setBackupConfig({ maxCount: 0, retainDays: NaN, intervalHours: "abc" });
    expect(kept.maxCount).toBe(50);
    expect(kept.retainDays).toBe(30);
    expect(kept.intervalHours).toBe(596);
  });

  // 第九轮 P1-2：恢复成功＝进程 exit(75)，四只启动脚本只认这枚专用码自动拉起；
  // 文案改成「脚本启动的自动重启，手动 node 的自行重启」。断言防改回旧说法。
  describe("恢复文案与退出码契约一致", () => {
    it("database.js 恢复回执说清脚本自动重启、手动 node 自行重启", () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), "server/database.js"), "utf8");
      expect(src).toMatch(/自动重启/);
      expect(src).toMatch(/自行重启/);
      expect(src, "专用退出码必须在场").toMatch(/RESTART_EXIT_CODE\s*=\s*75/);
    });
    it("admin.html 不再把退出说成要手动重启（脚本启动的会自动回来）", () => {
      const html = fs.readFileSync(path.resolve(process.cwd(), "server/admin.html"), "utf8");
      expect(html).not.toMatch(/请手动重启/);
      expect(html).toMatch(/自动重启/);
    });
  });

  it("第八轮 P1#11：库里已落盘的 720 配置，读回也要钳到 596（重启仍风暴的口子）", () => {
    fs.writeFileSync(path.join(TMP, "backup-config.json"), JSON.stringify({ maxCount: 10, retainDays: 7, intervalHours: 720 }));
    expect(db.getBackupConfig().intervalHours, "读侧不钳的话，旧配置落盘过的机器重启即风暴").toBe(596);
    try { fs.rmSync(path.join(TMP, "backup-config.json"), { force: true }); } catch { /* ignore */ }
  });

  it("非数字输入 ⇒ 保持当前值不炸；读回的是「||」语义（非数字保持）", () => {
    const before = db.getBackupConfig();
    const updated = db.setBackupConfig({ maxCount: "abc", retainDays: undefined, intervalHours: NaN });
    expect(updated.maxCount).toBe(before.maxCount);
    try { fs.rmSync(path.join("server", "data", "backup-config.json"), { force: true }); } catch { /* ignore */ }
  });
});

describe("listBackups / deleteBackup", () => {
  it("目录不存在 ⇒ 空数组", () => {
    expect(db.listBackups()).toEqual([]);
  });

  it("摆两只 .db ＋一只杂文件 ⇒ 只列 .db，按时间新在前", async () => {
    fs.mkdirSync(path.join(TMP, "backups"), { recursive: true });
    const dir = path.join(TMP, "backups");
    const oldF = path.join(dir, "novels-old.db");
    const newF = path.join(dir, "novels-new.db");
    fs.writeFileSync(oldF, "x");
    await new Promise((r) => setTimeout(r, 30));
    fs.writeFileSync(newF, "y");
    fs.writeFileSync(path.join(dir, "notes.txt"), "z");
    const list = db.listBackups() as Array<{ filename: string }>;
    expect(list).toHaveLength(2);
    expect(list[0].filename).toBe("novels-new.db");
    expect(list[1].filename).toBe("novels-old.db");
  });

  it("deleteBackup 的文件名闸：路径穿越/目录分隔/非 .db 全拒", () => {
    for (const bad of ["../evil.db", "a/b.db", "a\\b.db", "novels.txt", "..db"]) {
      expect(() => db.deleteBackup(bad), `${bad} 该被拒`).toThrow("无效的文件名");
    }
  });

  it("deleteBackup：文件不存在点名；存在真删", () => {
    expect(() => db.deleteBackup("nope.db")).toThrow("备份文件不存在");
    const dir = path.join(TMP, "backups");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "gone-later.db"), "x");
    db.deleteBackup("gone-later.db");
    expect(fs.existsSync(path.join(dir, "gone-later.db"))).toBe(false);
  });
});

describe("cleanOldBackups（超龄＋超量双规则）", () => {
  it("超过 maxCount 的旧备份删掉，新的留下；超龄的也删", () => {
    db.setBackupConfig({ maxCount: 2, retainDays: 7, intervalHours: 24 });
    const dir = path.join(TMP, "backups");
    fs.mkdirSync(dir, { recursive: true });
    // **三只的 mtime 必须显式拉开**：`mtimeMs` 只到毫秒，三连写会撞同一毫秒；
    // 一旦相等，`sort((a,b) => b.mtime - a.mtime)` 的次序就退化成 `readdir` 的顺序
    // （Windows 是创建序、Linux 是目录哈希序）——2026-10-22 在 WSL 上就是这一格红：
    // 留下的成了 b1/b2、最新那只 b3 反被当成最旧删掉。判据要判的是规则，不是文件系统的时戳粒度。
    const now = Date.now();
    ["b1.db", "b2.db", "b3.db"].forEach((f, i) => {
      const p = path.join(dir, f);
      fs.writeFileSync(p, "x");
      const t = (now - (3 - i) * 1000) / 1000; // b1 最旧、b3 最新
      fs.utimesSync(p, t, t);
    });
    db.cleanOldBackups();
    const left = fs.readdirSync(dir).filter((f) => f.endsWith(".db"));
    expect(left).toHaveLength(2); // 最新的两只留下（b1 最旧被超量规则删）
    expect(left).toContain("b3.db");
  });

  it("目录不存在 ⇒ 什么都不做", () => {
    expect(() => db.cleanOldBackups()).not.toThrow();
  });

  it("第九轮 P3-5：强杀留下的超龄 .tmp 被回收，新的 .tmp 留着（写一半那趟还没放弃）", () => {
    db.setBackupConfig({ maxCount: 50, retainDays: 7, intervalHours: 24 });
    const dir = path.join(TMP, "backups");
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dir, "novels-old.db.tmp");
    const fresh = path.join(dir, "novels-fresh.db.tmp");
    fs.writeFileSync(old, "half");
    fs.writeFileSync(fresh, "half");
    const now = Date.now();
    fs.utimesSync(old, (now - 8 * 86_400_000) / 1000, (now - 8 * 86_400_000) / 1000);
    db.cleanOldBackups();
    expect(fs.existsSync(old), "超龄孤儿 .tmp 不许永久占盘").toBe(false);
    expect(fs.existsSync(fresh), "刚写一半的 .tmp 还在写，不能收").toBe(true);
  });
});

describe("cleanupDeletedRecords（30 天窗）", () => {
  it("软删超过 30 天的真删；没到窗的留着", () => {
    const username = `gc-${Date.now()}`;
    const novelId = `gc-${Date.now()}`;
    db.insertNovel({ id: novelId, title: "gc", author: null, fileName: "g.txt", fileFormat: "txt", totalChars: 1, chapterCount: 1, createdAt: 1, updatedAt: 1 });
    const old = Date.now() - 31 * 86_400_000;
    const fresh = Date.now();
    const base = { username, novelId, chapterId: "ch0", chapterTitle: "第1章", content: "x", tokensUsed: 0, type: "chapter", usedFallback: 0, truncated: 0, deleted: 1 };
    db.upsertSummary({ ...base, id: "gc-old", createdAt: old, updatedAt: old });
    db.upsertSummary({ ...base, id: "gc-new", createdAt: fresh, updatedAt: fresh });
    db.cleanupDeletedRecords();
    // 借 mergeAndSave 的 tableCounts 量行数：软删行也算 count ⇒ 恰 1 行（超窗那只被删、没到窗的留着）
    const counts = handlerTableCounts(username);
    expect(counts.summaries).toBe(1);
    // 再 GC 一次不炸（幂等）
    expect(() => db.cleanupDeletedRecords()).not.toThrow();
  });

  function handlerTableCounts(username: string): Record<string, number> {
    // mergeAndSave 空载荷时也会回 tableCounts——借它当只读行数口
    const res = syncHandler.mergeAndSave(username, {}, 0);
    return res.tableCounts as Record<string, number>;
  }
});

describe("checkpointWAL", () => {
  it(":memory: 上跑不炸", () => {
    expect(() => db.checkpointWAL()).not.toThrow();
  });
});

describe("createBackup 的同步抛与半截备份（第八轮 P2）", () => {
  it("恢复互斥窗内调用走 reject，不是 sync throw（.catch 接得住）", async () => {
    // restoreBackup 的同步段先把互斥旗立起来（inner 同步 throw 也要等一个微任务才落地）
    const inflight = db.restoreBackup("nonexistent.db").catch(() => "done");
    let syncThrown: unknown = null;
    let ret: Promise<unknown> | null = null;
    try {
      ret = db.createBackup() as Promise<unknown>;
    } catch (e) {
      syncThrown = e;
    }
    expect(syncThrown, "同步段失败必须走 reject：调用方全是 .catch()，sync throw 会绕过它炸进全局").toBeNull();
    await expect(ret).rejects.toThrow("正在恢复备份");
    expect(await inflight).toBe("done");
  });

  it("备份先落 .tmp、integrity_check 过了才用正式名；成功后不留 .tmp 残留", async () => {
    const p = (await db.createBackup()) as string;
    expect(p.endsWith(".db")).toBe(true);
    expect(fs.existsSync(p), "正式名在").toBe(true);
    const dir = path.join(TMP, "backups");
    expect(
      fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")),
      "改名成功后 .tmp 不许留",
    ).toEqual([]);
    // 正式文件本身是完整库：integrity ok 且 novels 表在——半截文件进不了正式名单
    // @ts-expect-error - better-sqlite3 无类型声明（后端原生模块，测试只按运行时用）
    const Database = (await import("better-sqlite3")).default;
    const probe = new Database(p, { readonly: true, fileMustExist: true });
    try {
      expect(probe.pragma("integrity_check", { simple: true })).toBe("ok");
      const { c } = probe.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='novels'").get();
      expect(c).toBeGreaterThan(0);
    } finally {
      probe.close();
    }
  });

  it("半截 .db 混进目录也恢复不了（恢复前的只读预检挡住）", async () => {
    fs.mkdirSync(path.join(TMP, "backups"), { recursive: true });
    fs.writeFileSync(path.join(TMP, "backups", "half.db"), "SQLite format 3" + "x".repeat(64));
    await expect(db.restoreBackup("half.db")).rejects.toThrow("备份文件无法读取");
  });

  it("第九轮 P2-3：同毫秒同随机后缀撞名 ⇒ 后到那发显式失败，不许静默覆盖已回执的正式备份", async () => {
    const realRandom = Math.random;
    const realDate = Date;
    const fixedDate = new realDate("2026-11-29T09:00:00.000Z");
    // @ts-expect-error - 测试期固定时钟与随机源，退出时恢复
    globalThis.Date = class extends realDate {
      constructor(value?: string | number) { super(value ?? fixedDate.getTime()); }
      static now() { return fixedDate.getTime(); }
    };
    Math.random = () => 0.5; // 4 位后缀恒定 ⇒ 两次 createBackup 算出同一个 backupPath
    try {
      const first = await (db.createBackup() as Promise<string>);
      await expect(db.createBackup() as Promise<string>, "撞名必须显式失败，不许 renameSync 静默覆盖").rejects.toThrow(/已存在|exists/);
      expect(fs.existsSync(first), "先完成那发回执的正式备份必须还在").toBe(true);
      const dir = path.join(TMP, "backups");
      expect(fs.readdirSync(dir).filter((f) => f.endsWith(".db"))).toHaveLength(1);
    } finally {
      Math.random = realRandom;
      globalThis.Date = realDate;
    }
  }, 30_000);

  it("静态锚：tmp→integrity→存在性闸→rename 链在位（写一半崩溃那形的行为造不出来，机制用锚钉）", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "server/database.js"), "utf8");
    expect(src).toMatch(/tmpPath = `\$\{backupPath\}\..*\.tmp`/); // 独立后缀，不与正式名撞车
    expect(src).toMatch(/integrity_check/);
    expect(src).toMatch(/existsSync\(backupPath\)/); // 撞名显式失败
    expect(src).toMatch(/renameSync\(tmpPath, backupPath\)/);
  });
});
