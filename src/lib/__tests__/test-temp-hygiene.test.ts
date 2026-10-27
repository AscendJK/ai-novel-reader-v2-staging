/**
 * 临时目录卫生：**谁起谁删**。
 *
 * 为什么值得立一条判据：2026-10-22 清 `%TEMP%` 时量到 **2886 只 `tts-assemble-*`**
 * 与 24 只 `anr-dl-*`——全都是单测自己起的目录、跑完没人删。它们不报错、不进覆盖率、
 * 谁的判据都不会红；一台机器跑上几个月全量单测就能把临时盘撑满，而症状会出现在**别处**
 * （某个无关进程写临时文件失败）。这类"测试自己制造的垃圾"只有静态横扫盯得住。
 *
 * 认这几种写法（都指向"这只目录确实被收拾了"）：
 *  1. 删除那一发的参数里带着 `mkdtemp` 的收受人：`rmSync(TMP, …)`／`rm(TMP)`；
 *  2. 收受人被推进一只数组、数组在循环里被删：`createdTempDirs.push(tempDir)` ＋ `rmSync(d, …)`；
 *  3. 个别文件的工厂回的是"目录里的某个文件"、收尾按 `rmSync(path.dirname(f))` 删——这些**逐条登记**
 *     在 `SPECIAL_SHAPES` 里，各写清它必须出现什么。不登记成"全局允许 dirname"，那样任何一个文件
 *     只要顺手写过一次 `rmSync(path.dirname(...))` 就能整份豁免（2026-10-22 第一版就是这么被自己的刀放过的）。
 * **只要求"写了删除"，不要求"删成功"**：Windows 上偶发占用是系统的事，压根没写删除才是这份代码的事。
 *
 * 范围只扫 `src/**` 下 `__tests__`：`scripts/` 那些探针是一次性进程，各有各的收尾，不在这条尺上。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it, expect } from "vitest";

const SRC = resolve(__dirname, "../..");

/**
 * 不走"参数里带收受人"那一形的文件，逐条登记它必须出现什么。**不许写成全局允许**：
 * 全局放过 `rmSync(path.dirname(…))` 会让任何一个顺带写过这种删除的文件整份豁免
 * （第一版就是这么被自己的刀放过的：`tts-download` 里有一发删临时文件所在目录，
 * 于是整份文件即使把 `afterAll` 的删除摘掉也照绿）。
 */
const SPECIAL_SHAPES: Record<string, RegExp> = {
  // 工厂回的是"目录里的某个文件"，每个用例自己按 dirname 收尾
  "rag/__tests__/rag-worker-core.test.ts": /rmSync\(path\.dirname\(/,
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

describe("测试不许在 %TEMP% 里留垃圾（谁起谁删）", () => {
  it("起了临时目录的文件必须收尾，且收尾要认得那只目录", () => {
    const creators: string[] = [];
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (!/[\\/]__tests__[\\/]/.test(file)) continue;
      // 跳过自己：这条判据的正文里就写着 `mkdtempSync?(` 这个模式，不跳会把**它自己**数成一个创造者
      // （坑 276 同族：扫源码找模式的判据先把自己扫进去）。
      if (resolve(file) === resolve(__filename)) continue;
      const text = readFileSync(file, "utf8");
      if (!/mkdtempSync?\(/.test(text)) continue;
      const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
      creators.push(rel);
      // 收受人：`X = … mkdtempSync(…)`（const/let/prop 赋值都算）
      const ids = [...text.matchAll(/(\w+)\s*=\s*[^;=]*mkdtempSync?\(/g)].map((m) => m[1]);
      const special = SPECIAL_SHAPES[rel];
      const deleted = special
        ? special.test(text)
        : ids.some((id) =>
          new RegExp(`(rmSync|\\.rm|rmdir)\\(\\s*[^)]*\\b${id}\\b`).test(text))
          || ids.some((id) =>
            new RegExp(`push\\(\\s*${id}\\s*\\)`).test(text) && /(rmSync|\.rm\(|rmdir\()/.test(text)
          );
      if (!deleted) offenders.push(rel);
    }
    expect(
      offenders,
      `这些测试起了临时目录、收尾却认不出它：${offenders.join("、")}——一次全量单测就在 %TEMP% 里多几只`,
    ).toEqual([]);
    // 对照臂：这把尺子今天到底量到几只文件。数字掉下去＝扫法自己坏了（换了目录名、换了删法），
    // 不能让它悄悄变成"没扫到任何文件"的绿（坑 339 同族）。
    // 第七轮 P2：11→12，新增 tts-archive-dirs（收尾已按尺子的配对规则写）
    expect(creators.length, `应当扫到 12 只起临时目录的测试，现在只扫到 ${creators.length} 只`).toBe(12);
  });
});
