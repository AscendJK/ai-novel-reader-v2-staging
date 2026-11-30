// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

/**
 * `useSyncOrchestration` 的身份链（覆盖地板第 2 档：这只 656 行的 hook 之前一行
 * hook 层判据都没有，而里面躺着四条"注释记着丢过什么东西"的语义）。
 *
 * 为什么值得单独钉：这四条错的形状都不是"报错"，是**静默**——
 * - 踢下线多清一个键 → 重登变成新设备，服务器 knownDevices 留残留；
 * - 删除当前用户时"是否当前用户"在 logout 之后才判断 → 清理分支永久失活；
 * - 换用户不重读 API 配置 → 设置页显示"暂无配置"而数据其实还在库里；
 * - 服务器明确拒绝时不回滚身份 → 落进没有 novels 的幻影库（round 2 R-14）。
 *
 * 网络与 IndexedDB 全部桩掉（这里判的是"哪几个键、哪几个 store、什么顺序"，
 * 真库帮不上忙）；四个 zustand store 用真的——要判的就是它们的内容。
 */

const syncClient = vi.hoisted(() => ({
  user: "",
  login: vi.fn(),
  // 忠实桩：真 logout 会清掉 sync-username。不清的话"wasCurrentUser 要在 logout 之前
  // 拍快照"那一刀变异根本演不出来（handleDeleteUser 的判断依据就永远是对的）
  logout: vi.fn(() => { localStorage.removeItem("sync-username"); }),
  syncOnce: vi.fn(async (opts?: { force?: boolean }) => { void opts; return undefined; }),
  pushNow: vi.fn(async () => undefined),
  start: vi.fn(),
  // 忠实桩：真 `stop()` 只清两个 interval，不碰身份。删除失败那一格判的就是"只停钟、不拆会话"
  stop: vi.fn(),
  setTimerSyncGate: vi.fn(),
  checkUserOnline: vi.fn(async () => null),
  resetAutoOffline: vi.fn(),
  markServerUnreachable: vi.fn(),
  // 离线登录后让心跳跑起来（2026-11-30）：handleLogin 在这条路上会调它
  adoptIdentity: vi.fn(),
  setUsername: vi.fn(),
}));
vi.mock("@/sync/sync-client", () => ({ syncClient }));

const setCurrentUser = vi.hoisted(() => vi.fn());
const deleteUserDB = vi.hoisted(() => vi.fn(async () => undefined));
/**
 * `novels.count()` 恒为 0：避开"本地有数据，保留还是清除？"那次 confirm，让流程可预测。
 * 每张表都给出 `toArray`/`bulkPut`，并给一个立刻执行回调的 `transaction`——
 * 改名那条腿（`migrateUserData`）要把整本搬进新库，桩不给这些它压根走不到迁移那一步。
 * A5 之后多了一张 `chapterBodies`：漏搬它的后果与漏搬原文字节同一类（目录行搬走了、正文随旧库被物理删）。
 */
const dbStub = vi.hoisted(() => {
  /** 每本小说 count 的读数（登录冲突那一组要把它调成 >0，让「两边都有数据」的提示出现） */
  const state = { novelCount: 0 };
  /**
   * 迁移那条腿**碰过哪几张表**（R3-2 ＋ A5）：漏一枚的后果不是报错，是"账搬到了新名字下、原文却被
   * `deleteUserDB` 物理删掉"——待上传的原文字节住在按用户分的 `cloudPendingBlobs` 里，
   * 正文住在 `chapterBodies` 里，而这条 stub 原先只建模六张表，等于替产品掩饰了这个缺口。
   */
  const touched = { reads: [] as string[], writes: [] as string[] };
  const getUserDB = vi.fn(() => {
    const table = (name: string) => ({
      count: async () => state.novelCount,
      // 只有"待传原文"与"正文"这两张表摆一行真数据：写入侧是 `if (rows.length) bulkPut(...)`，
      // 空数组会让那一步被跳过，判据就成了"写没写"永远为假（第一版就是这么假绿的）。
      toArray: async () => {
        touched.reads.push(name);
        return (name === "cloudPendingBlobs"
          ? [{ hash: "h".repeat(64), novelId: "n-1", fileName: "f.txt", bytes: new ArrayBuffer(4), savedAt: 1 }]
          : name === "chapterBodies"
            ? [{ id: "n-1-ch0", novelId: "n-1", content: "旧正文" }]
            : []) as never[];
      },
      bulkPut: async () => { touched.writes.push(name); },
    });
    return {
      novels: table("novels"), chapters: table("chapters"),
      chapterBodies: table("chapterBodies"), summaries: table("summaries"),
      notes: table("notes"), maps: table("maps"), graphs: table("graphs"),
      cloudPendingBlobs: table("cloudPendingBlobs"),
      // 产品两形都在用：`transaction(mode, [表数组], fn)` 与 `transaction(mode, 表, 表, ..., fn)`。
      // 按位置绑第 3 个参数会在变长那一形上把回调绑成表对象（A5 之后"加入书架"那趟就是变长的）。
      transaction: async (...args: unknown[]) => {
        const fn = args[args.length - 1] as () => Promise<unknown>;
        return fn();
      },
    };
  });
  return { touched, getUserDB, state };
});
vi.mock("@/db/database", () => ({ getUserDB: dbStub.getUserDB, setCurrentUser, deleteUserDB }));

const apiFetch = vi.hoisted(() => vi.fn(async (url: string) => { void url; return { ok: false, status: 599, json: async () => [] }; }));
const getEffectiveServerUrl = vi.hoisted(() => vi.fn(() => ""));
vi.mock("@/lib/api-client", () => ({ apiFetch, getEffectiveServerUrl }));

const deleteUserData = vi.hoisted(() => vi.fn(async () => undefined));
const addLocalUser = vi.hoisted(() => vi.fn());
const removeLocalUser = vi.hoisted(() => vi.fn());
const getLocalUsers = vi.hoisted(() => vi.fn(() => [] as string[]));
vi.mock("@/db/repositories", () => ({
  loadAllNovels: vi.fn(async () => []),
  loadSummaries: vi.fn(async () => []),
  cleanupDeletedRecords: vi.fn(async () => undefined),
  loadNovel: vi.fn(async () => null),
  deleteUserData, addLocalUser, removeLocalUser, getLocalUsers,
  renameUserScopedSettings: vi.fn(async () => 0),
}));

const loadFromDB = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/stores/api-store", () => ({
  useAPIStore: Object.assign((s: (x: { loadFromDB: typeof loadFromDB }) => unknown) => s({ loadFromDB }), {
    getState: () => ({ loadFromDB }),
  }),
}));

const cancelAllAiTasks = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai-task-queue", () => ({ cancelAllAiTasks }));
vi.mock("@/lib/ai-state", () => ({ getAiRunning: () => false }));

const broadcastSend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/broadcast", () => ({ broadcast: { send: broadcastSend, on: vi.fn(), close: vi.fn() } }));

vi.mock("@/sync/sync-bridge", () => ({ gatherChanges: vi.fn(), applyServerData: vi.fn(async () => undefined) }));
vi.mock("@/sync/pending-leave", () => ({ flushPendingLeaves: vi.fn(async () => undefined), getPendingCloudHalves: vi.fn(() => []), markCloudDelivered: vi.fn() }));
vi.mock("@/sync/novel-reconciliation", () => ({
  shouldDownloadNovel: vi.fn(() => false),
  shouldDeleteLocalNovel: vi.fn(() => false),
  rekeyNovelOwnedRows: vi.fn(async () => undefined),
}));
vi.mock("@/rag/model-loader", () => ({ downloadModel: vi.fn(async () => undefined) }));
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));

import { useSyncOrchestration } from "@/hooks/useSyncOrchestration";
import { loadNovel } from "@/db/repositories";
import { useNovelStore } from "@/stores/novel-store";
import { useSummaryStore } from "@/stores/summary-store";
import { useUIStore } from "@/stores/ui-store";

const USER_OLD = "orch-old";
const USER_NEW = "orch-new";

/** 把"当前用户的内存态"弄脏：旧用户的书、正在读的书、进度、摘要 */
function dirtyWithOldUser() {
  useNovelStore.setState({
    novels: [{ id: "old-book", title: "旧用户的书" } as never],
    currentNovel: { id: "old-book", title: "旧用户的书" } as never,
    readingPositions: { "old-book": { chapterId: "c1", chapterIndex: 0, scrollTop: 10, updatedAt: 5 } },
  });
  useSummaryStore.getState().setSummaries([{ id: "s1", novelId: "old-book", content: "旧用户的总结" } as never]);
}

let alerts: string[];
let reloads: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  // 实现不随 clearAllMocks 复位：上一组用例的 apiFetch 会漏进下一组（表现为 list.map 不是函数）
  apiFetch.mockReset();
  apiFetch.mockImplementation(async () => ({ ok: false, status: 599, json: async () => [] }) as never);
  syncClient.login.mockReset();
  dbStub.state.novelCount = 0;
  syncClient.user = "";
  alerts = [];
  vi.stubGlobal("alert", (msg: unknown) => { alerts.push(String(msg)); });
  reloads = vi.fn();
  Object.defineProperty(window, "location", {
    value: { reload: reloads, href: "http://localhost/" }, writable: true, configurable: true,
  });
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
  useSummaryStore.getState().setSummaries([]);
  useUIStore.getState().setOfflineMode(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function hook() {
  const onSyncReady = vi.fn();
  const setLocalUsers = vi.fn();
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady, setLocalUsers }));
  return { result, onSyncReady, setLocalUsers };
}

describe("被踢下线", () => {
  it("清掉身份与水位，但设备标识 sync-clientId 必须留着（否则重登变成新设备）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem("sync-token", "tok");
    localStorage.setItem("sync-auto-offline", "1");
    localStorage.setItem(`novel-reader-last-sync-time:${USER_OLD}`, "123");
    localStorage.setItem("sync-clientId", "device-abc");
    // 别人的水位不许被这次踢下线带走
    localStorage.setItem(`novel-reader-last-sync-time:${USER_NEW}`, "999");

    const { result } = hook();
    await act(async () => { await result.current.handleKicked(USER_OLD); });

    expect(localStorage.getItem("sync-username")).toBeNull();
    expect(localStorage.getItem("sync-token")).toBeNull();
    expect(localStorage.getItem("sync-auto-offline")).toBeNull();
    expect(localStorage.getItem(`novel-reader-last-sync-time:${USER_OLD}`)).toBeNull();
    expect(localStorage.getItem("sync-clientId"), "清了 clientId 等于把这台机器变成一台新机器").toBe("device-abc");
    expect(localStorage.getItem(`novel-reader-last-sync-time:${USER_NEW}`)).toBe("999");
    expect(reloads).toHaveBeenCalledTimes(1);
  });

  it("同一轮里重复回调只处理一次（reload 不许叠加）", async () => {
    const { result } = hook();
    await act(async () => {
      await result.current.handleKicked(USER_OLD);
      await result.current.handleKicked(USER_OLD);
    });
    expect(reloads).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveLength(1);
  });
});

describe("删除本地用户", () => {
  it("删的是当前登录用户：设备标识与水位一并清掉（判断依据要在 logout 之前拍快照）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem("sync-clientId", "device-abc");
    localStorage.setItem(`novel-reader-last-sync-time:${USER_OLD}`, "123");
    localStorage.setItem("sync-auto-offline", "1");
    syncClient.user = USER_OLD;

    const { result } = hook();
    await act(async () => { await result.current.handleDeleteUser(USER_OLD); });

    expect(deleteUserData).toHaveBeenCalledWith(USER_OLD, expect.objectContaining({ onBlocked: expect.any(Function) }));
    expect(localStorage.getItem("sync-clientId")).toBeNull();
    expect(localStorage.getItem(`novel-reader-last-sync-time:${USER_OLD}`)).toBeNull();
    expect(localStorage.getItem("sync-auto-offline")).toBeNull();
  });

  it("删的是别人：当前用户的三个键一个都不许动", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem("sync-clientId", "device-abc");
    localStorage.setItem("sync-auto-offline", "1");
    syncClient.user = USER_OLD;

    const { result } = hook();
    await act(async () => { await result.current.handleDeleteUser(USER_NEW); });

    expect(deleteUserData).toHaveBeenCalledWith(USER_NEW, expect.objectContaining({ onBlocked: expect.any(Function) }));
    expect(localStorage.getItem("sync-clientId"), "删别人不该把这台机器的设备标识也带走").toBe("device-abc");
    expect(localStorage.getItem("sync-auto-offline")).toBe("1");
  });

  /**
   * 删库那一发 reject 以前会变成没人接的 Promise（登录页不 await，控制台一条 unhandled rejection），
   * 屏上一句话都没有；而且 `setLocalUsers` / 设备标识那几步都在抛点之后，全被跳过。
   * 现在这条腿把原因**交回调用方**，用户列表与设备标识都不动——用户还能再点一次。
   */
  it("删库失败：原因交回调用方（不抛），设备标识与用户列表一个都不许动", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem("sync-clientId", "device-abc");
    syncClient.user = USER_OLD;
    deleteUserData.mockRejectedValueOnce(new Error("UnknownError"));

    const { result, setLocalUsers } = hook();
    let outcome: { ok: true } | { ok: false; message: string } | undefined;
    await act(async () => { outcome = await result.current.handleDeleteUser(USER_OLD); });

    expect(outcome?.ok, "失败必须报到调用方，否则登录页只能装作删掉了").toBe(false);
    expect((outcome as { message: string }).message).toContain(`没删掉「${USER_OLD}」`);
    expect(localStorage.getItem("sync-clientId"), "没删掉就不该走「设备标识一并清除」那一步").toBe("device-abc");
    expect(setLocalUsers, "删失败时刷新用户列表没有意义（列表本来就没变）").not.toHaveBeenCalled();
  });

  /**
   * 旧形状在删除**之前**就 `logout()`：失败时屏上写着"本地数据还在，请再试一次"，
   * 可这一台已经被登出、别的标签页也被广播登出——一句话里两件事都对不上。
   * 现在只停定时器（心跳与同步的钟要停，不然空转报错），会话等真删掉了才收。
   */
  it("删库失败：只停定时器，不许先拆会话（logout 一次都不许发）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    syncClient.user = USER_OLD;
    deleteUserData.mockRejectedValueOnce(new Error("UnknownError"));

    const { result } = hook();
    await act(async () => { await result.current.handleDeleteUser(USER_OLD); });

    expect(syncClient.stop, "同步的钟要停下来，否则心跳对着一个正在被删的库空转").toHaveBeenCalled();
    expect(syncClient.logout, "没删成就不许登出——那句「数据还在，请再试一次」讲的是登录着的人").not.toHaveBeenCalled();
    expect(localStorage.getItem("sync-username"), "会话被拆了还叫人家「再试一次」＝假话").toBe(USER_OLD);
  });

  /** 对照臂：真删掉了才收会话（把这条挪到成功之后，不能顺手把登出也一起删掉） */
  it("删成功才登出：logout 发一次", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    syncClient.user = USER_OLD;

    const { result } = hook();
    await act(async () => { await result.current.handleDeleteUser(USER_OLD); });

    expect(syncClient.logout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("sync-username")).toBeNull();
  });

  /**
   * `blocked` 是"删除请求悬着"不是"删失败"：另一个标签页还开着这个库，dexie 会等它放手。
   * 这条腿判两件事：①blocked 刚响时不立刻上屏（正常跨标签页几百毫秒就放行了，弹一下会闪）；
   * ②1.5 秒还没删完就把"在等谁"摆上屏，删完自己收回。
   */
  it("被别的标签页挡着：等 1.5 秒还没删完才说「在等谁」，删完收回", async () => {
    let release!: () => void;
    deleteUserData.mockImplementationOnce((async (_u: string, h?: { onBlocked?: () => void }) => {
      h?.onBlocked?.();
      await new Promise<void>((resolve) => { release = resolve; });
    }) as never);

    const { result } = hook();
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.handleDeleteUser(USER_OLD); });

    expect(result.current.deleteBlocked, "blocked 一响就上屏会在正常释放的那几百毫秒里闪一下").toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });
    expect(result.current.deleteBlocked).toBe(USER_OLD);

    await act(async () => { release(); await pending; });
    expect(result.current.deleteBlocked, "删完还挂着「正在删除」＝骗用户").toBeNull();
  });
});

describe("登录换用户", () => {
  it("旧用户留在内存里的书/进度/摘要必须清空，且本标签页要重读 API 配置", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    dirtyWithOldUser();
    syncClient.login.mockResolvedValue({ success: true });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    const s = useNovelStore.getState();
    expect(s.novels).toEqual([]);
    expect(s.currentNovel).toBeNull();
    expect(s.readingPositions).toEqual({});
    expect(useSummaryStore.getState().summaries).toEqual([]);
    // 这条就是"退出→换名登录→再登回来，设置页显示暂无 API 配置"那处修法的落点
    expect(loadFromDB).toHaveBeenCalled();
    expect(broadcastSend).toHaveBeenCalledWith("user-switched", USER_NEW);
    expect(setCurrentUser).toHaveBeenCalledWith(USER_NEW);
  });

  it("在飞的 AI 任务要在换绑定之前作废（否则下一位用户看见不属于他的结果）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    syncClient.login.mockResolvedValue({ success: true });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(cancelAllAiTasks.mock.invocationCallOrder[0])
      .toBeLessThan(setCurrentUser.mock.invocationCallOrder[0]);
  });

  /**
   * 「真机自检」是熄屏取证的唯一入口，而它只在 `debugMode` 为真时才挂（`AppLayout.tsx`
   * 的 `{debugMode && <DebugPanel />}`）。09-28 复跑真后端那一档时 R-D4 当场红：
   * `localStorage` 里已经写了 `novel-reader-debug=true`，登录与同步一跑完就被收尾那行
   * `setDebugMode(false)` 抹掉——**面板在真后端上根本挂不住**，主套的假后端台架走不到那行所以从没发现。
   * 这条钉"用户自己开着的面板不许被同步流程关掉"；默认仍是关，那条在 AppLayout-shell 里判。
   * 刀账 Z13：那一行原样存在时这一条红 1（这个文件 13 条里只红这一条），删掉后 13 条全绿。
   */
  it("用户开着调试面板时，登录与同步跑完不许替它关掉（真机自检要在真后端上挂得住）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    useUIStore.getState().setDebugMode(true);
    syncClient.login.mockResolvedValue({ success: true });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(useUIStore.getState().debugMode, "同步收尾把面板关了，真机上再也攒不出时间线").toBe(true);
    expect(localStorage.getItem("novel-reader-debug"), "写回 false 之后连刷新都开不回来").toBe("true");
  });

  it("登录成功后要读回这个用户自己的阅读进度（离线重登不回第一章）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem(`novel-reader-positions:${USER_NEW}`, JSON.stringify({
      "new-book": { chapterId: "c7", chapterIndex: 6, scrollTop: 40, updatedAt: 9 },
    }));
    syncClient.login.mockResolvedValue({ success: true });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(useNovelStore.getState().readingPositions["new-book"]?.chapterId).toBe("c7");
  });
});

describe("登录冲突：服务器和本地都有数据", () => {
  const USER_NEW_LOCAL = "orch-renamed";

  function bothSidesHaveData(answers: string[]) {
    dbStub.state.novelCount = 2;
    vi.stubGlobal("confirm", () => true); // 旧用户那本地的「保留还是清掉」：保留
    let i = 0;
    vi.stubGlobal("prompt", () => answers[Math.min(i++, answers.length - 1)]);
    apiFetch.mockImplementation(async () => ({
      ok: true, status: 200,
      json: async () => [{
        id: "srv-1", title: "服务器那本", fileName: "s.txt", fileFormat: "txt",
        totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1, joined: true,
      }],
    }) as never);
    syncClient.login.mockResolvedValue({ success: true });
  }

  it("选「覆盖」⇒ 先清本地库再强同步；不许把本地那份和服务器合并", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    bothSidesHaveData(["2"]);

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(deleteUserData, "覆盖的第一步必须真清库").toHaveBeenCalledWith(USER_NEW);
    const forceSyncAt = syncClient.syncOnce.mock.calls.findIndex((c) => (c[0] as { force?: boolean } | undefined)?.force === true);
    expect(forceSyncAt, "覆盖之后必须用 force 全量同步").toBeGreaterThanOrEqual(0);
    expect(syncClient.login, "走的是覆盖，不许再改名").toHaveBeenCalledTimes(1);
    expect(syncClient.setTimerSyncGate.mock.calls.at(-1)?.[0]).toBe(false);
  });

  it("选「改名」⇒ 整库迁到新名字、用新名字注册并强同步；本机一个字都不许清", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    bothSidesHaveData(["3", USER_NEW_LOCAL]);

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(syncClient.setUsername).toHaveBeenCalledWith(USER_NEW_LOCAL);
    expect(setCurrentUser).toHaveBeenLastCalledWith(USER_NEW_LOCAL);
    expect(syncClient.login).toHaveBeenCalledWith(USER_NEW_LOCAL, "create", { deferApply: true });
    expect(deleteUserData, "改名是搬走，不是清掉").not.toHaveBeenCalled();
    expect(syncClient.syncOnce.mock.calls.some((c) => (c[0] as { force?: boolean } | undefined)?.force === true)).toBe(true);
  });

  // 第八轮 P2：登录冲突 ⇒ 登录那一发必须带 deferApply——决策之前不许把服务器
  // 数据落进本机（旧行「先落地」＝改名的新账号继承原账号数据）。
  it("登录冲突 ⇒ 登录带 deferApply，决策前不落地", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    bothSidesHaveData(["3", USER_NEW_LOCAL]);
    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });
    const first = syncClient.login.mock.calls[0];
    expect(first[2], "登录必须带 deferApply").toMatchObject({ deferApply: true });
  });

  it("R6A-7：改名撞上本机既有账号 ⇒ 拒绝迁移并提示，不许把整库并进那个人", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    // 本机已有 "taken" 这个账号——prompt 的第二个答案（冲突改名那一问）填它
    getLocalUsers.mockReturnValue(["taken"]);
    bothSidesHaveData(["3", "taken"]);
    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    // 并库的形状＝migrateUserData 把旧用户整库 bulkPut 进既有同名库、随后旧库被物理删。
    // 两个账号的数据静默合一份 ⇒ 这条路必须被入口拦下：被拒的名字不许真的换上去
    //（setUsername/setCurrentUser 是迁移成功后的动作，也是这里唯一可观察的面）。
    expect(syncClient.setUsername, "撞既有账号还把名字换上去＝并库已经发生").not.toHaveBeenCalledWith("taken");
    expect(setCurrentUser, "身份不许落到既有账号上").not.toHaveBeenCalledWith("taken");
    getLocalUsers.mockReturnValue([]);
  });

  it("直接回车（空答案）⇒ 按合并走：不清库、不改名、照常强同步", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    bothSidesHaveData([""]);

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(deleteUserData, "空答案不是'覆盖'，清库就是替用户做了没点过的决定").not.toHaveBeenCalled();
    expect(syncClient.setUsername).not.toHaveBeenCalled();
    expect(syncClient.syncOnce.mock.calls.some((c) => (c[0] as { force?: boolean } | undefined)?.force === true)).toBe(true);
  });
});

describe("登录失败的两种待遇", () => {
  it("服务器明确拒绝（404/409）且之前有身份：整体回滚到旧名字，并把原因说给用户听", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    dirtyWithOldUser();
    syncClient.login.mockResolvedValue({ success: false, error: "用户不存在" });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(localStorage.getItem("sync-username"), "停在被拒的名字上=落进幻影库").toBe(USER_OLD);
    expect(setCurrentUser).toHaveBeenLastCalledWith(USER_OLD);
    expect(broadcastSend).toHaveBeenLastCalledWith("user-switched", USER_OLD);
    expect(alerts.some((a) => a.includes("用户不存在"))).toBe(true);
    expect(result.current.loginError, "这条路径上登录界面已经撤了（下面立刻 onSyncReady），"
      + "红字递不到用户眼前，所以这一格仍走弹窗——把它改成红字＝用户什么都不知道").toBeNull();
    expect(useNovelStore.getState().novels).toEqual([]);
  });

  it("之前没有登录身份：人被留在登录界面，原因要交给界面那根红字，不再弹窗", async () => {
    // 真后端实测过的形状：租户名 43 字符 → 服务端只收 2-30 → 400 {error:"用户名需 2-30 个字符"}。
    // 旧写法这里只有 window.alert，而 AppLayout.tsx:42 那句现成的红字永远渲染不出来。
    syncClient.login.mockResolvedValue({ success: false, error: "用户名需 2-30 个字符" });

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(localStorage.getItem("sync-username"), "回到未登录态，人还在登录界面").toBeNull();
    expect(result.current.loginError, "界面上那句红字读的就是这个值").toBe("用户名需 2-30 个字符");
    expect(alerts, "人就在现场，弹窗只会挡住输入框与提交按钮").toHaveLength(0);
  });

  it("重试成功之后要把上一次的原因收回去（挂着旧话＝告诉用户还在失败）", async () => {
    // join 失败后 handleLogin 还会再试一次 create；两次都要有明确的失败答案，
    // 不能只给 Once（第二发拿到 undefined 会在 loginResult.success 处炸）
    syncClient.login.mockResolvedValue({ success: false, error: "用户名需 2-30 个字符" });
    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });
    expect(result.current.loginError).toBe("用户名需 2-30 个字符");

    syncClient.login.mockResolvedValue({ success: true });
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(result.current.loginError, "这一发已经登进去了，红字不许还留着上一次的原因").toBeNull();
    expect(alerts).toHaveLength(0);
  });

  it("网络错误（没有 error）：保留名字按离线登录，不许当成被拒回滚", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    syncClient.login.mockRejectedValue(new Error("fetch failed"));

    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    expect(localStorage.getItem("sync-username"), "外网抖一下就把用户踢回旧名字，是拿错当失败").toBe(USER_NEW);
    expect(setCurrentUser).toHaveBeenLastCalledWith(USER_NEW);
    expect(alerts).toHaveLength(0);
    expect(result.current.loginError, "离线登录按设计是成功的，红字写出来就是假失败").toBeNull();
    // 2026-11-30：离线登录后必须把身份交给 syncClient，否则心跳第一行就早退，
    // 后端恢复后永远不自愈（staging 真浏览器实测：恢复 150s 零心跳请求）
    expect(syncClient.adoptIdentity, "离线登录要让心跳拿到身份").toHaveBeenCalledWith(USER_NEW);
  });

  it("不管走哪条退出路径，登录门控都要解除（残留=定时器永久停摆）", async () => {
    syncClient.login.mockResolvedValue({ success: false, error: "用户不存在" });
    const { result } = hook();
    await act(async () => { await result.current.handleLogin(USER_NEW); });

    const calls = syncClient.setTimerSyncGate.mock.calls.map((c) => c[0]);
    expect(calls[0], "prepareSync 先关闸").toBe(true);
    expect(calls[calls.length - 1], "最后一步必须是放开").toBe(false);
  });
});

/**
 * 孤儿补传那一发也得带字节指纹（文档 §55.7，2026-10-10 真后端台架抓出来的）。
 *
 * 为什么单独钉：POST `/api/novels` 在产品里有**三条**腿（导入 `useFileParser`、同步自愈
 * `syncJoinedNovels`、这里的孤儿补传），后端写入侧是 fill-once（先到那发定身份），
 * 所以**少一条腿就少一本有身份的书**——上一批只给了自愈那条，真后端那一跑量回来是
 * 12 行新记录 `content_hash` 全 NULL。这一形假绿层看不出来：三条腿各在各自的调用点。
 */
describe("孤儿数据补传那一发", () => {
  const HASH = "f".repeat(64);

  it("补传要把指纹一起送上去（这一发常常是后端那行的第一次出现）", async () => {
    localStorage.setItem("sync-username", USER_OLD);
    vi.mocked(loadNovel).mockResolvedValue({
      id: "np-1", title: "孤儿那本", author: "作者", fileName: "n.txt", fileFormat: "txt",
      totalChars: 100, chapterCount: 1, contentHash: HASH, createdAt: 5,
      chapters: [{ id: "np-1-ch0", novelId: "np-1", index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
    } as never);
    apiFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ novelId: "np-1" } as never) }));

    const { result } = hook();
    await act(async () => { result.current.startSync(); });
    const cfg = syncClient.start.mock.calls[0]?.[0] as { onOrphaned?: (ids: string[]) => Promise<void> };
    expect(cfg?.onOrphaned, "syncClient.start 没挂上 onOrphaned ⇒ 这一判据量的不是补传那条腿").toBeTruthy();
    await act(async () => { await cfg.onOrphaned!(["np-1"]); });

    // 这只 apiFetch 的签名不带参数 ⇒ mock.calls 的元素是空元组，直接转会被 tsc 拦（要经 unknown）
    const upload = (apiFetch.mock.calls as unknown as Array<[string, { method?: string; body?: string } | undefined]>)
      .find(([u, init]) => u === "/api/novels" && init?.method === "POST");
    expect(upload, "补传这一趟压根没发 /api/novels").toBeTruthy();
    const body = JSON.parse(upload![1]!.body!) as { novel: { id?: string; contentHash?: string } };
    expect(body.novel.id).toBe("np-1");
    expect(body.novel.contentHash, "不送指纹 ⇒ 后端那一副本永远空着那一格，自愈那条腿也补不回来").toBe(HASH);
    expect(syncClient.pushNow, "补传成功要立刻重推那批被跳过的孤儿数据").toHaveBeenCalledTimes(1);
  });
});

/**
 * 改名那趟要把「口味」这一族按用户键一起搬走。
 *
 * 制作人 2026-10-11 中午「按照你的建议进行」批的就是这一条，而这条**不是修缺陷**：
 * `renameUserScopedKeys` 走的是 `:<旧用户名>` 后缀扫描，新增的用户态键天然被搬，今天没病。
 * 该钉的是"这条防线全靠后缀扫描、一处判据都没有"——上一批只有共享库那五枚有判据
 * （`rename-user-scoped-settings.test.ts`），而它用的正是**白名单**（漏一枚就真的丢）。
 * 按坑 175：这种靠机制绿着的防线要有一把"打通它"的刀（M1＝把后缀扫描换成漏掉这几枚的白名单）。
 *
 * 2026-10-15 口味不上云 ⇒ 这一族从"十二枚键＋时刻＋留手＋并发那两枚"缩成**十二枚键**
 * （那两枚云上专用的锚与存根连同 `cloud/prefs.ts` 一起撤了，所以下面不再种它们）。
 */
describe("改名那趟要把口味这一族搬到新名字下", () => {
  const USER_OTHER = "orch-bystander";
  const FONT = "novel-reader-font-size";
  const TTS = "novel-reader-tts-settings";

  /** 旧用户名下摆一整套口味；再摆别人与设备那两格当对照 */
  function seedUnderOldUser() {
    localStorage.setItem("sync-username", USER_OLD);
    localStorage.setItem(`${FONT}:${USER_OLD}`, "26");
    localStorage.setItem(`${TTS}:${USER_OLD}`, JSON.stringify({ engine: "zipvoice" }));
    // 两格对照臂：别人那一套、设备那把不带后缀的键——改名不许碰它们
    localStorage.setItem(`${FONT}:${USER_OTHER}`, "13");
    localStorage.setItem(`${TTS}:${USER_OTHER}`, "别人的朗读包不许动");
    localStorage.setItem(FONT, "19");
  }

  /**
   * 走产品自己的那条路。第七轮 P3：push-409 冲突决策是死支已删（服务端 push 不回 409），
   * 改名腿的现行入口是登录冲突那一层（handleLogin 的 R6A-7 分支）——这里直接走
   * migrateUserData（改名的本体操作，登录冲突那层也是调它），判据量的仍是同一条腿的效果。
   */
  async function renameViaConflict() {
    const { result } = hook();
    await act(async () => { result.current.startSync(); });
    vi.stubGlobal("confirm", () => false);
    vi.stubGlobal("prompt", () => USER_NEW);
    await act(async () => { await result.current.renameUserData?.(USER_OLD, USER_NEW); });
  }

  it("口味这一族搬到新用户名下、字节原样，旧键一个都不留", async () => {
    seedUnderOldUser();
    const before = [FONT, TTS].map((base) => localStorage.getItem(`${base}:${USER_OLD}`));
    expect(before.every((v) => v !== null), "桩没种上：两枚里有一枚压根没写进去").toBe(true);

    await renameViaConflict();

    for (let i = 0; i < 2; i += 1) {
      const base = [FONT, TTS][i];
      expect(localStorage.getItem(`${base}:${USER_NEW}`), `${base} 没搬进新用户名下`).toBe(before[i]);
      expect(localStorage.getItem(`${base}:${USER_OLD}`), `${base} 旧键还在＝两头都有一份，旧名登回来会复活`).toBeNull();
    }
    expect(localStorage.getItem(FONT), "设备那把不带后缀的键是这台自己的，改名不该动它").toBe("19");
  });

  it("别人那一套口味与设备那一把都不许被搬走", async () => {
    seedUnderOldUser();

    await renameViaConflict();

    expect(localStorage.getItem(`${FONT}:${USER_OTHER}`)).toBe("13");
    expect(localStorage.getItem(`${TTS}:${USER_OTHER}`), "别人那套朗读参数不许动").toBe("别人的朗读包不许动");
    expect(localStorage.getItem(`${FONT}:${USER_NEW}`)).toBe("26");
  });

  /**
   * R3-2（第三轮对抗式复审，P1）：改名的迁移清单里**漏了 `cloudPendingBlobs`**，
   * 而 `renameUserScopedSettings` 的前缀表里**有 `cloud-pending:`** —— 于是账（"N 本还没上云"）
   * 搬到了新名字下，原文字节却被紧接着的 `deleteUserDB(旧名)` 物理删掉：点「补发」永远回
   * "原文不在这台机器上了"，两边都不报错。
   *
   * A5 之后同一个缺口长在新表上：`chapterBodies` 若不在清单里，改名会把目录行搬走、正文随旧库被删，
   * 用户看到的形式是"书还在、每一章点开是空的"。
   *
   * 判据钉的是**表清单**（与这个文件其它条同一口径：判"哪几个键、哪几个 store、什么顺序"）——
   * 老表当对照臂，证明这把尺子读得到东西。
   */
  it("待上传的原文字节（cloudPendingBlobs）要跟着一起搬——漏了它，账还在而原文已被删（R3-2）", async () => {
    seedUnderOldUser();
    dbStub.touched.reads.length = 0;
    dbStub.touched.writes.length = 0;

    await renameViaConflict();

    expect(dbStub.touched.reads, "对照臂：老表得先被读到，否则这把尺子本来就是瞎的").toContain("novels");
    expect(dbStub.touched.reads, "迁移清单里没有 cloudPendingBlobs：原文没被读出来").toContain("cloudPendingBlobs");
    expect(dbStub.touched.writes, "cloudPendingBlobs 没写进新库：原文随旧库被物理删，补发永久失败").toContain("cloudPendingBlobs");
    expect(dbStub.touched.reads, "迁移清单里没有 chapterBodies：A5 之后正文会随旧库被物理删").toContain("chapterBodies");
    expect(dbStub.touched.writes, "chapterBodies 没写进新库：目录搬走了、每一章点开是空的").toContain("chapterBodies");
  });
});

/**
 * 变异台账：登录失败的原因搬到界面上（2026-09-27 深夜，六刀逐条实跑）
 *
 * 判据先立红的读数：三处新增/加强之前是 6 红 23 绿（`useSyncOrchestration-identity` 4 红、
 * `AppLayout-shell` 2 红）。新增的 `UsernameLogin-error.test.tsx` 两条一上来就是绿的——
 * 那行红字本来就在产品里，死的是上游，上游已经用 L1~L5 立过红了，这里不假称"立红"。
 *
 * 三份基线快照都在台架目录（还原一律 `cp` 快照，不许 `git restore`——同一批文件里带着未提交的
 * 改动）：`useSyncOrchestration.ts` sha `7f16fd2c`、`AppLayout.tsx` sha `c5f175a9`、
 * `UsernameLogin.tsx` sha `cc62e069`。每刀跑完都是 markers=0、sha 回到上面那个值。
 *
 * - L1 摘掉 `handleLogin` 入口的 `setLoginError(null)` → 红 1：重试收回那条。
 * - L2 被拒分支回到旧写法（只 `window.alert`，不递红字）→ 红 2：无身份那条 + 重试收回那条。
 * - L3 回滚分支也写红字（＝两条退出路径都当红字能用）→ 红 1：只有"之前有身份"那条，
 *   它判的是 `loginError` 必须为 null——登录界面下一行就被 `onSyncReady()` 撤了，递过去没人看见。
 * - L4 外壳写死 `error={null}`（回到那次死通道）→ 红 2：`AppLayout-shell` 的"收到同一句"+"收回去"。
 * - L5 外壳自己造句 `error={loginError ?? "登录失败"}` → 红 2："收回去" + "不许凭空递一句话"；
 *   "收到同一句"照样绿，因为原因非空时 `??` 不生效——这一刀证明第三条判据盯的是那句空话。
 * - L6 `UsernameLogin.tsx` 那行 `{error && …}` 摘掉渲染 → 红 1：`UsernameLogin-error` 第一条。
 *
 * 没有一刀 0 红。三段链路（hook 报原因 / 外壳递 prop / 组件画出来）各有自己的哨兵。
 */
