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

// 这张账的"推手抛错"分支要真走到：默认按"没配云"回 skipped，直接 await 是**抛不出来**的，
// 所以把 maps 那条推手换成可拒绝的桩，测试里显式 reject 一次。
const stackPush = vi.hoisted(() => vi.fn());
vi.mock("@/cloud/stack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/stack")>();
  return { ...actual, pushNovelStack: stackPush };
});
import {
  flushUnsent, loadUnsent, noteUnsent, clearUnsent,
  flushUnsentText, unsentSummaryText, UNSENT_KEY, UNSENT_KIND_LABEL, UNSENT_CHANGED_EVENT,
  type UnsentKind,
} from "../unsent";

const USER = "unsent2-user";
const OTHER = "unsent2-另一个人";
const HASH = "d".repeat(64);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  resetCloudSchedules();
  clearProgressSchedule();
  stackPush.mockReset().mockResolvedValue({ status: "skipped", why: "off" });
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
    stackPush.mockRejectedValueOnce(new Error("boom"));
    noteUnsent("maps", HASH);
    const out = await flushUnsent();
    expect(stackPush, "不真抛一次，这个 catch 分支压根没跑").toHaveBeenCalledTimes(1);
    expect(out).toEqual({ pushed: 0, still: 1 }); // 没成 ⇒ 留着，账不许静默丢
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

  it("补发失败换了原因 ⇒ 账上 reason 是最新那条（不被本趟开头的快照盖回旧值）", async () => {
    writeProgress(0, 5);
    noteUnsent("progress", HASH, "signed_out");
    const { createFakeCloud, FAKE_ACCOUNT } = await import("../fake-cloud");
    const { saveCloudConfig, signInCloud, saveCloudSession } = await import("../auth");
    const fake3 = createFakeCloud({ books: [], casRpcMissing: true });
    const cfg3 = { baseUrl: fake3.baseUrl, publishableKey: fake3.key, enabled: true };
    await saveCloudConfig(cfg3);
    const r = await signInCloud(cfg3, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake3.fetchImpl });
    if (!r.ok) throw new Error("假云登录没通");
    await saveCloudSession(r.session, USER);
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fake3.fetchImpl as unknown as typeof fetch;
    try {
      const out = await flushUnsent();
      expect(out.still).toBe(1);
      expect(loadUnsent()[0].reason).toBe("rpc_missing");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  /**
   * B1（2026-10-21 批次二）：`flushUnsent` 一只手横跨好几个 await（读账 → 读书架 → 逐格推 → 写回），
   * 而身份写在 `localStorage` 的 `sync-username` 上、中途会被换掉：登出、被踢（`handleKicked` 清了身份再 reload）、
   * 另一个人登进来。以前每步现算 `userKey(UNSENT_KEY)` ⇒ **读的是上一位的账，写进了新一位那格**。
   * 现在整趟只认开头那一把键（`entriesAt(ledgerKey)` / `writeAt(ledgerKey, …)`）。
   */
  it("补发在飞的 await 之间换了身份 ⇒ 留着的账不许搬进刚登进来那位那格，原因也读回开头那一格", async () => {
    noteUnsent("maps", HASH, "offline");
    stackPush.mockImplementationOnce(async () => {
      noteUnsent("maps", HASH, "server"); // 推手先把最新原因写回账上（此刻身份还没换）
      localStorage.setItem("sync-username", OTHER); // 写完这一发才换人
      return { status: "failed", why: "server" } as never;
    });

    const out = await flushUnsent();

    expect(out).toEqual({ pushed: 0, still: 1 });
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER}`), "上一位欠的账被写进了新一位那格＝他一开机看到「有 N 处没上云」说的是别人的书").toBeNull();
    // 坑 326 同族，但键也要跟着：换人之后再去现算 `userKey` 会读到新一位那格（空的），
    // 于是回落到本趟开头的快照，把推手刚写的原因盖回旧值。
    expect(JSON.parse(localStorage.getItem(userStorageKey) || "[]")).toMatchObject([{ kind: "maps", key: HASH, reason: "server" }]);
  });

  it("补发在飞之间身份被清空（登出／被踢）⇒ 不许落进不带后缀的裸键（那份清理名单只清 <键>:<用户名>）", async () => {
    noteUnsent("maps", HASH);
    stackPush.mockImplementationOnce(async () => {
      localStorage.removeItem("sync-username");
      return { status: "failed", why: "server" } as never;
    });

    await flushUnsent();

    expect(localStorage.getItem(UNSENT_KEY), "裸键落在设备上就没人清：换谁登进来都看得到，deleteUserData 也不碰它").toBeNull();
    expect(JSON.parse(localStorage.getItem(userStorageKey) || "[]")).toHaveLength(1);
  });

  it("那一格其实推成功了 ⇒ 销账必须销在开头那一格（不然界面那行永远挂着）", async () => {
    noteUnsent("maps", HASH);
    stackPush.mockImplementationOnce(async () => {
      localStorage.setItem("sync-username", OTHER);
      return { status: "pushed" } as never;
    });

    const out = await flushUnsent();

    expect(out).toEqual({ pushed: 1, still: 0 });
    expect(localStorage.getItem(userStorageKey), "推成功却销错了格子：上一位那行「有 1 处没上云」会永远挂着，下次开机再白推一发").toBeNull();
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER}`)).toBeNull();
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

  it("rpc_missing 的账：界面直接说“升级云端”，不许说成断网", () => {
    noteUnsent("notes", HASH, "rpc_missing");
    const entries = loadUnsent();
    expect(entries).toMatchObject([{ kind: "notes", key: HASH, reason: "rpc_missing" }]);

    const summary = unsentSummaryText(entries);
    expect(summary).toContain("升级写入函数");
    expect(summary).toContain("重新跑一次");
    expect(summary).not.toContain("断网");

    const flush = flushUnsentText({ pushed: 0, still: 1 }, entries);
    expect(flush).toContain("重新运行建库脚本");
    expect(flush).not.toContain("云端暂时连不上");
  });

  it("账一变就发窗口事件（书架那行不必等重载）", () => {
    const onChange = vi.fn();
    window.addEventListener(UNSENT_CHANGED_EVENT, onChange);
    try {
      noteUnsent("notes", HASH, "rpc_missing");
      expect(onChange).toHaveBeenCalledTimes(1);
      clearUnsent("notes", HASH);
      expect(onChange).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(UNSENT_CHANGED_EVENT, onChange);
    }
  });

  it("同一格再次失败会更新原因（先断网、后缺函数 ⇒ 按缺函数说）", () => {
    noteUnsent("notes", HASH, "offline");
    noteUnsent("notes", HASH, "rpc_missing");
    expect(loadUnsent()).toMatchObject([{ kind: "notes", key: HASH, reason: "rpc_missing" }]);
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

  it("signed_out 的账要说“登录后自动补”，不许套“断网”", () => {
    const entries = [{ kind: "notes" as const, key: "k".repeat(64), reason: "signed_out" as const }];
    expect(unsentSummaryText(entries)).toContain("云端未登录期间改的");
    expect(unsentSummaryText(entries)).toContain("登录云端后会自动补上");
    expect(unsentSummaryText(entries)).not.toContain("断网");
    const flush = flushUnsentText({ pushed: 0, still: 1 }, entries);
    expect(flush).toContain("云端未登录期间改的");
    expect(flush).not.toContain("断网");
  });

  it("五类的界面词都齐（label 表不许漏类）", () => {
    const kinds = Object.keys(UNSENT_KIND_LABEL) as UnsentKind[];
    expect(kinds).toHaveLength(5);
    for (const k of kinds) expect(UNSENT_KIND_LABEL[k].length).toBeGreaterThan(0);
  });
});
