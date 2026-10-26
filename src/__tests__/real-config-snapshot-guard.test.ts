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

describe("真机档 error-context 快照闸（P1#10）", () => {
  it("playwright.real.config.ts 顶层必须设 PLAYWRIGHT_NO_COPY_PROMPT=1", () => {
    const src = readFileSync(REAL_CONFIG, "utf8");
    expect(src).toMatch(/PLAYWRIGHT_NO_COPY_PROMPT\s*=[^=]/);
  });
});
