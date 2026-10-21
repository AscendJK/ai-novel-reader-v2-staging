/**
 * 变异抽检的判定函数自己的判据（`scripts/lib/mutation-verdict.mjs`）。
 *
 * 这只函数是"判据有没有牙"这件事的裁判，所以它撒谎时没人兜底：旧写法
 * `exitCode === 0 ? SURVIVED : KILLED` 把 `status === null`（超时／起不来／崩在收集期）
 * 记成 KILLED——台账里那句"全部 KILLED"可能就是从这里来的（坑 331）。
 * 下面每条都对着一种"根本没跑成"的形状，钉它不许算杀掉。
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// @ts-expect-error - 纯 JS 脚本没有类型声明
import { readVerdict } from "../../../scripts/lib/mutation-verdict.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "anr-mutation-verdict-"));
const write = (name: string, body: unknown) => {
  const p = path.join(dir, name);
  writeFileSync(p, JSON.stringify(body));
  return p;
};
const ok = { status: 0, signal: null };

describe("变异判定", () => {
  it("进程压根没退出来（status=null）⇒ INCONCLUSIVE，不许记成 KILLED", () => {
    const r = readVerdict({ status: null, signal: null, error: { code: "ETIMEDOUT" } }, write("a.json", { numTotalTests: 20, numFailedTests: 0 }));
    expect(r.outcome).toBe("INCONCLUSIVE");
    expect(r.outcome, "旧判定在这里会算 KILLED").not.toBe("KILLED");
  });

  it("被信号带走（status=null＋signal）⇒ INCONCLUSIVE", () => {
    expect(readVerdict({ status: null, signal: "SIGKILL" }, write("b.json", { numTotalTests: 20, numFailedTests: 3 })).outcome).toBe("INCONCLUSIVE");
  });

  it("JSON 结果读不到 ⇒ INCONCLUSIVE（读不到就当不确定，绝不返回\"没红\"）", () => {
    expect(readVerdict(ok, path.join(dir, "missing.json")).outcome).toBe("INCONCLUSIVE");
  });

  it("一条用例都没匹配上（numTotalTests=0）⇒ INCONCLUSIVE：判据不存在不等于刀没牙", () => {
    expect(readVerdict(ok, write("zero.json", { numTotalTests: 0, numFailedTests: 0 })).outcome).toBe("INCONCLUSIVE");
  });

  it("有用例红 ⇒ KILLED，明细带上红/总", () => {
    const r = readVerdict(ok, write("red.json", { numTotalTests: 22, numFailedTests: 1 }));
    expect(r.outcome).toBe("KILLED");
    expect(r.detail).toContain("1/22");
  });

  it("全绿且退出 0 ⇒ SURVIVED（这才是\"没人守\"）", () => {
    expect(readVerdict(ok, write("green.json", { numTotalTests: 22, numFailedTests: 0 })).outcome).toBe("SURVIVED");
  });

  it("0 失败但进程非零退出 ⇒ INCONCLUSIVE（集合期错误，测试没真跑）", () => {
    expect(readVerdict({ status: 1, signal: null }, write("collect.json", { numTotalTests: 0, numFailedTests: 0 })).outcome).toBe("INCONCLUSIVE");
  });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
