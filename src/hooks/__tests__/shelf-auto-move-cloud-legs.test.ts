// @vitest-environment jsdom
import "fake-indexeddb/auto";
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
const PREFS = vi.hoisted(() => vi.fn<(deps?: unknown, creds?: unknown) => Promise<PullOut>>());
const REPLAY = vi.hoisted(() => vi.fn<(deps: unknown, pending: unknown) => Promise<{ delivered: Array<{ novelId: string }>; held: never[] }>>());
vi.mock("@/cloud/progress", () => ({ pullCloudProgress: PROGRESS }));
vi.mock("@/cloud/cell", () => ({ pullCloudCells: CELLS }));
vi.mock("@/cloud/stack", () => ({ pullCloudStacks: STACKS }));
vi.mock("@/cloud/prefs", () => ({ pullCloudPrefs: PREFS }));
vi.mock("@/cloud/reconcile", () => ({ replayRetreats: REPLAY }));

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

async function run() {
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
  await act(async () => { await result.current.syncJoinedNovels(); });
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
  PREFS.mockResolvedValue(out());
  REPLAY.mockResolvedValue({ delivered: [], held: [] });
  serve([]);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.summaries, db.notes, db.maps, db.graphs].map((t) => t.clear()));
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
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
    expect(PREFS, "口味那一格不属于任何一本书，换它要另过一道判断 ⇒ 不在这一发里").not.toHaveBeenCalled();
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

  it("这一趟一本都没搬（架上全有）⇒ 那五格一发都不拉（平时开机不白多五发公网）", async () => {
    await seedLocalOnShelf("have-1");
    serve([srv("have-1")]);

    await run();

    expect(legCalls(), "没有新搬下来的书就不该拉格——那五发在书架那一颗『读取云端书库』里已经归读者自己按").toBe(0);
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
