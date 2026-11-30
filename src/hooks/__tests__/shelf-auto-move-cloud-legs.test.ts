// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

/**
 * 口径 ㊁ 批次 10｜**先搬正文、再拉那五格**（制作人 2026-10-12 午「第二格新设备自动搬」）。
 *
 * 为什么这一发必须挂在同步那一趟里：三条下云腿全都拿"本机书架上有没有这本"起手
 * （`cell.ts:320`／`stack.ts:224`／`progress.ts:219` 都先按 `db.novels` 建"指纹→本机 id"表），
 * 本机还没这本时它们只数一枚 `orphan`、一个字不写 ⇒ 批次 9 之后"照账号名单自动搬书"是通了，
 * 但搬回来的是一本**空书**：正文在、进度／笔记／摘要／地图／图谱全空，那五样要读者再点一次
 * 『读取云端书库』才落进来。"自动搬整架"说的不是这个。
 *
 * 顺带钉住那条固有代价（他 10-12 午认过的第②条）：**一台导入／取回的书，会自动出现在这个账号
 * 的所有设备上**，连带那一本名下的五格也搬到这台。这是并集＋自动搬的直接后果，不是这一改的副作用。
 *
 * IndexedDB 用真的（要判"正文落库在前、拉格在后"这个顺序），云那一侧全是桩。
 * ⚠ 这一档的条都是**新行为锁**（今天那五发压根不在同步那一趟里，起跑就红），不是立过的旧判据。
 */

type FakeResp = { ok: boolean; status: number; json: () => Promise<unknown> };
const apiFetch = vi.hoisted(() => vi.fn<(url: string, init?: { method?: string }) => Promise<FakeResp>>()
  .mockImplementation(async () => ({ ok: true, status: 200, json: async () => [] })));
vi.mock("@/lib/api-client", () => ({ apiFetch, getEffectiveServerUrl: () => "" }));
vi.mock("@/sync/pending-leave", () => ({
  flushPendingLeaves: vi.fn(async () => [] as string[]),
  getPendingCloudHalves: vi.fn(() => []),
  markCloudDelivered: vi.fn(),
}));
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

/** 云那一侧：闸门＋五只取回手全是桩（真腿的规矩在 `cloud-retreat`／二期三期那一档各自钉着） */
const cloudStub = vi.hoisted(() => ({ cfg: { enabled: false } as Record<string, unknown>, sessionOk: true }));
vi.mock("@/cloud/auth", () => ({
  loadCloudConfig: async () => ({ ...cloudStub.cfg }),
  getLiveSession: async () => (cloudStub.sessionOk ? { ok: true, session: { accessToken: "t", userSub: "u" } } : { ok: false, kind: "not_signed_in" }),
}));
/** 五格的回执形状只取这一档要数的那几枚字段（真类型在 `src/cloud/{progress,cell,stack}.ts`） */
type PullOut = { status: string; applied: number; added: number; updated: number; deleted: number; kept: number; absurd: number; replaced: number; unreachable: number };
const out = (over: Partial<PullOut> = {}): PullOut => ({ status: "done", applied: 0, added: 0, updated: 0, deleted: 0, kept: 0, absurd: 0, replaced: 0, unreachable: 0, ...over });
const PROGRESS = vi.hoisted(() => vi.fn<(deps?: unknown, creds?: unknown) => Promise<PullOut>>());
const CELLS = vi.hoisted(() => vi.fn<(kind: string, deps?: unknown, creds?: unknown) => Promise<PullOut>>());
const STACKS = vi.hoisted(() => vi.fn<(kind: string, deps?: unknown, creds?: unknown) => Promise<PullOut>>());
const REPLAY = vi.hoisted(() => vi.fn<(deps: unknown, pending: unknown) => Promise<{ delivered: Array<{ novelId: string }>; held: never[] }>>());
vi.mock("@/cloud/progress", () => ({ pullCloudProgress: PROGRESS }));
vi.mock("@/cloud/cell", () => ({ pullCloudCells: CELLS }));
vi.mock("@/cloud/stack", () => ({ pullCloudStacks: STACKS }));
vi.mock("@/cloud/reconcile", () => ({ replayRetreats: REPLAY }));
/**
 * E4：那五格推失败挂的那张账，只在**开机／登录那一趟**与**手动「补发」**上补——
 * 不许挂在定时器那一趟（每 30 秒 5 发公网，会把那朵免费云的退避刷成一串没用的红）。
 */
const FLUSH_UNSENT = vi.hoisted(() => vi.fn<() => Promise<{ pushed: number; still: number }>>());
vi.mock("@/cloud/unsent", () => ({ flushUnsent: FLUSH_UNSENT }));

import { useSyncOrchestration } from "@/hooks/useSyncOrchestration";
import { getUserDB } from "@/db/database";
import { useNovelStore } from "@/stores/novel-store";

const USER = "auto-move-user";
const srv = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `服务器上的《${id}》`, fileName: `${id}.txt`, fileFormat: "txt",
  totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, ...over,
});
const chapter = (novelId: string) => ({
  id: `${novelId}-ch0`, novelId, index: 0, title: "第一章", content: "正文。".repeat(20), startOffset: 0, endOffset: 40,
});

/** 按剧本回话：列书单＋每本一章 */
function serve(novels: Array<Record<string, unknown>>) {
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.startsWith("/api/novels?")) return { ok: true, status: 200, json: async () => novels };
    if (method === "GET" && /\/api\/novels\/[^/]+\/chapters$/.test(url)) {
      const id = url.split("/")[3];
      return { ok: true, status: 200, json: async () => [chapter(id)] };
    }
    return { ok: true, status: 200, json: async () => ({ novelId: url.split("/")[3] }) };
  });
}

async function run(bootTrip?: boolean) {
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
  await act(async () => { await result.current.syncJoinedNovels(bootTrip ? { bootTrip: true } : undefined); });
}

/** 同一个 hook 实例里连打两趟（甲那一格的预算要按"这一页这一个身份"数，跨调用才看得出来） */
async function runTwo(第一趟: { boot?: boolean; novels: Array<Record<string, unknown>> }, 第二趟: { boot?: boolean; novels: Array<Record<string, unknown>> }) {
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
  serve(第一趟.novels);
  await act(async () => { await result.current.syncJoinedNovels(第一趟.boot ? { bootTrip: true } : undefined); });
  const 第一趟腿数 = legCalls();
  serve(第二趟.novels);
  await act(async () => { await result.current.syncJoinedNovels(第二趟.boot ? { bootTrip: true } : undefined); });
  return { 第一趟腿数, 总腿数: legCalls() };
}

/** 本机书架上有这本（书名行＋一章） */
async function seedLocalOnShelf(id: string) {
  const db = getUserDB();
  await db.novels.put({ id, title: `这台上的《${id}》`, fileName: `${id}.txt`, fileFormat: "txt", totalChars: 60, createdAt: 1, updatedAt: 1 } as never);
  await db.chapters.put(chapter(id) as never);
}

const legCalls = () => PROGRESS.mock.calls.length + CELLS.mock.calls.length + STACKS.mock.calls.length;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  cloudStub.cfg = { enabled: true, baseUrl: "https://cloud.invalid", anonKey: "k" };
  cloudStub.sessionOk = true;
  vi.clearAllMocks();
  // 默认回执（`vi.fn<T>()` 不带实现时返回 `undefined`，日志那一行会数到 undefined 上）
  PROGRESS.mockResolvedValue(out());
  CELLS.mockResolvedValue(out());
  STACKS.mockResolvedValue(out());
  REPLAY.mockResolvedValue({ delivered: [], held: [] });
  FLUSH_UNSENT.mockResolvedValue({ pushed: 0, still: 0 });
  serve([]);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.summaries, db.notes, db.maps, db.graphs].map((t) => t.clear()));
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
});

describe("R6A-6：认亲/补传圈中途换身份 ⇒ 剩余的本地书这一趟不再处理", () => {
  it("两本都要补传，第一本上传途中换身份 ⇒ 第二本不再上传（旧 udb 不许替新用户干活）", async () => {
    await seedLocalOnShelf("b1");
    await seedLocalOnShelf("b2");
    // 两本都"见过但名单里没有" ⇒ 进 knownMissing；确认框点确定 ⇒ 逐本补传
    localStorage.setItem(`novel-reader-seen-on-server:${USER}`, JSON.stringify(["b1", "b2"]));
    vi.stubGlobal("confirm", () => true);
    let uploads = 0;
    apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.startsWith("/api/novels?")) return { ok: true, status: 200, json: async () => [] };
      if (method === "POST" && /\/api\/novels$/.test(url)) {
        uploads++;
        // 第一本传完之后别的标签页换了人
        if (uploads === 1) localStorage.setItem("sync-username", "someone-else");
        return { ok: true, status: 200, json: async () => ({ novelId: `srv-${uploads}` }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    await run();
    expect(uploads, "换身份之后剩余的书不许再上传").toBe(1);
    localStorage.setItem("sync-username", USER);
    vi.unstubAllGlobals();
  });
});

describe("判据 T3｜自动搬完正文 ⇒ 紧跟着把那五格拉下来（顺序反过来＝搬回来一本空书）", () => {
  it("新设备那一趟：卡上两本都不在架 ⇒ 两本正文落库＋那五格各拉一次", async () => {
    serve([srv("mv-1"), srv("mv-2")]);

    await run();

    const db = getUserDB();
    expect(await db.novels.get("mv-1")).toBeTruthy();
    expect(await db.novels.get("mv-2")).toBeTruthy();
    expect(PROGRESS, "进度那一格要跟着拉").toHaveBeenCalledTimes(1);
    expect(CELLS.mock.calls.map((c) => c[0]), "笔记／摘要两类各一发").toEqual(["notes", "summaries"]);
    expect(STACKS.mock.calls.map((c) => c[0]), "地图／图谱两类各一发").toEqual(["maps", "graphs"]);
  });

  it("顺序是硬的：拉格那一刻正文**已经在库里**（先拉格＝五腿各自数 `orphan`，白跑一趟）", async () => {
    serve([srv("mv-order")]);
    const db = getUserDB();
    const seen: Array<{ 腿: string; 正文在库里: boolean }> = [];
    PROGRESS.mockImplementation(async () => { seen.push({ 腿: "progress", 正文在库里: !!(await db.novels.get("mv-order")) }); return out(); });
    CELLS.mockImplementation(async (kind: string) => { seen.push({ 腿: kind, 正文在库里: !!(await db.novels.get("mv-order")) }); return out(); });
    STACKS.mockImplementation(async (kind: string) => { seen.push({ 腿: kind, 正文在库里: !!(await db.novels.get("mv-order")) }); return out(); });

    await run();

    expect(seen.map((s) => s.腿)).toEqual(["progress", "notes", "summaries", "maps", "graphs"]);
    for (const s of seen) expect(s.正文在库里, `${s.腿} 那一发跑在正文落库**之前** ⇒ 本机还没这本，那一发只会数 orphan`).toBe(true);
  });

  it("不带开机标记的那一趟（定时器／服务器推送）＋架上全有一本没搬 ⇒ 那五格一发都不拉", async () => {
    await seedLocalOnShelf("have-1");
    serve([srv("have-1")]);

    await run();

    expect(legCalls(), "甲批的是**每趟开机**五发，不是每趟同步五发：推送那一趟没有新正文落库就不许白打公网").toBe(0);
  });

  it("章节完整、只是自愈重下的那一本也算搬 ⇒ 照样拉一次", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "heal-1", title: "要自愈的那本", fileName: "h.txt", fileFormat: "txt", totalChars: 60, createdAt: 1, updatedAt: 1 } as never);
    serve([srv("heal-1")]);

    await run();

    expect(await db.chapters.where("novelId").equals("heal-1").count(), "章节缺了要真补回来").toBe(1);
    expect(PROGRESS, "自愈也算搬：正文刚从服务器落进本机，那五格同一趟就该并进来").toHaveBeenCalledTimes(1);
  });
});

describe("判据 T3B｜这一发不许打断后端那一整条同步，也不许绕过云开关", () => {
  it("云总开关关着 ⇒ 五腿一发都不出去（后端那一圈照搬）", async () => {
    cloudStub.cfg = { ...cloudStub.cfg, enabled: false };
    serve([srv("off-1")]);

    await run();

    expect(legCalls()).toBe(0);
    expect(await getUserDB().novels.get("off-1"), "开关关着只关云端那五格，后端搬书不受影响").toBeTruthy();
  });

  it("开着云但本机没有活会话 ⇒ 一发都不出去", async () => {
    cloudStub.sessionOk = false;
    serve([srv("signed-out-1")]);

    await run();

    expect(legCalls()).toBe(0);
    expect(await getUserDB().novels.get("signed-out-1")).toBeTruthy();
  });

  it("拉格那一发红 ⇒ 只记日志：正文与上屏都不许被它带走", async () => {
    serve([srv("boom-1")]);
    PROGRESS.mockRejectedValue(new Error("云端没连上"));

    await run();

    const db = getUserDB();
    expect(await db.novels.get("boom-1"), "云上那一发红不许撤销本机这一趟的搬书").toBeTruthy();
    expect(useNovelStore.getState().novels.map((n) => n.id)).toContain("boom-1");
    expect(STACKS, "第一腿炸了也不该把后面几条腿一起带走（五格各走各的）").toHaveBeenCalledTimes(2);
  });

  it("后端那一圈压根没连上（列书单 500）⇒ 提前收工，五腿一发都不拉", async () => {
    apiFetch.mockImplementation(async () => ({ ok: false, status: 500, json: async () => [] }));

    await run();

    expect(legCalls(), "本机一本都没搬 ⇒ 拿'云上可能有我的格'当理由去列五趟是白打公网").toBe(0);
  });
});

/**
 * 判据 T3C｜**甲**（制作人 2026-10-12「选方案甲自动同步」）：开机／登录那一趟**只要云端登录着就拉一次**，
 * 不再要求"这一趟真搬下来过正文"。补的是那一条形：登录门是 `fixed inset-0`，云端设置在后端登录之前点不到
 * ⇒ "先登录后端、之后才配云端"的那台新设备，架上那本永远不会自己补齐那五格（旧口径下要读者自己点一次『读取云端书库』）。
 * 他认下的固有代价＝每趟开机多五发公网 GET（全读零写）＋**云上较新那份会悄悄换掉这台没点过的东西**（地图／图谱整叠换）。
 * 预算因此钉死＝**每个身份每一页一次**（两趟开机＝十发不是甲批的量），而"真搬下过正文"那一趟永远要拉（顺序判据在上面）。
 */
describe("判据 T3C｜甲：开机那一趟只要云端登录着就拉一次（预算＝每个身份每一页一发）", () => {
  it("开机那一趟＋架上全有一本没搬 ⇒ 那五格照样各拉一次（旧口径在这一形里是哑的）", async () => {
    await seedLocalOnShelf("have-1");

    await run(true);

    expect(PROGRESS).toHaveBeenCalledTimes(1);
    expect(CELLS.mock.calls.map((c) => c[0])).toEqual(["notes", "summaries"]);
    expect(STACKS.mock.calls.map((c) => c[0])).toEqual(["maps", "graphs"]);
  });

  it("同一个身份连打两趟开机 ⇒ 只拉五发，不拉十发", async () => {
    const r = await runTwo({ boot: true, novels: [srv("boot-1")] }, { boot: true, novels: [srv("boot-1")] });

    expect(r.第一趟腿数, "第一趟就该拉").toBe(5);
    expect(r.总腿数, "第二趟一本都没搬又已经为这个身份拉过 ⇒ 不许再白打五发公网").toBe(5);
  });

  it("换个身份再来一趟开机 ⇒ 那五格再拉一次（水位按身份记，不按页面记）", async () => {
    await seedLocalOnShelf("have-1");
    serve([srv("have-1")]);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    expect(legCalls()).toBe(5);

    localStorage.setItem("sync-username", "auto-move-user-B");
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });

    expect(legCalls(), "这一位在本页还没拉过：上一位的账不许替这一位关掉那一发").toBe(10);
  });

  it("真搬下正文的那一趟永远拉 ⇒ 开机预算不许把它压掉（顺序判据归 T3）", async () => {
    await seedLocalOnShelf("have-1");
    serve([srv("have-1")]);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    expect(legCalls(), "第一趟：架上全有、一本没搬，靠开机那一发拉").toBe(5);

    serve([srv("have-1"), srv("mv-late")]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });

    expect(legCalls(), "第二趟真搬下一本新书 ⇒ 那五格必须跟着这一趟走，哪怕水位已经置过").toBe(10);
  });

  it("开机那一趟但云总开关关着 ⇒ 一发都不出去（甲改的是触发条件，不是那道闸）", async () => {
    cloudStub.cfg = { ...cloudStub.cfg, enabled: false };

    await run(true);

    expect(legCalls()).toBe(0);
  });

  it("开机那一趟后端没连上（列书单 500）⇒ 这一趟不拉，等下一趟开机", async () => {
    apiFetch.mockImplementation(async () => ({ ok: false, status: 500, json: async () => [] }));

    await run(true);

    expect(legCalls(), "后端那一整条已经断了：这一趟先把正文与书架对齐，那五发留给下一趟开机").toBe(0);
  });

  it("这台根本没有后端身份（从没登录过后端）⇒ 连开机那一趟都没有，五发一发不出去", async () => {
    localStorage.removeItem("sync-username");

    await run(true);

    expect(legCalls(), "甲那一发挂在后端那一趟上：`syncJoinedNovels` 开头就没有后端身份 ⇒ 整趟不存在，那五格仍归书架那颗『读取云端书库』（README 中英那句限定的就是这一条）").toBe(0);
    expect(apiFetch, "也不该拿 `username=undefined` 去列后端那份名单").not.toHaveBeenCalled();
  });

  it("挂点名单逐字点名：带甲标记的只有开机／登录那六处，`applySyncData` 那一处必须**透传**", () => {    const src = readFileSync(path.resolve(__dirname, "../useSyncOrchestration.ts"), "utf8");
    const 带标记 = src.match(/syncJoinedNovels\(\{ bootTrip: true \}\)/g) ?? [];
    // 2026-12-01 H7 修之后，`applySyncData` 那一处不再恒无参，而是把"这一趟是不是开机趟"透传下去
    // （真浏览器实测：恒无参 ⇒ 趟内先补传、整趟结束才问，用户点【取消】时那一发早已上路）。
    // 语义没变、**判据必须跟着形状走**：这里改成钉"恰好一处透传 + 一处都不许退化成无参"。
    const 透传 = src.match(/syncJoinedNovels\(\{ bootTrip: meta\?\.bootTrip === true \}\)/g) ?? [];
    const 不带 = src.match(/syncJoinedNovels\(\)/g) ?? [];

    expect(带标记.length, "开机／登录那一趟＝`startSync` 两处（成功／失败都收尾）＋登录里那四条分支，共六处；少一处＝那条链没接上甲").toBe(6);
    expect(透传.length, "`applySyncData` 那一处必须透传：写成恒 true ⇒ 定时器每一趟都多五发公网（甲批不是那个预算）；写成无参 ⇒ H7 的『问』又排到『推』后面").toBe(1);
    expect(不带.length, "不许再出现无参调用：无参＝那一趟永远不问自己是不是开机趟").toBe(0);
  });

  it("顺序是硬的：先拉完五格再补推账（反序会把本机旧值推到云上、再盖掉云上新值）", async () => {
    await seedLocalOnShelf("b1");
    serve([srv("b1")]);
    const order: string[] = [];
    PROGRESS.mockImplementation(async () => { order.push("progress"); return out(); });
    CELLS.mockImplementation(async (kind: string) => { order.push(kind); return out(); });
    STACKS.mockImplementation(async (kind: string) => { order.push(kind); return out(); });
    FLUSH_UNSENT.mockImplementation(async () => { order.push("flush"); return { pushed: 0, still: 0 }; });

    await run(true);

    expect(order, "补推排在拉格前面＝本机那份旧值先上云，随后拉下来的云上新值又被它盖掉").toEqual([
      "progress", "notes", "summaries", "maps", "graphs", "flush",
    ]);
  });

  it("E4 那张待补推账：**开机／登录那一趟**补一次，定时器那一趟**不补**（不许每 30 秒去刷那朵云）", async () => {
    await seedLocalOnShelf("b1");
    serve([srv("b1")]);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));

    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    expect(FLUSH_UNSENT, "开机那一趟要把它补了（云恢复之后这是唯一的自动通道）").toHaveBeenCalledTimes(1);

    await act(async () => { await result.current.syncJoinedNovels(); });
    expect(FLUSH_UNSENT, "定时器那一趟不许再补：每 30 秒 5 发公网会把那朵免费云刷出退避").toHaveBeenCalledTimes(1);
  });
});
