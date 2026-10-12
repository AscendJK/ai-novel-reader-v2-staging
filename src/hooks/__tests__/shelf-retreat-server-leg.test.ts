/**
 * 口径 ㊁ 批次 9｜**后端那条腿不再比对**：这台同步里压根不许有 `leave` 这一发（设计 §19，制作人 2026-10-12 午
 * 「我接受你的全部建议」＋「第一格待办要」＋「第二格新设备自动搬」）。
 *
 * 为什么把 ㊀-C 那条对账腿整条拆掉（读代码读出来的，不是猜的）：
 * - 「这个人的书架」这件事**后端本来就记着**（`server/database.js:53` 的 `user_novels`，PK `(username, novel_id)`，
 *   **账号级、没有设备这一维**）。㊀-C 让它听「这台」的：`joined:true` 而这台的清单里没有 ⇒ 发 `leave`，
 *   而 `leaveNovel`（`server/database.js:343-351`）是**硬删我这个用户名下那六张表**。
 * - 连起来的后果：**第二台设备第一次同步，就会把老设备在这个账号后端的笔记／摘要／地图／图谱／进度抹掉**
 *   （那台桌上没有这些书＝对账判定"这个人不要了"）。而且抹完不会自己长回来——推送是增量的
 *   （`src/sync/sync-client.ts:301` 起 `gatherChanges(lastSyncTime)`），老笔记的 `updatedAt` 早在水位之前。
 * - 「这台没有这本」只能说明**这家**，永远不能说明**这个人**。所以这一格不修，换什么话术都是打补丁。
 *
 * ㊁ 的形状（这三条判据就是它）：
 * 1. **划卡只有一个人有权**：做了删除动作的那台，在删除那一刻发 `leave`（＋同一个动作里摘掉云上那五格，见组件那一档）；
 *    送不出去的话**攥在本地待办**（`pending-leave`，说成功即消失＝"还没说出口的话"，不是"我删过什么"的存档）。
 * 2. **同步里不许有 `leave`**：这台列到 `joined` 而本机没有的书 ⇒ 按账号名单**自动搬下来**（第二格），
 *    既不划卡也不摘格——本机空架／第一次登录／第二次登录**同一条规矩**（㊀ 那两道护栏与"甲"那一次性的闸随之消失）。
 * 3. **卡是并集**：`join` 由"这台有这本"产生，`leave` 只由删除产生 ⇒ 一台导入的书会自动出现在这个账号的所有设备（固有代价，话术批次要点名）。
 *
 * IndexedDB 用真的（要判"库里那几行还在不在"，坑 211 同一层只算半个读数）；只有网络是桩。
 * ⚠ 这一档里"今天就是绿的"那几条是**新行为锁**，不是立红——按规矩不许假称立过红，判别力由批次 9 刀账那一栏逐条给出。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

type FakeResp = { ok: boolean; status: number; json: () => Promise<unknown> };
const apiFetch = vi.hoisted(() => vi.fn<(url: string, init?: { method?: string; body?: string }) => Promise<FakeResp>>()
  .mockImplementation(async () => ({ ok: true, status: 200, json: async () => [] })));
vi.mock("@/lib/api-client", () => ({ apiFetch, getEffectiveServerUrl: () => "" }));
/**
 * 云上那半句的补发那一支（判据 T2 的靶）：整档默认"这趟没补成"（`delivered` 空），
 * 只有 T2 那两臂各改自己那一发。真的 `replayRetreats` 会去开 `openCloudGate`，
 * 而这一档 localStorage 里压根没有云配置 ⇒ 永远 `skipped:off`，那样只测得到闸、测不到挂点。
 */
type ReplayOut = { delivered: Array<{ novelId: string; contentHash: string }>; held: Array<{ novelId: string; contentHash: string }> };
const replayRetreats = vi.hoisted(() => vi.fn<(deps: unknown, pending: unknown) => Promise<ReplayOut>>()
  .mockResolvedValue({ delivered: [], held: [] }));
vi.mock("@/cloud/reconcile", () => ({ replayRetreats }));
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

/**
 * 按剧本回话：列书单＋每本一章；`/leave` 与 `/join` 都算成功。
 *
 * **桩要跟着 `leave` 改口**（`left` 那本之后回 `joined:false`）：真实服务器收了 `leave` 就不再把那本
 * 列成我的借书，写死的 `joined:true` 等于替产品把那一发"已经送达"的后果抹掉——㊁ 这一档里
 * 「补发完就不该再搬下来」那一臂会绿在我的桩上而不是绿在产品上（记忆里那条"桩不忠实"同族）。
 */
function serve(novels: Array<Record<string, unknown>>) {
  const left = new Set<string>();
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.startsWith("/api/novels?")) {
      return { ok: true, status: 200, json: async () => novels.map((n) => (left.has(String(n.id)) ? { ...n, joined: false } : n)) };
    }
    if (method === "GET" && /\/api\/novels\/[^/]+\/chapters$/.test(url)) {
      const id = url.split("/")[3];
      return { ok: true, status: 200, json: async () => [chapter(`${id}-ch0`, 0, id)] };
    }
    if (method === "POST" && /\/leave$/.test(url)) left.add(url.split("/")[3]);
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

describe("判据 T1｜服务器 `joined` 而本机没有 ⇒ 按账号名单搬下来，**同步里一个字都不许划卡**（今天红：这台会替整个账号退掉它）", () => {
  it("这台有一本在读，卡上另一本不在架 ⇒ 那本整本下回来，`leave` 零发", async () => {
    await seedLocalOnShelf("mine-x");
    serve([srv("mine-x"), srv("other-device-reads")]);

    await run();

    const db = getUserDB();
    expect(calls(/\/api\/novels\/other-device-reads\/leave$/, "POST"),
      "「这台没有这本」被当成「这个人不要这本」＝另一台在这个账号后端的笔记／摘要／地图／图谱／进度被硬删（`database.js:343`）").toHaveLength(0);
    expect(calls(/\/api\/novels\/other-device-reads\/chapters$/), "第二格＝新设备自动搬：这一发必须打出去").toHaveLength(1);
    expect(await db.novels.get("other-device-reads"), "搬下来要真落到本机库里").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("other-device-reads").count()).toBe(1);
  });

  it("本机空架（刚清过库／新装的一台）⇒ 整架按名单搬，仍然零 `leave`（㊀ 那道「空书架不对账」护栏随之消失，因为不再比对）", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify([USER]));
    serve([srv("wipe-1"), srv("wipe-2"), srv("wipe-3")]);

    await run();

    expect(calls(/\/leave$/, "POST"), "空书架不等于「这个人把这三本都删了」，它只说明这台还没要过").toHaveLength(0);
    const db = getUserDB();
    for (const id of ["wipe-1", "wipe-2", "wipe-3"]) {
      expect(await db.novels.get(id), `空架那一趟要按账号名单把《${id}》搬下来`).toBeTruthy();
    }
  });

  it("这台第一次登这个账号那一趟同一条规矩（㊀ 里「甲」那道一次性的闸不再需要）", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(["someone-else"]));
    serve([srv("first-1"), srv("first-2")]);

    await run();

    const db = getUserDB();
    expect(await db.novels.get("first-1")).toBeTruthy();
    expect(await db.chapters.where("novelId").equals("first-1").count()).toBe(1);
    expect(await db.novels.get("first-2")).toBeTruthy();
    expect(calls(/\/leave$/, "POST")).toHaveLength(0);
    expect(useNovelStore.getState().novels.map((n) => n.id)).toEqual(expect.arrayContaining(["first-1", "first-2"]));
  });

  it("同一个人第二趟起也照搬（卡＝并集：一台导入的书会出现在这个账号的所有设备＝固有代价）", async () => {
    localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify([USER]));
    await seedLocalOnShelf("mine-1");
    serve([srv("mine-1"), srv("other-9")]);

    await run();

    expect(calls(/\/api\/novels\/other-9\/leave$/, "POST")).toHaveLength(0);
    expect(await getUserDB().novels.get("other-9"), "第二格＝自动搬：这台没有它不代表这个账号不要它").toBeTruthy();
  });

  it("本地数据完整的那本一个字节都不许动（服务器 joined=false 也一样）——这条保命防线不撤", async () => {
    await seedLocalOnShelf("keep-1");
    serve([srv("keep-1", { joined: false })]);

    await run();

    const db = getUserDB();
    expect(await db.novels.get("keep-1"), "本地已有的书被 joined=false 抹掉过（历史教训，注释里写着）").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("keep-1").count()).toBe(2);
    expect(calls(/\/api\/novels\/keep-1\/leave$/, "POST"), "这本还在书架上，同步不许把它撤了").toHaveLength(0);
  });

  it("⚠ 唯一还能让同步发 `leave` 的入口＝**待办账**（那句话是删书那一刻攥下的，不是比对猜出来的）", async () => {
    const { enqueuePendingLeave, getPendingRetreats } = await import("@/sync/pending-leave");
    // 只欠后端那半句那一形＝云开关没开时 `BookSelect` 记账的形状（没授权就不记云上那一位）
    enqueuePendingLeave("spoken-but-not-delivered");
    // 两半都欠的那一形＝开着云删的那本：这一趟云的闸没开，那半句得留着下次再说
    enqueuePendingLeave("also-owes-cloud", "f".repeat(64));
    serve([srv("spoken-but-not-delivered"), srv("also-owes-cloud"), srv("never-touched-by-anyone")]);

    await run();

    expect(calls(/\/api\/novels\/spoken-but-not-delivered\/leave$/, "POST"),
      "待办里那句「还没说出口的退书」必须重说一遍——这是 ㊁ 第一格批的「攥」").toHaveLength(1);
    expect(calls(/\/api\/novels\/never-touched-by-anyone\/leave$/, "POST"),
      "同一趟里，账上没有的那本照样不许被划").toHaveLength(0);
    expect(calls(/\/api\/novels\/spoken-but-not-delivered\/chapters$/), "那句说完之后这一趟不许再把它搬回来").toHaveLength(0);
    expect(calls(/\/api\/novels\/never-touched-by-anyone\/chapters$/)).toHaveLength(1);
    expect(getPendingRetreats().map((r) => r.novelId),
      "后端那句说完了就消失；云上那句这一趟闸没开 ⇒ 只是此刻不能说，不许划账（`cloud-retreat.test.ts` R7C 是同一件事的另一头）").toEqual(["also-owes-cloud"]);
    expect(JSON.parse(localStorage.getItem(PENDING_LEAVE_KEY) || "[]"),
      "说完那一本必须从字节上消失，不是读的时候替我过滤掉（留着它就变成「我删过什么」的存档）").toEqual([
      { novelId: "also-owes-cloud", contentHash: "f".repeat(64), leaveSent: true, cloudSent: false },
    ]);
  });
});

/**
 * ㊁ 规则②的**挂点**：云上那半句由"下一次同步那一趟"补说（`useSyncOrchestration.ts` 里那两行）。
 *
 * 为什么这一族要单独摆（刀账 KA19／KA20 第一批把它叫出来的）：`cloud-retreat.test.ts` R7D 判的是
 * `replayRetreats` 这只手**自己**会不会补、会不会划账，那一档把 `replayRetreats` 直接调起来跑。
 * 把挂点那两行整个摘掉之后 R7D 照样全绿＝**这只手活着但没人 call 它**：待办账上"云上那半句"永远欠着，
 * 每趟同步白列五发都不去补，用户看到的是"下次同步这台会再说一遍"而那句永远说不出口（坑 93／175：
 * 界面到不了的那一只手，这一层就没牙）。⇒ 判据必须钉"这一趟真打了这一发、且只有账上欠着的那几本"。
 *
 * 这里把 `@/cloud/reconcile` 打成桩（只换那一发，不动别的腿）：闸在 `openCloudGate` 里读真 localStorage，
 * 真跑起来这一趟永远 `skipped:off`，那就只测得到闸、测不到挂点。两臂各判一个方向：
 * **报成功 ⇒ 账上消失**／**没报成功 ⇒ 账上一动不动**。
 */
describe("判据 T2｜云上那半句的补发挂点：同步这一趟真去说它，说完才划账", () => {
  it("账上欠着云上那半句 ⇒ 这一趟真打 `replayRetreats`，报成功的那些行从账上消失（两半句都说完了）", async () => {
    const { enqueuePendingLeave } = await import("@/sync/pending-leave");
    const H = "e".repeat(64);
    enqueuePendingLeave("owes-cloud-half", H);
    replayRetreats.mockResolvedValueOnce({ delivered: [{ novelId: "owes-cloud-half", contentHash: H }], held: [] });
    serve([]);

    await run();

    expect(replayRetreats, "挂点摘掉＝这只手永远没人 call（那句『下次同步再说』就成了假话）").toHaveBeenCalledTimes(1);
    expect(replayRetreats.mock.calls[0][1], "补发只许读账上欠着云上那半句的那几本，不是整本账、更不是书架").toEqual([
      // `leaveSent` 到这儿已经是 `true`：同一趟里后端那半句排在前面补完了（`flushPendingLeaves` 在那一发之前）
      // ⇒ 这一行递给云端那一只手的必须是**这一趟此刻的真实状态**，不是记账那一刻的形状。
      { novelId: "owes-cloud-half", contentHash: H, leaveSent: true, cloudSent: false },
    ]);
    expect(JSON.parse(localStorage.getItem(PENDING_LEAVE_KEY) || "[]"),
      "后端那半句（`leave`）与云上那半句都报了成功 ⇒ 整行从字节上消失").toEqual([]);
  });

  it("那一发没报成功（闸挡／云端红）⇒ 账上一行都不许划，下一趟还得再说一遍", async () => {
    const { enqueuePendingLeave, getPendingRetreats } = await import("@/sync/pending-leave");
    const H = "d".repeat(64);
    enqueuePendingLeave("cloud-half-still-owed", H);
    replayRetreats.mockResolvedValueOnce({ delivered: [], held: [{ novelId: "cloud-half-still-owed", contentHash: H }] });
    serve([]);

    await run();

    expect(replayRetreats).toHaveBeenCalledTimes(1);
    expect(getPendingRetreats().map((r) => r.novelId), "没送达就不许把这句话当成说完了").toEqual(["cloud-half-still-owed"]);
    expect(JSON.parse(localStorage.getItem(PENDING_LEAVE_KEY) || "[]"), "云上那一位必须还是 false（后端那半句送到了，那一位居然是 true＝只欠云端）").toEqual([
      { novelId: "cloud-half-still-owed", contentHash: H, leaveSent: true, cloudSent: false },
    ]);
  });

  it("账上没有欠云上那半句的书 ⇒ 这一趟对云端一个字都不发（不许每趟同步白列五发）", async () => {
    serve([srv("plain-1")]);

    await run();

    expect(replayRetreats, "空账上跑那一发＝每次同步都往云上列五趟（`asked=0` 那一句还白喊一声）").not.toHaveBeenCalled();
    expect(await getUserDB().novels.get("plain-1"), "顺带：这一趟照常按名单把这本搬下来").toBeTruthy();
  });
});

/**
 * 判据 T3｜#362 乙：**同一整趟里两圈重入**时，云上那半句只许说一遍。
 *
 * 为什么会有两圈（真云台架量出来的形状，不是构造出来的）：一次登录里 `syncJoinedNovels` 会被 call 两回
 * ——`useSyncOrchestration.ts:531-533`（`startSync` 的 `setTimeout`，带 `bootTrip`）与 `:373`
 * （服务器回包 `applySyncData` 那一圈）。账上那一行要等整趟网络往返回来才由 `markCloudDelivered` 划掉，
 * 而这一档把 `replayRetreats` 打成"过一会儿才回"，两圈就必然都读到同一枚非空账 ⇒ 各发一遍
 * （真云上数到的就是两发逐字相同的 `DELETE cloud_data`）。
 *
 * **两臂各钉一头，缺一条就退化成甲**：
 * - 重入那一形（同时在飞）不许说第二遍 ⇒ 这是 #362 的病；
 * - **先后两圈**（前一圈报了"没说完"）必须照说第二遍 ⇒ 这一条是甲（"每身份每页只补一次"）会红的那一头，
 *   留着它就是替"乙不是甲"这件事站岗。
 */
describe("判据 T3｜补发那半句不许在同一刻的两圈里说两遍（#362 乙），也不许因此不再说该说的第二遍", () => {
  /** 让云端那一发**过 15 毫秒才回**：两圈必须真重叠，否则读数会绿在微任务顺序上 */
  const slowReplay = (out: { delivered: Array<{ novelId: string; contentHash: string }>; held: Array<{ novelId: string; contentHash: string }> }) =>
    replayRetreats.mockImplementation(async () => {
      await new Promise((r) => { setTimeout(r, 15); });
      return out;
    });

  /** 同一刻起两圈（不 await 第一圈）＝真页面里 `startSync` 那一圈与服务器回包那一圈撞在一起 */
  async function runTwice() {
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    await act(async () => {
      await Promise.all([result.current.syncJoinedNovels(), result.current.syncJoinedNovels()]);
    });
  }

  it("同一刻两圈重入、账上欠一本 ⇒ 云端那只手只被 call 一遍（今天红：两圈各发一遍＝云上两发逐字相同的 DELETE）", async () => {
    const { enqueuePendingLeave } = await import("@/sync/pending-leave");
    const H = "a".repeat(64);
    enqueuePendingLeave("reentry-half", H);
    slowReplay({ delivered: [{ novelId: "reentry-half", contentHash: H }], held: [] });
    serve([]);

    await runTwice();

    expect(replayRetreats, "同一本在同一刻的两圈里各说一遍＝云上多一发逐字相同的 DELETE（#362 实测那一趟多 1 发）").toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(PENDING_LEAVE_KEY) || "[]"),
      "说完那一本必须从账上消失（去重不许靠「这一页不再补」来掩盖没划账）").toEqual([]);
  });

  it("先后两圈（同一页、同一个 hook）：前一圈报了「没说完」⇒ 后一圈必须照说第二遍（这条就是「乙不是甲」的那一头）", async () => {
    const { enqueuePendingLeave, getPendingRetreats } = await import("@/sync/pending-leave");
    const H = "b".repeat(64);
    enqueuePendingLeave("held-then-retried", H);
    serve([]);

    // 两圈必须共用**同一个 hook 实例**：真页面里 `startSync` 那一圈与服务器回包那一圈就在同一页的同一个
    // `useSyncOrchestration` 上。各自 `renderHook` 一次＝内存那格水位天生是新的，甲那种"说过就不再补"
    // 的记法照样绿（我这把刀第一版就是这么假绿的，坑 245）。
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));

    // 第一圈：云上红，报"没说通"，账上那行必须留着
    replayRetreats.mockResolvedValueOnce({ delivered: [], held: [{ novelId: "held-then-retried", contentHash: H }] });
    await act(async () => { await result.current.syncJoinedNovels(); });
    expect(replayRetreats).toHaveBeenCalledTimes(1);
    expect(getPendingRetreats().map((r) => r.novelId), "没说完就不许划账").toEqual(["held-then-retried"]);

    // 第二圈：账还在、同一页 ⇒ 这句话还得再说一遍（甲会把这一臂挡成"每页只补一次"而红在这里）
    replayRetreats.mockResolvedValueOnce({ delivered: [{ novelId: "held-then-retried", contentHash: H }], held: [] });
    await act(async () => { await result.current.syncJoinedNovels(); });
    expect(replayRetreats, "前一圈没说完 ⇒ 后一圈照补；这一臂挡掉就变成甲，不是乙").toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem(PENDING_LEAVE_KEY) || "[]"), "第二圈说完了，整行从字节上消失").toEqual([]);
  });
});

/**
 * 判据 T4｜#362b：**同一整趟里两圈重入**时，后端那半句 `leave` 也只许打一发。
 *
 * 与 T3 同一个病灶、同一处挂点（`syncJoinedNovels` 里补发腿那一段，`:98`），只是那一腿的账按
 * `novelId` 记、送达判据是 `ok||404`。实测形状：临时探针在 T3 那两臂里读过 `TMP_PROBE_LEAVE_COUNT=2`
 * （产品日志连喊两行 `[sync] 补发 leave 成功 1 本`），机制＝`clearPendingLeave` 排在每一本自己的往返回来之后。
 *
 * 两臂各钉一头（缺一条就退化成甲）：①重入那一形只打一发；②**先后两圈**里前一圈没送达 ⇒ 后一圈照打。
 * ⚠ 第二臂在**改动之前就是绿的**（那时两圈本来各打一发）——它不是立红，是替"乙不是甲"站岗的那一头，
 * 判别力由 K362b-2 那把刀给出（摘掉 `finally` 放回 ⇒ 它才红）。
 */
describe("判据 T4｜后端那半句的补发不许在同一刻的两圈里打两发（#362b 乙），也不许因此不再打该打的第二发", () => {
  /** 账上欠一本（`leave` 那一半还没送达） */
  const oweLeave = async (id: string) => {
    const { enqueuePendingLeave } = await import("@/sync/pending-leave");
    enqueuePendingLeave(id, ""); // 无指纹：云上那半句算"没得说"，只有后端这半句欠着
  };

  it("同一刻两圈重入、账上欠一本 ⇒ 后端那只手只打一发（今天红：两圈各打一发＝实测 TMP_PROBE_LEAVE_COUNT=2）", async () => {
    await oweLeave("leave-reentry");
    // 让那一发**过 15 毫秒才回**：两圈必须真重叠，否则读数会绿在微任务顺序上（同 T3）
    apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST" && /\/leave$/.test(url)) {
        await new Promise((r) => { setTimeout(r, 15); });
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    await act(async () => {
      await Promise.all([result.current.syncJoinedNovels(), result.current.syncJoinedNovels()]);
    });

    expect(calls(/\/leave$/, "POST"), "同一本在同一刻的两圈里各打一发＝公网多发一发（后端那半句的 #362b）").toHaveLength(1);
    const { getPendingLeaves } = await import("@/sync/pending-leave");
    expect(getPendingLeaves(), "打完那一发账上就该划掉（去重不许靠「这一页不再补」来掩盖没划账）").toEqual([]);
  });

  it("先后两圈（同一页、同一个 hook）：前一圈没送达 ⇒ 后一圈必须照打第二发（这条就是「乙不是甲」的那一头）", async () => {
    await oweLeave("leave-held-then-retried");
    let sends = 0;
    apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST" && /\/leave$/.test(url)) {
        sends += 1;
        // 第一圈服务器回 500（没送达）：账不许划，第二圈还得再说
        return sends === 1 ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    // 两圈共用**同一个 hook 实例**：真页面里那两圈跑在同一页的同一个 hook 上（否则内存水位天生是新的，甲照样绿＝坑 245）
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    const { getPendingLeaves } = await import("@/sync/pending-leave");

    await act(async () => { await result.current.syncJoinedNovels(); });
    expect(sends).toBe(1);
    expect(getPendingLeaves(), "没送达就不许划账").toEqual(["leave-held-then-retried"]);

    await act(async () => { await result.current.syncJoinedNovels(); });
    expect(sends, "前一圈没送达 ⇒ 后一圈照补；把这一臂挡掉就成了甲（每页只补一次），不是乙").toBe(2);
    expect(getPendingLeaves()).toEqual([]);
  });
});
