/**
 * unsent 边角分支补测（覆盖率 64.2% → 补）：
 * 账的读容错（坏 JSON/坏条目被滤掉）、noteUnsent 空键拒、本机没那本书销账、
 * flush 不抛（推手抛错按 deferred）、flushUnsentText/unsentSummaryText 文案三态。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setCurrentUser, getUserDB } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
import { useNovelStore } from "@/stores/novel-store";
import { resetCloudSchedules } from "../reset-schedules";
import { clearProgressSchedule } from "../progress";
import {
  flushUnsent, loadUnsent, noteUnsent, clearUnsent,
  flushUnsentText, unsentSummaryText, UNSENT_KEY, UNSENT_KIND_LABEL,
  type UnsentKind,
} from "../unsent";

const USER = "unsent2-user";
const HASH = "d".repeat(64);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  resetCloudSchedules();
  clearProgressSchedule();
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.notes, db.summaries, db.maps, db.graphs].map((t) => t.clear()));
  await saveNovel({
    id: "n1", title: "另一本", fileName: "v.txt", fileFormat: "txt", totalChars: 10, createdAt: 1, updatedAt: 1,
    chapters: [{ id: "n1-ch0", novelId: "n1", index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  await setNovelContentHash("n1", HASH);
});

const userStorageKey = `${UNSENT_KEY}:${USER}`;

describe("账的读容错", () => {
  it("坏 JSON ⇒ 读回空账（不炸），下次写入覆盖掉坏的", () => {
    localStorage.setItem(userStorageKey, "{not json");
    expect(loadUnsent()).toEqual([]);
    noteUnsent("progress", HASH);
    expect(loadUnsent()).toHaveLength(1);
  });

  it("kind 不在册／key 空的坏条目被滤掉（不进界面那一行）", () => {
    localStorage.setItem(userStorageKey, JSON.stringify([
      { kind: "progress", key: HASH },
      { kind: "preferences", key: "x" },   // 不在册的类
      { kind: "notes", key: "" },          // 空 key
      null, "str",                          // 形状不对
      { kind: "maps", key: "a".repeat(64) },
    ]));
    const got = loadUnsent();
    expect(got).toHaveLength(2);
    expect(got.map((e) => e.kind).sort()).toEqual(["maps", "progress"]);
  });

  it("noteUnsent 空 key 不记；同格重复失败只留一条", () => {
    noteUnsent("progress", "");
    expect(loadUnsent()).toHaveLength(0);
    noteUnsent("progress", HASH);
    noteUnsent("progress", HASH);
    noteUnsent("progress", HASH);
    expect(loadUnsent()).toHaveLength(1);
  });

  it("clearUnsent 单格销账（别的格留着）；不带参全清", () => {
    noteUnsent("progress", HASH);
    noteUnsent("notes", "a".repeat(64));
    clearUnsent("progress", HASH);
    expect(loadUnsent()).toHaveLength(1);
    expect(loadUnsent()[0].kind).toBe("notes");
    clearUnsent();
    expect(loadUnsent()).toHaveLength(0);
    expect(localStorage.getItem(userStorageKey)).toBeNull(); // 全清后键也摘掉
  });
});

describe("flushUnsent 的边角", () => {
  it("本机已经没有那本书（key 对不上）⇒ 那格销账并留 warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    noteUnsent("progress", "f".repeat(64)); // 没有这本
    const out = await flushUnsent();
    expect(out).toEqual({ pushed: 0, still: 0 });
    expect(loadUnsent()).toHaveLength(0);
    expect(warn.mock.calls.flat().join(" ")).toContain("找不到那本书");
    warn.mockRestore();
  });

  it("账上没东西 ⇒ 直接 0/0，不发一发", async () => {
    const out = await flushUnsent();
    expect(out).toEqual({ pushed: 0, still: 0 });
  });

  it("推手抛错（不该发生）⇒ 那格按 deferred 留着，flush 自己不抛", async () => {
    noteUnsent("maps", HASH);
    // maps 那一格的推手走 pushNovelStack——云配置没配（enable 前提不成立）会抛或 failed，两种都该被接住
    const out = await flushUnsent();
    expect(out.still).toBe(1); // 没成 ⇒ 留着，账不许静默丢
    expect(loadUnsent()).toHaveLength(1);
  });

  it("进度那一格：云没配（off）⇒ deferred 留账；云通着但本机没进度（no_position）⇒ irrelevant 销账", async () => {
    // 云没配 ⇒ openGate 回 off ⇒ 留着（下次开机再补）
    noteUnsent("progress", HASH);
    writeProgress(0, 5);
    await flushUnsent();
    expect(loadUnsent()).toHaveLength(1);
    // 现在配云（fake）＋登录：云通了，但把进度清空 ⇒ no_position ⇒ irrelevant 销账
    const { createFakeCloud, FAKE_ACCOUNT } = await import("../fake-cloud");
    const { saveCloudConfig, signInCloud, saveCloudSession } = await import("../auth");
    const fake2 = createFakeCloud({ books: [] });
    const cfg2 = { baseUrl: fake2.baseUrl, publishableKey: fake2.key, enabled: true };
    await saveCloudConfig(cfg2);
    const r = await signInCloud(cfg2, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake2.fetchImpl });
    if (r.ok) await saveCloudSession(r.session, USER);
    useNovelStore.setState({ readingPositions: {} });
    await flushUnsent();
    expect(loadUnsent()).toHaveLength(0);
  });

  function writeProgress(chapterIndex: number, updatedAt: number) {
    useNovelStore.setState({ readingPositions: { n1: { chapterId: `n1-ch${chapterIndex}`, chapterIndex, updatedAt } } });
  }
});

describe("文案两只手", () => {
  it("flushUnsentText 三态：全空串／只补上／只欠着／混合", () => {
    expect(flushUnsentText({ pushed: 0, still: 0 })).toBe("");
    expect(flushUnsentText({ pushed: 2, still: 0 })).toBe("那几格改动补上了 2 处");
    expect(flushUnsentText({ pushed: 0, still: 1 })).toBe("还有 1 处没同步（云端暂时连不上，下次打开应用时再试）");
    expect(flushUnsentText({ pushed: 3, still: 1 })).toBe("那几格改动补上了 3 处，还有 1 处没同步（云端暂时连不上，下次打开应用时再试）");
  });

  it("unsentSummaryText：按类聚合＋总数＋行动建议", () => {
    expect(unsentSummaryText([])).toBe("");
    const text = unsentSummaryText([
      { kind: "progress", key: "a" }, { kind: "progress", key: "b" },
      { kind: "notes", key: "c" },
    ]);
    expect(text).toContain("有 3 处改动还没同步到云端");
    expect(text).toContain("进度 2 处、笔记 1 处");
    expect(text).toContain("补发");
  });

  it("五类的界面词都齐（label 表不许漏类）", () => {
    const kinds = Object.keys(UNSENT_KIND_LABEL) as UnsentKind[];
    expect(kinds).toHaveLength(5);
    for (const k of kinds) expect(UNSENT_KIND_LABEL[k].length).toBeGreaterThan(0);
  });
});
