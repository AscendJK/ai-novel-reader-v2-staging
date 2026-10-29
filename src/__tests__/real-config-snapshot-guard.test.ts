/**
 * 第七轮 P1#10 的静态锚：真机档 config 必须在模块顶层把 `PLAYWRIGHT_NO_COPY_PROMPT`
 * 塞进进程环境——Playwright 测试失败时自动写的 `error-context.md`（页面 ARIA 快照，
 * 输入框现值照收、password 类型不在排除表）不受 trace/screenshot/video 三个开关管，
 * 快照落在设置屏时真厂商 key 会明文进 `test-results/real/`。
 *
 * 运行期硬检查在 `e2e/specs-real/preflight.ts`（真机档每次起跑必过）；这里防的是
 * "本机从不跑真机档、config 那一行被删了也没人知道"的形状。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REAL_CONFIG = path.resolve(fileURLToPath(import.meta.url), "../../..", "e2e/playwright.real.config.ts");
const CLOUD_CONFIG = path.resolve(fileURLToPath(import.meta.url), "../../..", "e2e/playwright.cloud.config.ts");

describe("真机档 error-context 快照闸（P1#10）", () => {
  it("playwright.real.config.ts 顶层必须设 PLAYWRIGHT_NO_COPY_PROMPT=1", () => {
    const src = readFileSync(REAL_CONFIG, "utf8");
    expect(src).toMatch(/PLAYWRIGHT_NO_COPY_PROMPT\s*=[^=]/);
  });
});

/**
 * 第八轮 P1（制作人拍板 2026-10-29）：有 key 的档**默认不落产物**。
 * 失败 trace 原样记请求头——厂商 key/Supabase key 会进 test-results；旧形状只有
 * `ANR_REAL_ARTIFACTS=off` 才关（默认 on），cloud 档则压根没有开关。
 * 现在默认 off，`ANR_REAL_ARTIFACTS=on` 显式打开（排障时自己担）。
 * 与上面那条同款静态锚：防"本机从不跑真机档、config 被改回去也没人知道"。
 */
describe("第八轮 P1：真/云档失败 trace 默认不落盘", () => {
  it("real 档 artifacts 默认 off——只有 ANR_REAL_ARTIFACTS=on 才显式打开", () => {
    const src = readFileSync(REAL_CONFIG, "utf8");
    expect(src).toMatch(/ANR_REAL_ARTIFACTS\s*!==\s*"on"/);
  });

  it("cloud 档 trace/screenshot/video 同样默认 off（旧形状无开关）", () => {
    const src = readFileSync(CLOUD_CONFIG, "utf8");
    expect(src).toMatch(/ANR_REAL_ARTIFACTS\s*!==\s*"on"/);
    expect(src).toMatch(/trace:\s*artifactsOff/);
  });
});
