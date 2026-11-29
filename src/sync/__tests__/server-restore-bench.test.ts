/**
 * restoreBackup 主流程的子进程台架（父进程侧判据）。
 *
 * 为什么是子进程：恢复成功路径会 close 主库连接并 setTimeout(process.exit)——
 * 模块级单例的 vitest 进程经不起这一手；子进程隔离跑真的，读数经 JSON 文件回传。
 * 四臂见 restore-bench-child.mjs 头注。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, "restore-bench-child.mjs");

let workdir: string;

function runArm(arm: string): { stdout: string; status: number | null; out: Record<string, unknown> } {
  const dbPath = path.join(workdir, `${arm}.db`);
  const outFile = path.join(workdir, `${arm}.json`);
  const attempt = (): { stdout: string; status: number | null; out: Record<string, unknown> } => {
    const r = spawnSync(process.execPath, [CHILD], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        BENCH_ARM: arm,
        BENCH_DB_PATH: dbPath,
        BENCH_OUT: outFile,
        NOVEL_READER_DB_PATH: dbPath,
      },
    });
    let out: Record<string, unknown> = {};
    try { out = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch { /* 子进程没写到 */ }
    return { stdout: r.stdout ?? "", status: r.status, out };
  };
  let firstCrash: number | null = null;
  for (let i = 0; i < 3; i++) {
    const r = attempt();
    // 正常退出码：0/1 = 臂内断言前的产品拒绝路径；75 = 第九轮 P1-2 的恢复成功专用码
    // （启动脚本只认它重启）。其余才是 native 模块偶发崩溃，需要重试。
    if (r.status === 0 || r.status === 1 || r.status === 75) return r;
    firstCrash ??= r.status ?? null;
    console.warn(`[restore-bench] 子进程异常退出 ${r.status}（第 ${i + 1} 次尝试，native 模块偶发崩溃），${i < 2 ? "重试" : "放弃"}`);
  }
  // 三次全崩（2026-10-26 verify 第 2 跑实录：连续两跑撞上并发内存峰）：把第一次崩码带上
  return { stdout: `[all 3 attempts crashed, first status=${firstCrash}]`, status: firstCrash, out: {} };
}

beforeAll(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-restore-"));
});

afterAll(() => {
  try { fs.rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("restoreBackup 主流程（子进程台架）", () => {
  it("main 臂：恢复后主库文件＝备份那份（字节级语义：书回来、坏行没回来、章节正文对上）", () => {
    const { status, out } = runArm("main");
    expect(out.error).toBeUndefined();
    // 第九轮 P1-2：恢复成功走专用退出码 75（启动脚本只认它重启；Ctrl+C 的 0 不再复活服务）
    expect(status, `子进程退出码（恢复成功应为 75）：stdout=${out.restoreResult ? "有读数" : "无读数"}`).toBe(75);
    expect(out.beforeRestore).toEqual({ hasKeep: false, hasBad: true }); // 主库确实被改坏过
    expect(out.restoreResult).toMatchObject({ ok: true });
    // 恢复后：备份里的那本回来了、恢复前塞的坏本没回来
    const novels = out.afterRestoreNovels as Array<{ id: string; title: string }>;
    expect(novels.map((n) => n.id)).toEqual(["keep-1"]);
    expect(novels[0].title).toBe("备份里的书");
    expect(out.restoredChapterContent).toBe("备份那份正文"); // 字节级对上，不是"有行就行"
    expect(out.snapshotExists).toBe(true);  // 恢复前快照真落了盘（号称有快照但文件不存在＝坑账同族假话）
    expect(out.stagingGone).toBe(true);     // staging 暂存文件清掉
    expect(out.isRestoring).toBe(false);    // 恢复中旗子落回
  }, 45_000);

  it("reject 臂：坏备份（无 novels 表）⇒ 预检拒绝、主库完好可写", () => {
    const { out } = runArm("reject");
    expect(out.rejected).toContain("备份文件无法读取");
    expect(out.liveStillThere).toBe(true);
    expect(out.stillWritable).toBe(true); // 主库连接没被 close：预检在动主库之前
  }, 45_000);

  it("missing 臂：不存在的备份名 ⇒ 「备份文件不存在」、恢复旗不挂", () => {
    const { out } = runArm("missing");
    expect(out.rejected).toContain("备份文件不存在");
    expect(out.isRestoring).toBe(false);
  }, 45_000);

  it("nosnap 臂：恢复前快照失败 ⇒ 中止且主库没被碰、还能写", () => {
    const { status, out } = runArm("nosnap");
    expect(out.error).toBeUndefined();
    expect(out.rejected, "快照失败要说清是快照那一步").toContain("恢复前快照失败");
    expect(status).toBe(0); // 快照在 close 之前失败，不该触发换库失败的 exit(1)
    expect(out.liveStillThere).toBe(true);
    expect(out.stillWritable, "快照失败必须能干净中止，主库连接不许被 close").toBe(true);
    expect(out.isRestoring).toBe(false);
    expect(out.stagingGone).toBe(true);
    expect(out.backupExists, "中止恢复不许把待恢复的源备份删掉").toBe(true);
  }, 45_000);

  it("swapfail 臂：换库阶段 rename 失败 ⇒ 主库仍是原文件、staging 清掉、503 旗保持", () => {
    const { status, out } = runArm("swapfail");
    expect(out.error).toBeUndefined();
    expect(out.rejected).toContain("换库阶段失败");
    // 产品在换库失败分支安排 exit(1)：退出码必须是 1，不能被后面的 1500ms 兜底盖成 0
    expect(status).toBe(1);
    // rename 没成功 ⇒ 主库文件还是原来那份（两本都在，包括备份之后新增的）
    expect((out.novels as Array<{ id: string }>).map((n) => n.id)).toEqual(["after-backup", "keep-1"]);
    expect(out.stagingGone).toBe(true);
    expect(out.isRestoring, "换库失败后必须继续挂恢复中旗，挡住写请求").toBe(true);
    expect(out.snapshotExists, "换库失败要留下可人工回退的快照").toBe(true);
    expect(out.backupExists).toBe(true);
  }, 45_000);

  it("snaphalf 臂：快照写一半失败 ⇒ 不留半截 .db 进可恢复名单，主库没被碰", () => {
    const { status, out } = runArm("snaphalf");
    expect(out.error).toBeUndefined();
    expect(status).toBe(0); // 快照失败在 close 之前，进程不退出
    expect(out.rejected).toContain("恢复前快照失败");
    expect(out.halfResidue, "半截快照不许留在盘上冒充可恢复备份").toBe(false);
    expect(out.halfListed, "半截快照不许被 listBackups 列进可恢复名单").toBe(false);
    expect(out.liveStillThere).toBe(true);
    expect(out.isRestoring).toBe(false);
  }, 45_000);

  it("snapwindow 臂：恢复旗在快照进行中就已挂上，收尾后落回（503 覆盖整段恢复窗）", () => {
    const { status, out } = runArm("snapwindow");
    expect(out.error).toBeUndefined();
    expect(status).toBe(75); // 第九轮 P1-2：恢复成功＝专用码 75
    expect(out.duringSnapshot, "db.backup 还在跑的时候旗子就必须是 true").toBe(true);
    expect(out.flagDuring).toBe(true);
    expect(out.flagAfter, "恢复完成后旗子要落回").toBe(false);
    expect((out.novels as Array<{ id: string }>).map((n) => n.id)).toEqual(["keep-1"]);
  }, 45_000);

  it("race 臂：并发两发 restore 只跑一发；恢复期间 createBackup 被拒", () => {
    const { status, out } = runArm("race");
    expect(out.error).toBeUndefined();
    expect(status).toBe(75); // 第九轮 P1-2：恢复成功＝专用码 75
    const race = out.race as {
      restore1: { ok: boolean; error?: string };
      restore2: { ok: boolean; error?: string };
      backup: { ok: boolean; error?: string };
      stagingGone: boolean;
      isRestoring: boolean;
    };
    expect(race.restore1.ok).toBe(true);
    expect(race.restore2.ok, "第二发 restore 必须被互斥闸挡下").toBe(false);
    expect(race.restore2.error).toContain("已有恢复任务");
    expect(race.backup.ok, "恢复期间建备份会拿到半截状态").toBe(false);
    expect(race.backup.error).toContain("正在恢复备份");
    expect((out.afterRestoreNovels as Array<{ id: string }>).map((n) => n.id)).toEqual(["keep-1"]);
    expect(race.stagingGone).toBe(true);
    expect(race.isRestoring).toBe(false);
  }, 45_000);
});
