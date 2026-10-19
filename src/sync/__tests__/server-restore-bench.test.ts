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
    // 产品代码在恢复成功后自己安排 process.exit —— 退出码 0 表示"恢复成功走完了收尾"
    expect(status, `子进程退出码（恢复成功后应正常退）：stdout=${out.restoreResult ? "有读数" : "无读数"}`).toBe(0);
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
});
