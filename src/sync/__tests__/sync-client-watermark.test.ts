/**
 * SyncClient 水位与门控语义测试（批次 6：R-13 R-51 客户端侧）
 *
 * R-13：服务端因小说缺失而拒收（孤儿）时水位不提交，等补传后重试。
 *       但父小说既不在服务器也不在本地时补传永久无望——旧实现于是每轮重收重推
 *       同一批、水位与 last-push-time 永久不动，整条同步静默空转。
 *       现在最多让 3 轮，之后强制推进水位并留 warn。
 * R-51：登录冲突决策窗口的定时器同步门控必须可解除（客户端侧语义）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ merged: true, data: {} }) })),
}));

import { apiFetch } from "@/lib/api-client";
import "fake-indexeddb/auto";
import { SyncClient } from "../sync-client";
import { getUserDB, setCurrentUser } from "@/db/database";
import { markRetired } from "../retired-books";
import type { GatherResult } from "../sync-bridge";
import type { SyncData } from "../types";

const mockFetch = vi.mocked(apiFetch);

const USER = "watermark-user";
const SYNC_TIME_KEY = `novel-reader-last-sync-time:${USER}`;
const LAST_PUSH_KEY = `novel-reader-last-push-time:${USER}`;

function makeGather(): GatherResult {
  return {
    data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<SyncData>,
    hasMore: false,
    maxUpdatedAt: 5_000,
  };
}

function newClient(gather: () => Promise<GatherResult>, isAiRunning: () => boolean = () => false) {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem(SYNC_TIME_KEY, "0");
  localStorage.removeItem(LAST_PUSH_KEY);
  const client = new SyncClient();
  client.start({
    gatherChanges: gather,
    applyData: async () => {},
    isAiRunning,
    onKicked: () => {},
  });
  return client;
}

/** 让 push 响应带上（或不带）孤儿小说 */
function respondWithOrphans(novelIds: string[] | undefined) {
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ merged: true, data: {}, orphanedNovelIds: novelIds }),
  } as unknown as Response));
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockClear();
  respondWithOrphans(undefined);
});

describe("积压分批的自动续跑", () => {
  it("hasMore ⇒ 1 秒后自动推第二批；两批都推完才落水位", async () => {
    const gather = vi.fn()
      .mockResolvedValueOnce({
        data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<SyncData>,
        hasMore: true, maxUpdatedAt: 5_000,
      })
      .mockResolvedValueOnce({
        data: { summaries: [{ id: "s2", novelId: "n1", updatedAt: 6_000 }] } as Partial<SyncData>,
        hasMore: false, maxUpdatedAt: 6_000,
      });
    const client = newClient(gather);

    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(gather, "第二批只能由那 1 秒定时器发起").toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SYNC_TIME_KEY), "积压没推完不许提交持久水位").toBe("0");

    await vi.waitFor(() => expect(gather).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await vi.waitFor(() => expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0"), { timeout: 3000 });

    expect(mockFetch.mock.calls.filter(([p]) => String(p).includes("/push")), "两批各推一发").toHaveLength(2);
    expect(localStorage.getItem(LAST_PUSH_KEY)).not.toBeNull();

    client.stop();
  }, 20000);
});

describe("R-13 孤儿水位", () => {
  it("孤儿最多让 3 轮不提交水位，第 4 轮强制推进并留日志", async () => {
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    respondWithOrphans(["missing-novel"]);

    for (let round = 1; round <= 3; round++) {
      expect(await client.syncOnce({ force: true })).toBe(true);
      expect(localStorage.getItem(SYNC_TIME_KEY)).toBe("0");   // 仍在等补传
    }

    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0"); // 水位已推进
    expect(localStorage.getItem(LAST_PUSH_KEY)).not.toBeNull();
    expect(warn.mock.calls.flat().join(" ")).toContain("孤儿记录");

    warn.mockRestore();
    client.stop();
  }, 20000);

  it("孤儿消失后计数归零：下一批孤儿仍可先等补传，不是一次性烧完额度", async () => {
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);

    respondWithOrphans(["n-x"]);
    await client.syncOnce({ force: true });
    await client.syncOnce({ force: true });

    // 补传成功的一轮：无孤儿 → 提交水位并把计数清零
    respondWithOrphans(undefined);
    localStorage.setItem(SYNC_TIME_KEY, "0");
    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0");

    // 再遇孤儿：应重新享有 3 轮等待额度，而不是立刻提交
    localStorage.setItem(SYNC_TIME_KEY, "0");
    respondWithOrphans(["n-y"]);
    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(localStorage.getItem(SYNC_TIME_KEY)).toBe("0");

    client.stop();
  }, 20000);

  it("积压分批（hasMore）期间不提交水位，也不消耗孤儿额度", async () => {
    const gather = vi.fn(async (): Promise<GatherResult> => ({
      ...makeGather(),
      hasMore: true,
    }));
    const client = newClient(gather);
    respondWithOrphans(["n-z"]);

    for (let i = 0; i < 5; i++) {
      await client.syncOnce({ force: true });
    }
    expect(localStorage.getItem(SYNC_TIME_KEY)).toBe("0");

    client.stop();
  }, 20000);
});

describe("R-51 登录门控（客户端侧）", () => {
  it("门控只挡定时器驱动的同步，显式 force 与解除门控后照常同步", async () => {
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);

    client.setTimerSyncGate(true);
    expect(await client.syncOnce()).toBe(false);
    expect(gather).not.toHaveBeenCalled();
    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(gather).toHaveBeenCalledTimes(1);

    client.setTimerSyncGate(false);
    expect(await client.syncOnce()).toBe(true);
    expect(gather).toHaveBeenCalledTimes(2);

    client.stop();
  }, 20000);
});

/**
 * 审查 R2-2（10-13 第二轮代码审查）：**服务端下发的行没落住时，水位不许推进**。
 *
 * 病灶：`applyServerData` 每张表各自 `try/catch`、只 `console.error`（`sync-bridge.ts`），
 * 而 `syncOnce` 拿到 `ok` 之后**无条件** `settleAfterPush`（`sync-client.ts` 里那一步落水位）
 * ⇒ 那一批里没落住的那几条，这台**永久看不到**（增量拉取按水位走，服务器不会再发第二遍）。
 * 与 R-13 孤儿那条同一形状：**最多让 3 轮**，第 4 轮强制推进并留日志（不然永远重拉同一批）。
 */
describe("审查 R2-2 收包没落住时的水位", () => {
  function clientWithApply(applyData: () => Promise<void>) {
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, "0");
    localStorage.removeItem(LAST_PUSH_KEY);
    const client = new SyncClient();
    client.start({
      gatherChanges: async () => makeGather(),
      applyData,
      isAiRunning: () => false,
      onKicked: () => {},
    });
    return client;
  }

  const pullWith = (payload: unknown) =>
    mockFetch.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ merged: true, data: payload }),
    } as unknown as Response));

  it("落库失败那一轮水位不动、要留日志；连败 3 轮之后第 4 轮才强制推进（否则永远重拉同一批）", async () => {
    const client = clientWithApply(async () => {
      throw new Error("本机那张表没落住（QuotaExceededError）");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pullWith({ summaries: [{ id: "s2", novelId: "n1", updatedAt: 6_000 }] });

    for (let round = 1; round <= 3; round++) {
      await client.syncOnce({ force: true });
      expect(localStorage.getItem(SYNC_TIME_KEY), `第 ${round} 轮：没落住就不许推水位`).toBe("0");
    }
    await client.syncOnce({ force: true });
    expect(localStorage.getItem(SYNC_TIME_KEY), "连败到上限要推进，不然每轮重拉同一批空转").not.toBe("0");
    expect(warn.mock.calls.flat().join(" "), "要留日志点名是「没落住」，不许只在 console.error 里").toContain("没落住");

    client.stop();
  });

  it("正控：落库成功时水位照常推进", async () => {
    const client = clientWithApply(async () => {});
    pullWith({ summaries: [{ id: "s3", novelId: "n1", updatedAt: 7_000 }] });

    expect(await client.syncOnce({ force: true })).toBe(true);
    expect(localStorage.getItem(SYNC_TIME_KEY)).not.toBe("0");

    client.stop();
  });
});

/**
 * F7①／H10（2026-10-15 夜量的那一格）：**设备的钟往回跳之后，那台写的东西还上不上得去**。
 *
 * 病理：水位是本地时钟记的（`commitWatermark` 取 `max(旧水位, 批内最大+1, 本轮起点)`），
 * 而收集用 `updatedAt >= 水位` ⇒ 钟回跳后新写入的 `updatedAt` 比水位小，永远被挡住（实测 `PROBE 钟慢 notes=0`）。
 * 修法：**水位跑到未来**（＝回跳的指纹）那一趟把收集起点退到 0，靠 `pushedVersions` 去重。
 * 两臂缺一不可：①回跳 ⇒ 起点是 0 ②**对照臂**：钟正常 ⇒ 起点就是水位（不许每趟都全量重扫）。
 */
describe("F7①｜水位跑到未来（钟回跳）⇒ 这一趟的收集起点退到 0；正常时一个字不动", () => {
  it("①水位在未来两天 ⇒ 传给 gatherChanges 的起点是 0", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, String(Date.now() + 2 * 24 * 60 * 60 * 1000));   // 水位在未来＝钟回跳过
    localStorage.removeItem(LAST_PUSH_KEY);
    const client = new SyncClient();
    client.start({ gatherChanges: gather, applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });

    await client.syncOnce({ force: true });

    expect(gather.mock.calls[0]?.[0], "钟回跳后写的东西 updatedAt 比水位小 ⇒ 起点不退到 0 就永远上不去").toBe(0);
    client.stop();
  });

  it("②对照臂：钟正常 ⇒ 起点就是水位（不许每趟都退到 0 去全量重扫）", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    // 水位要在**构造之前**落盘：`new SyncClient()` 在构造函数里就读它（`sync-client.ts:87`）——
    // 先 `newClient` 再 setItem，读到的还是 0（我第一次就这么写，量到的是"0 对 0"的假对照）。
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, "1234");
    localStorage.removeItem(LAST_PUSH_KEY);
    const client = new SyncClient();
    client.start({ gatherChanges: gather, applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });

    await client.syncOnce({ force: true });

    expect(gather.mock.calls[0]?.[0], "正常时钟下退到 0＝每 30 秒全表重扫一次").toBe(1234);
    client.stop();
  });
});

/**
 * H9（2026-10-15 夜量的那一格）：**服务器那份历史没了 ⇒ 那一趟要全量重推回去**。
 *
 * 病理：六张表只有"按水位增量推"这一条腿，没有任何"服务器没我这行 ⇒ 重推"的腿
 * ⇒ 后端库被清过／换过一台之后，**历史不会自己回去**（新设备登录后端时拉不到老设备的历史）。
 * 修法：服务端在 push 回包里带**四表行数**（`tableCounts`），客户端与**本机行数**比，
 * 少了就挂一枚"下一趟全量重扫"（＝把收集起点退到 0），**一次性消费**并带 24 小时节流。
 *
 * 三臂：①少了 ⇒ 下一趟起点 0、且**只那一趟**（第三趟回到水位）②**对照臂**：没少 ⇒ 不动
 * ③刚重扫过（< 24 小时）⇒ 再报少也不挂（免得一个长期偏小的读数把每一趟都变成全表重扫）。
 */
describe("H9｜服务器行数比本机少 ⇒ 下一趟全量重扫一次（一次性 + 24 小时节流）", () => {
  const NOTE_KEY = "novel-reader-need-full-rescan:" + USER;
  const LAST_KEY = "novel-reader-last-full-rescan:" + USER;
  const respondWith = (tableCounts: Record<string, number> | undefined) =>
    mockFetch.mockImplementation(async () => ({
      ok: true, status: 200,
      json: async () => ({ merged: true, data: {}, ...(tableCounts ? { tableCounts } : {}) }),
    } as unknown as Response));

  beforeEach(async () => {
    setCurrentUser(USER);
    const db = getUserDB();
    await Promise.all([db.summaries, db.notes, db.maps, db.graphs].map((t) => t.clear()));
    // 本机两条笔记（下面那一臂要"服务器比本机少"）
    await db.notes.bulkPut([
      { id: "n1", novelId: "nv", chapterId: "c1", chapterTitle: "第一章", content: "a", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 10 },
      { id: "n2", novelId: "nv", chapterId: "c1", chapterTitle: "第一章", content: "b", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 20 },
    ] as never);
  });

  it("①服务器报得比本机少 ⇒ 下一趟起点退到 0；那一趟之后回到水位（一次性）", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    const client = newClient(gather);
    localStorage.setItem(SYNC_TIME_KEY, "0");
    respondWith({ summaries: 0, notes: 1, maps: 0, graphs: 0 });   // 本机 2 条笔记、服务器 1 条 ⇒ 少了

    await client.syncOnce({ force: true });     // 这一趟发现"少了"，挂标记
    expect(localStorage.getItem(NOTE_KEY), "发现了却不挂标记＝这条腿不存在").not.toBeNull();

    gather.mockClear();
    const before = Number(localStorage.getItem(SYNC_TIME_KEY));
    await client.syncOnce({ force: true });     // 这一趟全量重扫
    expect(gather.mock.calls[0]?.[0], "挂了标记却没退回 0＝历史还是推不回去").toBe(0);
    expect(localStorage.getItem(NOTE_KEY), "标记要一次性消费掉").toBeNull();

    gather.mockClear();
    await client.syncOnce({ force: true });     // 第三趟：回到水位（不再全表重扫）
    expect(gather.mock.calls[0]?.[0], "不退回去＝每 30 秒全表重扫一次").toBeGreaterThanOrEqual(before);
    expect(localStorage.getItem(LAST_KEY), "重扫过要记一笔时刻（节流用）").not.toBeNull();
    client.stop();
  });

  it("②对照臂：服务器不比本机少（一样多/更多）⇒ 不挂标记、起点照旧是水位", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    const client = newClient(gather);
    localStorage.setItem(SYNC_TIME_KEY, "0");
    respondWith({ summaries: 5, notes: 2, maps: 9, graphs: 9 });

    await client.syncOnce({ force: true });

    expect(localStorage.getItem(NOTE_KEY), "没少也挂标记＝每趟全表重扫").toBeNull();

    gather.mockClear();
    await client.syncOnce({ force: true });
    expect(gather.mock.calls[0]?.[0], "正常情形起点就该是水位").toBeGreaterThan(0);
    client.stop();
  });

  it("③节流：刚全量重扫过（< 24 小时）⇒ 再报少也不挂", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    const client = newClient(gather);
    localStorage.setItem(SYNC_TIME_KEY, "0");
    localStorage.setItem(LAST_KEY, String(Date.now() - 60_000));   // 一分钟前刚扫过
    respondWith({ summaries: 0, notes: 1, maps: 0, graphs: 0 });

    await client.syncOnce({ force: true });

    expect(localStorage.getItem(NOTE_KEY), "一个长期偏小的读数会把每一趟都变成全表重扫").toBeNull();
    client.stop();
  });
});


/**
 * H（制作人 2026-10 报的现象：「**小窗口下模型问答一次之后，同步还动不动**」）。
 *
 * 这一条为什么落在这儿：他报的现象拆开是两件事——
 *  ① **闸本身**：有 AI 活儿时这一趟同步不动（`doSync` 里 `if (this.isAiRunning()) return`）；
 *  ② **闸能不能自己松开**：活儿干完之后那个值必须回到 false（`src/lib/ai-state.ts` 里
 *     `getAiRunning()` 现在是任务台账的**派生值**，粘不住；那一半由
 *     `src/lib/__tests__/ai-task-queue.test.ts` 的"赖着不走的 body 不许把它永久钉在 true"钉着）。
 * 这里钉①，而且钉两件他真正会看到的：
 *  **被挡下的那一趟不许把这一笔吃掉**（水位不动 ⇒ 下一趟还带得上），以及**活儿完了下一趟真发出去**。
 */
describe("H：有 AI 活儿时这一趟同步不动，活儿完了立刻能动（他报的那条现象）", () => {
  const pushBodies = () =>
    mockFetch.mock.calls
      .filter(([u]) => u === "/api/sync/push")
      .map(([, i]) => String((i as { body?: string } | undefined)?.body ?? ""));

  it("闸关着（AI 在跑）⇒ 一发都不出、水位不动；闸松开 ⇒ 下一趟真发出去，那一笔还在", async () => {
    const gather = vi.fn(async () => makeGather());
    let aiRunning = true;
    const client = newClient(gather, () => aiRunning);

    await client.pushNow();
    expect(mockFetch, "AI 跑着时这一趟不许打公网（那是白推：正文正在被改）").not.toHaveBeenCalled();
    expect(localStorage.getItem(SYNC_TIME_KEY), "被挡下的那趟不许顺手把水位推上去——推了就丢掉这一笔").toBe("0");

    // 活儿干完（台账清空 ⇒ getAiRunning() 变 false）——这里直接把闸松开
    aiRunning = false;
    await client.pushNow();

    expect(pushBodies(), "活儿完了这一趟要真发出去").toHaveLength(1);
    expect(pushBodies()[0], "被挡下那一笔（s1）要照样在这一发里——不许因为挡过一次就丢了").toContain("s1");
    expect(localStorage.getItem(SYNC_TIME_KEY), "真发出去之后水位才往前走").not.toBe("0");
  });

  it("对照臂：闸本来就是开的 ⇒ 第一趟就发出去（把'一发都不出'钉在闸上，不是钉在别的地方）", async () => {
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather, () => false);

    await client.pushNow();
    expect(pushBodies()).toHaveLength(1);
  });
});

/**
 * R6A-8（第六轮复审）：显式 pushNow 被锁/AI 闸/门控**静默吞掉**——孤儿重试 3 轮宽限内
 * AI 一直跑 ⇒ 那批孤儿就此不再上行，调用方拿到的 undefined 什么都说明不了。
 * 修法口径：跳过不再无声——pushNow 回 false 且 console.warn 点名原因（AI 闸/门控/离线/未登录）；
 * 多标签锁那一腿**保持安静**（同账号另一标签在同步是常态，不是用户要听的）。
 */
describe("R6A-8：显式 pushNow 被吞要说一声（不再静默）", () => {
  it("AI 闸吞掉那一趟 ⇒ pushNow 回 false 且 warn 点名 AI（孤儿重试点从此看得见为什么没推）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gather = vi.fn(async () => makeGather());
    let aiRunning = true;
    const client = newClient(gather, () => aiRunning);

    const ok = await client.pushNow();
    expect(ok, "这一趟没推成，调用方必须拿得到 false").toBe(false);
    expect(warn.mock.calls.flat().join(" "), "跳过原因要点名（AI），不许一句不吭").toContain("AI");
    expect(mockFetch).not.toHaveBeenCalled();

    // 闸松开后再推：回 true，warn 不再追加（每次 pushNow 只说这一趟自己的事）
    warn.mockClear();
    aiRunning = false;
    expect(await client.pushNow()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("登录门控吞掉那一趟 ⇒ warn 点名门控；锁定被另一标签占住 ⇒ 保持安静（常态不刷屏）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const gather = vi.fn(async () => makeGather());
    const client = newClient(gather);

    client.setTimerSyncGate(true);
    expect(await client.pushNow()).toBe(false);
    expect(warn.mock.calls.flat().join(" ")).toContain("登录");

    client.setTimerSyncGate(false);
    // 多标签锁：占住锁 ⇒ 本页跳过。锁的分支要求 navigator.locks 在场
    const anyNav = navigator as unknown as { locks?: unknown };
    const hadLocks = "locks" in anyNav;
    if (!hadLocks) {
      // Web Locks 的 ifAvailable 双形状都支持：三参（带回调，产品用的形状）与两参（直接返回 Lock|null）
      Object.defineProperty(anyNav, "locks", {
        configurable: true,
        value: {
          request: async (_name: string, _opts: unknown, cb?: (lock: null) => Promise<boolean>) => {
            if (typeof cb === "function") return await cb(null);
            return null;
          },
        },
      });
    }
    try {
      // 占住锁的形状：request 回 null ⇒ 本页跳过（两参断言视图收紧为返回 null）
      (anyNav.locks as { request: (n: string, o: unknown) => Promise<null> }).request = async (_n: string, _o: unknown, cb?: (l: null) => Promise<boolean>): Promise<null> => {
        if (typeof cb === "function") return (await cb(null)) as unknown as null;
        return null;
      };
      expect(await client.pushNow(), "另一标签在同步：这一趟确实没推").toBe(false);
      expect(warn.mock.calls.flat().join(" "), "锁那腿不许 warn 刷屏（多开是常态，只 log）").not.toContain("another tab");
      expect(log.mock.calls.flat().join(" ")).toContain("another tab");
    } finally {
      if (!hadLocks) delete (anyNav as { locks?: unknown }).locks;
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

/**
 * 第八轮 P1#6：回跳趟修了「起点退 0」却没修「水位落回」——commitWatermark 仍取
 * `Math.max(旧水位,…)`，未来水位永不到期：之后每一趟 clockWentBack 都为真，
 * 每 30s 全量重扫重推，直到墙钟追上未来水位。回跳趟推完后水位必须落回本轮起点。
 */
describe("第八轮 P1#6｜钟回跳那一趟推完后，水位必须落回当前时刻", () => {
  it("未来水位推完一批 ⇒ 落盘水位≤本轮起点附近，不许停在未来", async () => {
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, String(Date.now() + 3600_000)); // 水位在未来＝钟回跳过
    localStorage.removeItem(LAST_PUSH_KEY);
    const client = new SyncClient();
    client.start({ gatherChanges: gather, applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });

    const before = Date.now();
    expect(await client.syncOnce({ force: true })).toBe(true);

    const wm = Number(localStorage.getItem(SYNC_TIME_KEY));
    expect(wm, `水位必须落回本轮起点附近（before=${before}），不许被 Math.max 钉在未来`).toBeLessThanOrEqual(before + 60_000);
    expect(wm).toBeGreaterThanOrEqual(before);
    client.stop();
  });

  it("对照臂：钟正常 ⇒ 水位照旧取 max(旧水位, 批内最大+1)，一个字不动", async () => {
    const past = Date.now() - 60_000;
    const gather = vi.fn<(floor?: number, exclude?: ReadonlyMap<string, number>) => Promise<GatherResult>>(async () => makeGather());
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, String(past));
    localStorage.removeItem(LAST_PUSH_KEY);
    const client = new SyncClient();
    client.start({ gatherChanges: gather, applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });

    expect(await client.syncOnce({ force: true })).toBe(true);

    // 批内最大 updatedAt=5000 是老时间戳：正常趟取 max(旧水位, 5001, 起点)=起点附近
    const wm = Number(localStorage.getItem(SYNC_TIME_KEY));
    expect(wm).toBeGreaterThanOrEqual(past);
    expect(wm).toBeLessThanOrEqual(Date.now() + 60_000);
    client.stop();
  });
});

/**
 * 第八轮 P2：H9 的两侧口径不一致——`countLocalRows` 数**全表**，gatherChanges 却把
 * retired 书的行挡在 payload 外。退过书的设备从此永远"服务器比本机少"⇒ 每 24h
 * 强制一次全量重扫重推。本机口径必须与收集同刀：retired 书的行不数。
 */
describe("第八轮 P2：H9 本机口径扣掉 retired 书的行", () => {
  it("本机含 retired 书的行、服务器与活跃行一致 ⇒ 不挂全量重扫", async () => {
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(SYNC_TIME_KEY, "0");
    localStorage.removeItem(`novel-reader-need-full-rescan:${USER}`);
    localStorage.removeItem(`novel-reader-last-full-rescan:${USER}`);
    const db = getUserDB();
    setCurrentUser(USER);
    await Promise.all([db.summaries, db.notes, db.maps, db.graphs].map((t) => t.clear()));
    await db.summaries.bulkPut([
      { id: "act-1", novelId: "n-active", chapterId: "c1", chapterTitle: "t", content: "b", tokensUsed: 0, createdAt: 1, updatedAt: 5_000, type: "chapter" },
      { id: "old-1", novelId: "n-old", chapterId: "c2", chapterTitle: "t", content: "b", tokensUsed: 0, createdAt: 1, updatedAt: 4_000, type: "chapter" },
      { id: "old-2", novelId: "n-old", chapterId: "c3", chapterTitle: "t", content: "b", tokensUsed: 0, createdAt: 1, updatedAt: 4_100, type: "chapter" },
    ] as never);
    markRetired("n-old");

    mockFetch.mockImplementation(async () => ({
      ok: true, status: 200,
      json: async () => ({ merged: true, data: {}, tableCounts: { summaries: 1, notes: 0, maps: 0, graphs: 0 } }),
    }) as unknown as Response);

    const client = new SyncClient();
    client.start({ gatherChanges: async () => makeGather(), applyData: async () => {}, isAiRunning: () => false, onKicked: () => {} });
    expect(await client.syncOnce({ force: true })).toBe(true);

    expect(
      localStorage.getItem(`novel-reader-need-full-rescan:${USER}`),
      "服务器与活跃行数一致 ⇒ 不许挂全量重扫（旧行形状拿全表数比，退过书的设备每 24h 重扫重推）",
    ).toBeNull();
    client.stop();
  });
});
