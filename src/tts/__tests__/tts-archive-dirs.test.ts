/**
 * 第七轮 P2：目录级的齐套判定。`validateExtractedFiles` 只盖**文件**清单——
 * `espeak-ng-data` 是**目录**（tts-worker.py:133 无条件 `data_dir=model_dir/espeak-ng-data`），
 * 纯文件清单盖不住：缓存目录部分损坏（cpSync 中断、腾盘手删子目录）时 17 个被查文件
 * 都在而目录没了 ⇒ ready 照报、Python 启动即崩全 500（R6G-03 同族最后一个成员）。
 * `dirsComplete` 是纯 fs 判定（临时目录上做行为级检查），挂点在 rag.js 的模型腿。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// 与 tts-py-worker.test.ts 同款：产品自己的 server lib 直接进判据（同一份实现，不养第二真相）。
// 动态 import + @ts-expect-error：server 的 .mjs 无类型声明（先例见 tts-py-worker.test.ts:15）
let dirsComplete: (dir: string, dirs: string[]) => boolean;
beforeAll(async () => {
  // @ts-expect-error - 后端 JS 模块无类型声明
  ({ dirsComplete } = await import("../../../server/lib/tts-archive-checks.mjs"));
});

// 收尾形状按 test-temp-hygiene 的尺子写：mkdtemp 的赋值目标与 rmSync 的第一个参数
// 必须同名（尺子按变量名配对「起了」与「收了」）
const workDir = mkdtempSync(path.join(tmpdir(), "tts-dirs-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function makeCache(withDirs: string[], extraFile?: string): string {
  const dir = path.join(workDir, `cache-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "model.onnx"), "m");
  for (const d of withDirs) mkdirSync(path.join(dir, d), { recursive: true });
  if (extraFile) writeFileSync(path.join(dir, extraFile), "x");
  return dir;
}

describe("目录级齐套判定（espeak-ng-data）", () => {
  it("文件齐而 espeak-ng-data 目录缺失 ⇒ 不齐套", () => {
    const dir = makeCache([]);
    expect(dirsComplete(dir, ["espeak-ng-data"])).toBe(false);
  });

  it("目录在但被删成了空壳目录 ⇒ 仍算齐套（文件级内容归各文件自己的校验管）", () => {
    const dir = makeCache(["espeak-ng-data"]);
    expect(dirsComplete(dir, ["espeak-ng-data"])).toBe(true);
  });

  it("对照臂：目录在 ⇒ 齐套", () => {
    const dir = makeCache(["espeak-ng-data"], "voices.bin");
    expect(dirsComplete(dir, ["espeak-ng-data"])).toBe(true);
  });

  it("多目录清单：缺任何一个都不齐", () => {
    const dir = makeCache(["espeak-ng-data"]);
    expect(dirsComplete(dir, ["espeak-ng-data", "vocoder"])).toBe(false);
  });
});
