/**
 * 三期（地图／图谱整叠上云）挂点那张**清单**（静态钉，同二期那份的形状，文档 §57）。
 *
 * 为什么不各写一支交互判据：这五处调用点长得一模一样（"落库／删库成功之后排一发"），它们的**行为**
 * 已由 `cloud-stack.test.ts`（那一只手本身）判过，那一只手在真界面上一格都跑不出新信息。
 * 这里要防的是**另一件事**：以后有人新写一条生成地图／图谱的手却忘了排队，或者把已有某一处删掉了——
 * 症状是"那一叠在云上永远是旧的"，界面上一个字都不报，而今天没有任何一条交互判据会红。
 *
 * 所以按**文件点数**钉，并给每一处留一句"它管的是哪一形"：
 * - `useSummarizer.ts` 三处＝图谱落库、地图落库、重生成地图前那记删除（重生成万一没成，旧图不能留在对面）；
 * - `DataMgr.tsx` 两处＝数据管理那一屏的删图谱／删地图（㉝③ 墓碑要出去）；
 * - `BookSelect.tsx` 两处＝开书架那一下把两类各取回一次；
 * - `BookTab.tsx` 两处＝那一句"被另一台整叠换掉了"在两个面各挂一次（少了哪一处，那一类的甲就只剩一半）。
 *
 * 每个文件都得 ≥1：整条扫到 0 处会被当成"这一档没人管"混过去（坑账那条"0 命中的刀不算刀"）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
const file = (rel: string) => readFileSync(path.join(SRC, rel), "utf8").split(/\r?\n/);

/** 某一行里出现几次某个名字（按行算，注释里提一句不算调用点） */
function countIn(rel: string, re: RegExp): number {
  return file(rel).filter((line) => {
    const code = line.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");
    return re.test(code);
  }).length;
}

/** 五处写库点：每一处落库／删库成功之后都要把那一叠排上队 */
const PUSH_SITES: Array<[string, RegExp]> = [
  ["hooks/useSummarizer.ts", /void scheduleStackPushGated\(novelId, "graphs"\)/],
  ["hooks/useSummarizer.ts", /void scheduleStackPushGated\(presetNovelId, "maps"\)/],
  ["hooks/useSummarizer.ts", /void scheduleStackPushGated\(novelId, "maps"\)/],
  ["components/summary/shared/DataMgr.tsx", /void scheduleStackPushGated\(novelId, "graphs"\)/],
  ["components/summary/shared/DataMgr.tsx", /void scheduleStackPushGated\(novelId, "maps"\)/],
];

describe("三期那五处写库点都在册（少一处就红）", () => {
  for (const [rel, re] of PUSH_SITES) {
    it(`${rel}：${re.source}`, () => {
      expect(countIn(rel, re)).toBeGreaterThan(0);
    });
  }

  it("清单总数＝实扫到的那五处", () => {
    expect(PUSH_SITES.reduce((n, [rel, re]) => n + countIn(rel, re), 0)).toBe(5);
  });

  it("少见的另一头也钉：别的地方不许自己拿到发射手（只有那一扇门能排队列）", () => {
    // 组件与任务里出现的名字必须全是 `…Gated`；谁写了裸的 `scheduleStackPush(` 就是绕过了⑩／㉞那道闸
    const offenders: string[] = [];
    for (const [rel] of PUSH_SITES) {
      if (countIn(rel, /[^d]scheduleStackPush\(/)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});

describe("三期取回那一发与那一句提示都挂在位上", () => {
  it("书架那颗按钮把两叠都取回来（maps 与 graphs 各一发）", () => {
    const rel = "components/layout/BookSelect.tsx";
    expect(countIn(rel, /await pullCloudStacks\("maps"/)).toBe(1);
    expect(countIn(rel, /await pullCloudStacks\("graphs"/)).toBe(1);
  });

  it("「被另一台换掉了」那一句在两个面各挂一次（少一处＝那一类的甲只剩库里那半）", () => {
    const rel = "components/summary/tabs/BookTab.tsx";
    expect(countIn(rel, /<CloudStackNotice novelId=\{novelId\} kind="graphs"/)).toBe(1);
    expect(countIn(rel, /<CloudStackNotice novelId=\{novelId\} kind="maps"/)).toBe(1);
  });

  it("换回来之后图谱要重画，那一只手真的从面板伸到了 Tab（图谱的数据在面板的 state 里）", () => {
    expect(countIn("components/summary/tabs/BookTab.tsx", /onRestored=\{onReloadGraph\}/)).toBe(1);
    expect(countIn("components/summary/SummaryPanel.tsx", /onReloadGraph=\{reloadGraph\}/)).toBe(1);
    expect(countIn("components/summary/SummaryPanel.tsx", /loadGraph\(id\)\.then/)).toBe(1);
  });

  it("摘掉发射手不许把闸也摘掉：那一扇门的闸还在原处", () => {
    const rel = "hooks/useCloudCellSync.ts";
    expect(countIn(rel, /if \(cfg\.enabled !== true\) return;/)).toBe(2);
    expect(countIn(rel, /scheduleStackPush\(novelId, kind\)/)).toBe(1);
    expect(countIn(rel, /flushStackPush\(id, "maps"\)/)).toBe(1);
    expect(countIn(rel, /flushStackPush\(id, "graphs"\)/)).toBe(1);
  });
});
