/**
 * 口径 ⑩（云端总开关）在**交互层没有能翻红的刀**，所以这一格换判法钉在源码上。
 *
 * 为什么判不到：设置屏一打开，书架那一整块就卸载（`AppLayout.tsx` 的 `showSettings` 分支），
 * 所以"云端那一段正显示着、同时开关被关掉"这个状态在界面上不存在。实测过：
 * 把 `scanCloud` 顶上那道 `if (cloudCfg?.enabled !== true) return;` 摘掉（刀 KN1），
 * jsdom 那一档 10 条**全绿**——摘掉的是一段今天没有入口的保险，不是"这格没测"。
 *
 * 换成的这一条是真能翻红的：产品代码里**每一处云端请求出口**，函数上半段必须有那道开关闸
 * （`enabled !== true` 早退）。以后谁加第三个云端出口而忘了闸，这里当场红。
 * `checked >= 4` 是防自己：扫描命中 0 处的判据等于没有判据（坑账那条"0 命中的刀不算刀"）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
/**
 * 出口清单＝**任何**会往那朵云打东西的手，读腿与写腿都要在册。
 * P2 加写腿时把 `pushBookToCloud`／`flushCloudPending`／`deleteCloudBookCompletely` 三支补进来：
 * 写腿是"导入那一跑"顺手做的，漏了闸的症状是**每导一本书就公网一发**，比读腿漏闸贵得多。
 */
const OUTBOUND = /(listCloudBooks|fetchCloudObject|probeCloud|signInCloud|pushBookToCloud|flushCloudPending|deleteCloudBookCompletely)\s*\(/;
const GATE = /enabled\s*!==\s*true|enabled\s*===\s*true/;
/** 闸只认函数上半段：往前看到本函数的起手为止，最多 40 行 */
const FUNC_START = /^\s*(export\s+)?(async\s+)?function\s|^\s*const\s+\w+\s*=\s*(async\s*)?\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "cloud") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe("每一处云端请求出口都得先过总开关那道闸", () => {
  const violations: string[] = [];
  let checked = 0;

  for (const file of walk(SRC)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!OUTBOUND.test(line) || /async function/.test(line)) return;
      checked += 1;
      const upto = Math.max(0, i - 40);
      let top = upto;
      for (let j = i - 1; j >= upto; j -= 1) {
        if (FUNC_START.test(lines[j])) { top = j; break; }
      }
      if (!lines.slice(top, i + 1).some((l) => GATE.test(l))) {
        violations.push(`${path.relative(SRC, file).replace(/\\/g, "/")}:${i + 1}: ${line.trim()}`);
      }
    });
  }

  it(`扫到的出口数够多（命中 0 处的那叫没有判据）：实扫 ${checked} 处`, () => {
    // 地板从 4 抬到 8：P2 写腿三条出口（`pushBookToCloud`／`flushCloudPending`／`deleteCloudBookCompletely`）
    // 与书架那两条读腿都在册。**地板必须跟着出口一起抬**，否则以后删掉一整条链它照样绿。
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  it("没有一处云端请求出口漏了闸", () => {
    expect(violations).toEqual([]);
  });
});
