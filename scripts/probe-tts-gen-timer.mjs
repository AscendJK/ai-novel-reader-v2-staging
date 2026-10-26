/**
 * T3（2026-10-26，低强度区执行清单）：R6G-03「gen 计时从写 stdin 起跳」的**真台架**。
 *
 * 背景：这一格在 vitest 里两版台架都咬不住（src/tts/__tests__/tts-py-worker.test.ts:360
 * 如实记档）——假钟版驱动不动 awaitSpawn（until 用真钟、fake timer 停摆），真钟版挂在
 * ready 后的启动 resolve 链上。修法当时靠一次性真机双态探针背书（假慢启动 worker 拖 5s
 * ready ⇒ 修法 5.2s resolve、刀（arm 挪回入队）1.5s 被踢死），但一次性探针不能回归。
 *
 * 这支把那次真机探针固化：`createTtsPyWorker` 全注入（execFileAsync 直接给真 python
 * 命令、workerPy 换成 scripts/fixtures/tts-slow-worker.py——真 Python 进程、真
 * stdin/stdout 协议，但拖 5 秒才 ready、不加载 925MB 模型），genTimeoutMs=2s 远小于
 * 启动窗。判据：请求活到 ready 之后正常拿回 result（~5s，非「推理超时」）。
 * 刀：把 tts-py-worker.mjs 写 stdin 后那行 `armGenTimer();` 挪回 pyQueue.set 之前
 * （入队即计时）⇒ 2s 计时在 5s 启动窗内先到 ⇒ 这条红（reject「推理超时」）。
 *
 * 用法：node scripts/probe-tts-gen-timer.mjs（进 verify 探针串；退出码 0=全过）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const slowWorker = path.join(repoRoot, "scripts", "fixtures", "tts-slow-worker.py");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// ── 找真 python：与 lib 的候选序一致，但只要求能跑（慢 worker 不 import sherpa_onnx）──
async function findPython() {
  for (const cmd of ["python", "python3", "py"]) {
    try {
      const { stdout } = await execFileAsync(cmd, ["-c", "print('ok')"], { timeout: 10_000, windowsHide: true });
      if (String(stdout).trim() === "ok") return cmd;
    } catch { /* 下一个 */ }
  }
  return "";
}

const pyCmd = await findPython();
if (!pyCmd) {
  console.log("  SKIP  本机找不到可用的 python 命令（T3 探针需要真 Python 进程）；跳过不算失败");
  process.exit(0);
}
check("前置：真 Python 命令可用", true, pyCmd);
check("前置：慢启动 worker 在盘上", fs.existsSync(slowWorker), slowWorker);

const { createTtsPyWorker } = await import(pathToFileURL(path.join(repoRoot, "server", "lib", "tts-py-worker.mjs")).href);

const worker = createTtsPyWorker({
  execFileAsync: async () => ({ stdout: "ok" }),   // 跳过 sherpa_onnx 探测（慢 worker 不需要）
  workerPy: slowWorker,
  modelCache: path.join(repoRoot, "server", "data", "tts-cache"), // 只作 argv 占位，慢 worker 不读
  pythonCandidates: [pyCmd],
  startTimeoutMs: 20_000,   // 启动窗：5s 拖延 + 余量
  genTimeoutMs: 2_000,      // R6G-03 的形：gen 计时 ≪ 启动窗——入队即计时的话 2s 就踢
  idleTimeoutMs: 5_000,     // 用完赶紧收（真进程占着 fd）
  startCooldownMs: 0,
  pollMs: 100,
});

const t0 = Date.now();
let outcome;
try {
  outcome = await worker.generate("启动窗里的请求", 45, 1.0, "probe-t3");
} catch (e) {
  outcome = { error: e };
}
const elapsed = Date.now() - t0;

check(
  "R6G-03：gen 计时从写 stdin 起跳——启动窗内挂着的请求不被推理超时踢死（~5s 拿回 result）",
  !outcome.error && outcome.wavBase64 === "QUFBQQ==",
  outcome.error ? `${outcome.error.message}（elapsed=${elapsed}ms）` : `elapsed=${elapsed}ms`,
);
check(
  "计时不吃掉启动窗：总耗时 ≥ 慢启动的 5 秒（证明请求真等到了 ready）",
  elapsed >= 4500,
  `elapsed=${elapsed}ms`,
);

worker.shutdown("probe-done");
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `T3 探针：${failed.length} 条红` : "T3 探针：全过");
process.exit(failed.length ? 1 : 0);
