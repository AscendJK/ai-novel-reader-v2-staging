/**
 * 口径 ㊀ 批次 1｜**后端那条腿改成"对账"**（设计 §3，制作人 2026-10-12 深夜
 * 「系统不能自己比对吗？看到前端没了就直接删除不就好了」＋「只要甲」）。
 *
 * 换掉的今天那两条规则（`useSyncOrchestration.ts:214-225` 与那条"joined 就自动下载"）：
 * - 今天：`novels` 行不在而章节墓碑在 ⇒ 跳过重新下载＝**拿一整本正文当收据**（㊀-B 不要）；
 * - 今天：`joined:true` 而本机没有 ⇒ 无条件整本下回来（这是"第二台设备自动搬整架"那件事，
 *   也正是"离线删过的书会不会回来"只能靠墓碑挡的原因——两条规则共用同一个输入，分不开）。
 * - ㊀：**每次同步都把自己书架的指纹／id 全集报上去，服务器列成 `joined` 而不在架的那本 ⇒ 发 `leave`、
 *   且不下载**。在线当场生效、离线下次自愈，**不读任何本机历史**（服务端 `leaveNovel` 本来就是硬删
 *   我那六张表的行，`server/database.js:343-351` ⇒ 零新服务端代码）。
 * - **甲**：这台设备**第一次**登这个账号（名字不在 `novel-reader-local-users` 里）⇒ 那一趟仍按服务器
 *   名单自动整架搬下来；此后不再自动。**空书架不对账**：这台一本都没有 ⇒ 一个字都不删
 *   （否则"刚被浏览器清过库的那一趟"会把后端属于我的账洗平＝事故，不是退仓）。
 *
 * IndexedDB 用真的（要判"库里那几行还在不在"，坑 211 同一层只算半个读数）；只有网络是桩。
 * ⚠ 这一档里"今天就是绿的"那几条（R5/R6 的后半）是**新行为锁**，不是立红——按规矩不许假称立过红，
 * 它们的判别力由批次 4 刀账那一栏逐条给出。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

type FakeResp = { ok: boolean; status: number; json: () => Promise<unknown> };
const apiFetch = vi.hoisted(() => vi.fn<(url: string, init?: { method?: string; body?: string }) => Promise<FakeResp>>()
  .mockImplementation(async () => ({ ok: true, status: 200, json: async () => [] })));
vi.mock("@/lib/api-client", () => ({ apiFetch, getEffectiveServerUrl: () => "" }));
vi.mock("@/sync/sync-bridge", () => ({ gatherChanges: vi.fn(), applyServerData: vi.fn(async () => undefined) }));
vi.mock("@/rag/index", () => ({ buildIndex: vi.fn(), retrieveRelevantWithDetails: vi.fn(), getBGEMeta: () => null }));
vi.mock("@/rag/model-loader", () => ({ downloadModel: vi.fn(async () => undefined) }));
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/broadcast", () => ({ broadcast: { send: vi.fn(), on: vi.fn(), close: vi.fn() } }));
vi.mock("@/lib/ai-task-queue", () => ({ cancelAllAiTasks: vi.fn() }));
vi.mock("@/lib/ai-state", () => ({ getAiRunning: () => false }));
vi.mock("@/stores/api-store", () => ({
  useAPIStore: Object.assign((s: (x: { loadFromDB: () => Promise<void> }) => unknown) => s({ loadFromDB: async () => undefined }), {
    getState: () => ({ loadFromDB: async () => undefined }),
  }),
}));

import { useSyncOrchestration } from "@/hooks/useSyncOrchestration";
import { getUserDB, setCurrentUser } from "@/db/database";
import { useNovelStore } from "@/stores/novel-store";

const USER = "retreat-leg-user";
const PENDING_LEAVE_KEY = `novel-reader-pending-leave:${USER}`;
const LOCAL_USERS_KEY = "novel-reader-local-users";

const chapter = (id: string, index: number, novelId: string) => ({
  id, novelId, index, title: `第${index + 1}章`, content: "正文。".repeat(20), startOffset: 0, endOffset: 40,
});
/** 服务器那一行：`joined` 是这一档唯一要变的输入 */
const srv = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `服务器上的《${id}》`, fileName: `${id}.txt`, fileFormat: "txt",
  totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, ...over,
});

/** 按剧本回话：列书单＋每本一章；`/leave` 与 `/join` 都算成功 */
function serve(novels: Array<Record<string, unknown>>) {
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.startsWith("/api/novels?")) return { ok: true, status: 200, json: async () => novels };
    if (method === "GET" && /\/api\/novels\/[^/]+\/chapters$/.test(url)) {
      const id = url.split("/")[3];
      return { ok: true, status: 200, json: async () => [chapter(`${id}-ch0`, 0, id)] };
    }
    return { ok: true, status: 200, json: async () => ({ novelId: url.split("/")[3] }) };
  });
}

const calls = (re: RegExp, method?: string) =>
  (apiFetch.mock.calls as unknown as Array<[string, { method?: string } | undefined]>)
    .filter(([u, i]) => re.test(u) && (method === undefined || i?.method === method));

async function run() {
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
  await act(async () => { await result.current.syncJoinedNovels(); });
}

/** 本机书架上有这本（书名行＋两章，数据完整） */
async function seedLocalOnShelf(id: string, over: Record<string, unknown> = {}) {
  const db = getUserDB();
  await db.novels.put({ id, title: `这台上的《${id}》`, fileName: `${id}.txt`, fileFormat: "txt", totalChars: 60, createdAt: 1, updatedAt: 1, ...over } as never);
  await db.chapters.bulkPut([chapter(`${id}-ch0`, 0, id), chapter(`${id}-ch1`, 1, id)] as never);
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  // 默认：这台**以前就登过**这个账号（甲那道闸的"此后"那一半）
  localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify([USER]));
  setCurrentUser(USER);
  vi.clearAllMocks();
  serve([]);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.summaries, db.notes, db.maps, db.graphs].map((t) => t.clear()));
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
});

describe("判据 R4｜服务器列成 joined 而本机书架没有 ⇒ 发 leave 且不下载（今天红：它会整本下回来）", () => {
  /**
   * 前提要说清：对账这一只手**要求这台报得出一个非空的书架**（R6 那道护栏）。
   * 所以这里每一臂都先摆一本"这台还在读的书"，被退掉的那本才是对账要处理的对象。
   * "用户把最后一本也删了"那一形交给当场那一发 `leave`＋`pending-leave` 那本待办账兜底
   * （见本档最后那条：它是"还没说出口的话"，不是"我删过什么"的收据）。
   */
  it("这一趟只对不在架的那本发 `POST /leave`，一章都不许拉", async () => {
    await seedLocalOnShelf("mine-x");
    serve([srv("mine-x"), srv("gone-1")]);

    await run();

    const leaves = calls(/\/api\/novels\/gone-1\/leave$/, "POST");
    expect(leaves, "对账这一发压根没打出去＝后端还以为我在读这本").toHaveLength(1);
    expect(calls(/\/api\/novels\/gone-1\/chapters$/), "已退仓的书被整本重新拉回来").toHaveLength(0);
    const db = getUserDB();
    expect(await db.novels.get("gone-1")).toBeUndefined();
    expect(await db.chapters.where("novelId").equals("gone-1").count()).toBe(0);
  });

  it("这条对账**不读任何本机账本**：`pending-leave` 那本账为空也要发得出去", async () => {
    // 自愈那一形（设计 §8 J5）：删书那趟可以不入任何账，靠每次同步比对
    expect(localStorage.getItem(PENDING_LEAVE_KEY), "桩不许往待补发账里写东西").toBeNull();
    await seedLocalOnShelf("mine-x");
    serve([srv("mine-x"), srv("gone-2")]);

    await run();

    expect(calls(/\/api\/novels\/gone-2\/leave$/, "POST"), "没有账就不发＝㊀-C 的「比对取代送达」没落地").toHaveLength(1);
  });

  it("本地数据完整的那本一个字节都不许动（服务器 joined=false 也一样）——㊀ 不撤这条保命防线", async () => {
    await seedLocalOnShelf("keep-1");
    serve([srv("keep-1", { joined: false })]);

    await run();

    const db = getUserDB();
    expect(await db.novels.get("keep-1"), "本地已有的书被 joined=false 抹掉过（历史教训，注释里写着）").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("keep-1").count()).toBe(2);
    expect(calls(/\/api\/novels\/keep-1\/leave$/, "POST"), "这本还在书架上，对账不许把它撤了").toHaveLength(0);
  });

  it("在架那本与已退仓那本同框时，只撤不在架的那一本", async () => {
    await seedLocalOnShelf("keep-2");
    serve([srv("keep-2"), srv("gone-3")]);

    await run();

    expect(calls(/\/api\/novels\/keep-2\/leave$/, "POST")).toHaveLength(0);
    expect(calls(/\/api\/novels\/gone-3\/leave$/, "POST")).toHaveLength(1);
    expect(await getUserDB().novels.get("keep-2")).toBeTruthy();
  });
});

describe("判据 R5｜甲：这台第一次登这个账号那一趟仍自动整架搬下来（新行为锁，今天恰好也绿）", () => {
  it("名字不在本机用户名单里 ⇒ 按服务器名单下载，且**不发** leave", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(["someone-else"]));
    serve([srv("first-1"), srv("first-2")]);

    await run();

    const db = getUserDB();
    expect(await db.novels.get("first-1"), "换设备第一趟要能看到书（甲批的那条形）").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("first-1").count()).toBe(1);
    expect(await db.novels.get("first-2")).toBeTruthy();
    expect(calls(/\/leave$/, "POST"), "第一次登录这一趟不许把服务器名单当成「这台都删过了」").toHaveLength(0);
    expect(useNovelStore.getState().novels.map((n) => n.id)).toEqual(expect.arrayContaining(["first-1", "first-2"]));
  });

  it("同一个人第二趟起就不再自动搬（这台已经有自己的书架了）", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify([USER]));
    await seedLocalOnShelf("mine-1");
    serve([srv("mine-1"), srv("other-9")]);

    await run();

    expect(await getUserDB().novels.get("other-9"), "第二次还自动搬＝前端不再是权威").toBeUndefined();
    expect(calls(/\/api\/novels\/other-9\/leave$/, "POST")).toHaveLength(1);
  });
});

describe("判据 R6｜空书架不对账：这台一本都没有 ⇒ 后端一个字不删（今天红：会把三本全下回来）", () => {
  it("书架为空而名字在本机名单里 ⇒ 既不下书也不发 leave（刚被清过库的那一趟不许替我做决定）", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify([USER]));
    serve([srv("wipe-1"), srv("wipe-2"), srv("wipe-3")]);

    await run();

    expect(calls(/\/leave$/, "POST"), "空书架当成「这台把这三本都删了」＝事故，不是退仓").toHaveLength(0);
    expect(calls(/\/chapters$/), "这一趟也不该下书").toHaveLength(0);
    expect(await getUserDB().novels.count()).toBe(0);
  });
});

describe("判据 R6b｜删到空书架那一趟：对账停手，由当场那一发＋待办账兜底（护栏不能把退仓堵死）", () => {
  it("最后一本也没了 ⇒ 对账这一只手停手，但账上那一条 `leave` 必须发得出去", async () => {
    const { enqueuePendingLeave } = await import("@/sync/pending-leave");
    enqueuePendingLeave("last-one");
    serve([srv("last-one"), srv("other-1")]);

    await run();

    expect(calls(/\/api\/novels\/last-one\/leave$/, "POST"),
      "这一形唯一的出口是删书那一刻入的那条待办账（它记的是「这句话还没说出口」，不是「我删过什么」）").toHaveLength(1);
    expect(calls(/\/api\/novels\/other-1\/leave$/, "POST"),
      "这台报不出书架 ⇒ 不许把服务器列的另外那本也判成退仓").toHaveLength(0);
    expect(calls(/\/chapters$/), "护栏这一趟同样不下书").toHaveLength(0);
  });
});
