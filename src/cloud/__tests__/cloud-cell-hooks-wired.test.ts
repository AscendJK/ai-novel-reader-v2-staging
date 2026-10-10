/**
 * 二期挂点那张**清单**（静态钉，文档 §43.5）。
 *
 * 为什么不各写一支交互判据：这八处调用点长得很像（"落库成功之后排一发"），它们的**行为**已由
 * `cloud-cell.test.ts`（那一只手本身）＋ `useCloudCellSync.test.ts`（那扇门的闸）＋ `useNotes-internals` /
 * `GlobalNotes`（两处真调用）判过。剩下这一格要防的是**另一件事**：以后有人在别处新写一条落库的手却忘了排队，
 * 或者把已有某一处删掉了——那症状是"那一条在云上永远是旧的"，界面上一个字都不报，而且今天没有一条交互判据会红。
 *
 * 所以这里按**文件点数**钉：少一个点就红（清单上的数与产品代码同一刻实扫得到）。
 * 每个文件都得 ≥1，否则"扫到 0 处"会被当成"整条链没人管"混过去（坑账里那条"0 命中的刀不算刀"）。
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

/** 产品代码里那八处写库点：每一处落库成功之后都要把那一叠排上队 */
const PUSH_SITES: Record<string, RegExp> = {
  // 新建／删除／改正文／移到全书
  "components/summary/hooks/useNotes.ts": /void scheduleCellPushGated\(novelId, "notes"\)/,
  // 「全部笔记」那一屏的删除（这一屏没有 currentNovel，按条认书）
  "components/notes/GlobalNotes.tsx": /void scheduleCellPushGated\(gone\.novelId, "notes"\)/,
  // 收藏 AI 回答到笔记
  "components/summary/SummaryPanel.tsx": /void scheduleCellPushGated\(currentNovel\.id, "notes"\)/,
  // 本章摘要与全书级摘要各一处
  "hooks/useSummarizer.ts": /void scheduleCellPushGated\(novelId, "summaries"\)/,
};

describe("二期那八处写库点都在册（少一处就红）", () => {
  for (const [rel, re] of Object.entries(PUSH_SITES)) {
    it(`${rel}：排队的调用点都在`, () => {
      expect(countIn(rel, re)).toBeGreaterThan(0);
    });
  }

  it("整张清单的总数＝实扫到的那几处（8 处：notes 六处 + summaries 两处）", () => {
    const total = Object.entries(PUSH_SITES).reduce((n, [rel, re]) => n + countIn(rel, re), 0);
    expect(total).toBe(8);
  });

  it("书架那颗按钮把两叠都取回来（notes 与 summaries 各一发）", () => {
    const rel = "components/layout/BookSelect.tsx";
    expect(countIn(rel, /await pullCloudCells\("notes"/)).toBe(1);
    expect(countIn(rel, /await pullCloudCells\("summaries"/)).toBe(1);
  });

  it("摘掉发射手不许把闸也摘掉：那扇门的闸还在原处", () => {
    const rel = "hooks/useCloudCellSync.ts";
    // 闸的枚数由 1 涨到 **2**：三期（地图／图谱）按同一形状另开了一扇门 `scheduleStackPushGated`，
    // 两只**故意不共用**（`cloud-enable-gate.test.ts` 那句"共用一只等于让新出口绕过判据"）。
    // 这里点名数两枚，是为了"新写的第三扇门漏了闸"当场红，而不是让判据停在"≥1"那种松得上任何错都过。
    expect(countIn(rel, /if \(cfg\.enabled !== true\) return;/)).toBe(2);
    expect(countIn(rel, /scheduleCellPush\(novelId, kind\)/)).toBe(1);
  });
});
