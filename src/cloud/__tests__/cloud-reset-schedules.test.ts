/**
 * 换身份那条**清账的清单**（静态钉，2026-10-15 审查 E6）。
 *
 * `cell`／`stack`／`progress` 各自有一份模块级 `lastSent` 与防抖计时器：它们只在进程内，
 * 按**内容**（`kind|content_hash`）记键、不带身份。三只 `clear*Schedule` 从写出来那天起只有测试在调，
 * 产品代码里零调用 ⇒ 上一位用户的账会留到下一位身上。
 * （原第四只 `clearPrefsSchedule` 跟着 `cloud/prefs.ts` 一起撤了：2026-10-15 制作人拍「乙」＝口味不上云。）
 *
 * 后果有限但不能不管：那几只发射手是**执行时**才按当前身份解析本机库，所以残留的计时器多半落在
 * "当前用户没有这本 ⇒ no_hash"上；真正会咬人的是"下一位恰好推同一枚内容、签名又完全相同"那一形
 * ——那时 `unchanged` 会让它这一发压根不出去，而界面上一个字都没有。
 *
 * 为什么用静态钉而不是交互判据：这几只手的效果要么要求云开关开着＋有活会话（假云那一套很重），
 * 要么就只能测到"计时器被清了"这种内部状态。而这台账要防的其实是**另一件事**：以后有人在别处
 * 新写一处"换绑定"却忘了清账，或者把现有某一处删掉了——那症状是"新用户的第一发不知为何没上云"，
 * 今天没有一条交互判据会红。同族先例：`cloud-cell-hooks-wired.test.ts`（同样按文件点数钉）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
const src = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");
/** 去掉行尾注释再判（注释里提一句不算调用点） */
const codeLines = (rel: string) => src(rel).split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, ""));
const countIn = (rel: string, re: RegExp) => codeLines(rel).filter((l) => re.test(l)).length;

describe("E6｜换身份要清掉云端那四层的模块级内存账", () => {
  it("reset-schedules 把三只 clear*Schedule 全叫上（少一只就红）", () => {
    const rel = "cloud/reset-schedules.ts";
    for (const fn of ["clearCellSchedule", "clearStackSchedule", "clearProgressSchedule"]) {
      expect(countIn(rel, new RegExp(`\\b${fn}\\(\\);`)), `${fn} 在 resetCloudSchedules 里没被叫`).toBe(1);
    }
  });

  it("编排层每一处换绑定（cancelAllAiTasks 那三处）都就近配了 resetCloudSchedules", () => {
    const rel = "hooks/useSyncOrchestration.ts";
    const ls = codeLines(rel);
    const binds = ls.map((l, i) => (/cancelAllAiTasks\(\);/.test(l) ? i : -1)).filter((i) => i >= 0);
    // 三处＝① 冲突改名 ② 登录换用户 ③ 被拒登录回滚（清单一刻与实扫同一刻）
    expect(binds.length, "换绑定点少了/多了：清单要与产品代码同步改").toBe(3);
    for (const i of binds) {
      expect(ls.slice(i, i + 3).join("\n"), `第 ${i + 1} 行那处换绑定没跟 resetCloudSchedules`).toMatch(/resetCloudSchedules\(\);/);
    }
  });

  it("对照：被顶号那一支靠整页 reload 收场（模块内存账随进程一起没），不是漏配", () => {
    expect(src("hooks/useSyncOrchestration.ts")).toContain("window.location.reload()");
  });
});
