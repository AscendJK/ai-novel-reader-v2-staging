/**
 * 失效进度打开空章（审计第 12 号）的 DB 那一半。
 *
 * 书架的卡片把进度里的 `chapterIndex` 直接交给 `loadNovel`，让懒加载挑"要取哪一窗正文"。
 * 进度可能是失效的（章被删过／换过文件之后序号变了）：章号落到书尾之后时，
 * `slice(start, end)` 是空数组——**整本书一段正文都不取**。滚动模式还能靠跳章补，
 * 分页模式就停在空白页。这里钉的是"窗口不许整个落空"。
 *
 * 判据顺序（每一条都能单独翻红）：
 * ① 章号在书尾之后 ⇒ 窗口照样落在书内（修前 `0` 章带正文）。
 * ② 对照臂：合法章号仍只取它前后各 10 章（钳位不许把窗口放大成整本）。
 * ③ `loadAllContent === false` 的语义不变：只要目录，一段正文都不取。
 *
 * 变异台账见文件末尾。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { saveNovel, loadNovel } from "../repositories";
import { setCurrentUser, deleteUserDB } from "../database";
import type { Novel } from "@/parsers/types";

const USER = "alice";

function makeNovel(chapterCount: number): Novel {
  return {
    id: "n1",
    title: "三十二章的书",
    author: "作者",
    fileName: "n1.txt",
    fileFormat: "txt",
    totalChars: chapterCount * 100,
    chapterCount,
    createdAt: 1,
    updatedAt: 1,
    chapters: Array.from({ length: chapterCount }, (_, i) => ({
      id: `n1-ch${i}`,
      novelId: "n1",
      index: i,
      title: `第${i + 1}章`,
      content: `第${i + 1}章的正文。`.repeat(10),
      startOffset: i * 100,
      endOffset: (i + 1) * 100,
    })),
  };
}

/** 带正文的章数：懒加载窗口到底落没落空，就看这个数 */
const withContent = (novel: Novel | null) => (novel?.chapters ?? []).filter((c) => c.content).length;

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
});

afterEach(async () => {
  await deleteUserDB(USER).catch(() => {});
  localStorage.removeItem("sync-username");
});

describe("失效进度：懒加载窗口不许整个落空", () => {
  it("章号在书尾之后（换过文件／章被删）⇒ 窗口落在书内，不许一段正文都不取", async () => {
    await saveNovel(makeNovel(30));
    const loaded = await loadNovel("n1", 99);
    expect(loaded, "书本身要在").not.toBeNull();
    // 修前：31 章全带空正文 ⇒ 分页模式打开就是空白页
    expect(withContent(loaded), "窗口落空＝整本书一段正文都没取").toBeGreaterThan(0);
    // 钳到最后一章：19..29 共 11 章
    expect(withContent(loaded)).toBe(11);
  });

  it("对照臂：合法章号仍只取前后各 10 章（钳位不许把窗口放大成整本）", async () => {
    await saveNovel(makeNovel(30));
    const loaded = await loadNovel("n1", 15);
    expect(withContent(loaded)).toBe(21);
    expect(loaded!.chapters[0].content, "第 1 章本来就不在窗口里").toBe("");
    expect(loaded!.chapters[15].content).not.toBe("");
  });

  it("`loadAllContent === false` 的语义不变：只要目录，一段正文都不取", async () => {
    await saveNovel(makeNovel(30));
    const loaded = await loadNovel("n1", 99, false);
    expect(loaded!.chapters).toHaveLength(30);
    expect(withContent(loaded)).toBe(0);
  });
});

/* 变异台账（产品基线：本轮修改后的 `src/db/repositories.ts`，sha256 前 8 位 `c09de234`；
 * 每刀实跑 `npx vitest run <本文件>`，跑完从备份还原并核 sha256 一致）
 *
 *  刀   改了什么                                              红                     红数
 *  K19  `src/db/repositories.ts` 整段退回审计 12 之前的形状    ①"窗口不许落空"（0 vs 11）1
 *  K20  `if (loadAllContent === false)` 改成 `if (false)`（只取目录那支失效）
 *                                                            ③"只要目录不取正文"（11 vs 0）1
 *  K21  懒加载那个 `else if` 条件改成 `else if (false)`（恒取全书）
 *                                                            ①②（30 vs 11 / 30 vs 21）2
 *
 * ② 是"钳位不许把窗口放大成整本"的对照臂：K21 证明它有牙；K19/K20 下它保持绿，
 * 证明两处修法都没碰合法章号的窗口参数。
 */
