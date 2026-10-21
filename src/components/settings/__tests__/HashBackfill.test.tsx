/**
 * 「补齐指纹」那只工具（第五轮「补指纹升级」块 1／便宜件／块 3）。
 *
 * 它为什么必须单独立一档：`BookSelect-cloud-shelf.test.tsx` 里那一簇判的是**云端那一段**里的入口
 * （那一栏在云关着时压根不进 DOM），而这一只手要解开的正是"补指纹得先开云"这件事——
 * 所以这里挂的是**设置页那只与云无关的入口**，判的是"云关着也点得动、指纹照样落本机"。
 *
 * 桩与那一档同一形状（`@/cloud/auth` 摊成开关、`@/cloud/client` 不打桩走假云），
 * 唯一的加料是 `getUserDB()` 多给了笔记／摘要／地图／图谱四张表：便宜件那几发要按"本机有没有数据"分叉，
 * 表不给的话它们全走 `failed`（抛在 `db.notes` 是 undefined 上），那几条判据就成了空判。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { HashBackfill } from "../HashBackfill";
import type { NovelMeta } from "@/parsers/types";
import { setNovelContentHash } from "@/db/repositories";
import { useNovelStore } from "@/stores/novel-store";
import { apiFetch } from "@/lib/api-client";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "@/cloud/fake-cloud";
import { clearProgressSchedule } from "@/cloud/progress";
import { clearCellSchedule } from "@/cloud/cell";
import { clearStackSchedule } from "@/cloud/stack";

const USER = "unit-hash-backfill-user";
const NOHASH = "n-nohash";
const PICK_NAME = "指认那本.txt";
const PICK_BODY = "第一章 起风了\n\n这段就是原文件的字节。\n";
/** 锚由 node 的 crypto 独立算（拿产品自己那份纯 TS 核对，红了分不清是谁错） */
const PICK_HASH = createHash("sha256").update(Buffer.from(PICK_BODY, "utf8")).digest("hex");

const cloudStub = vi.hoisted(() => ({
  cfg: null as null | { baseUrl: string; publishableKey: string; enabled?: boolean },
  storedSession: null as null | { accessToken: string; refreshToken: string; expiresAt: number; userSub: string },
  live: { ok: false, kind: "not_signed_in" } as unknown,
  reads: 0,
}));

/** 本机那几行：`setNovelContentHash` 只在那一行存在时才回 `true`（真代码同形状） */
const hashStore = vi.hoisted(() => new Map<string, { contentHash?: string }>());
/** 四张表（笔记／摘要／地图／图谱）：空数组＝这一台没有那一类，便宜件那几发该回 `skipped:empty` */
const cells = vi.hoisted(() => ({
  notes: [] as Array<{ id: string; novelId: string; chapterId: string; content: string; updatedAt: number }>,
  summaries: [] as Array<{ id: string; novelId: string; chapterId: string; content: string; updatedAt: number }>,
  maps: [] as Array<{ novelId: string; data: unknown; updatedAt: number }>,
  graphs: [] as Array<{ novelId: string; data: unknown; updatedAt: number }>,
}));

// 只把"本机有没有配置／会话"摊成开关，其余照真身（`cloudScopedKey` 那类被 `pending.ts` 用着，
// 整只替换会把它变成 undefined ⇒ 红会落在我的桩上，而不是产品上）
vi.mock("@/cloud/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/auth")>();
  return {
    ...actual,
    loadCloudConfig: vi.fn(async () => { cloudStub.reads += 1; return cloudStub.cfg; }),
    loadCloudSession: vi.fn(async () => { cloudStub.reads += 1; return cloudStub.storedSession; }),
    getLiveSession: vi.fn(async () => { cloudStub.reads += 1; return cloudStub.live; }),
  };
});

vi.mock("@/db/repositories", () => ({
  setNovelContentHash: vi.fn(async (id: string, contentHash: string) => {
    if (!hashStore.has(id)) return false;
    hashStore.set(id, { contentHash });
    return true;
  }),
  getChapterIdAt: vi.fn().mockResolvedValue(null),
}));

/** 一张最小 Dexie 表：`cell.ts` 读 `.where().equals().toArray()`，`stack.ts` 读 `.get()` */
function fakeTable<T extends { novelId: string }>(rows: T[]) {
  return {
    where: () => ({ equals: (v: string) => ({ toArray: async () => rows.filter((r) => r.novelId === v) }) }),
    get: async (id: string) => rows.find((r) => r.novelId === id),
    toArray: async () => rows,
  };
}

vi.mock("@/db/database", () => ({
  // 待传账落在 `sharedDB.settings`、停放的原文字节落在用户库的 `cloudPendingBlobs`
  // （`src/cloud/pending.ts`）：两张表不给，那一发会在"销账"那一步抛，红会落在我的桩上
  sharedDB: {
    ragCache: { toArray: vi.fn().mockResolvedValue([]) },
    settings: {
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
  getUserDB: () => ({
    novels: { put: vi.fn(), get: vi.fn(async (id: string) => hashStore.get(id)), toArray: vi.fn(async () => []) },
    chapters: { put: vi.fn(), where: () => ({ equals: () => ({ toArray: async () => [] }) }) },
    cloudPendingBlobs: {
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    notes: fakeTable(cells.notes),
    summaries: fakeTable(cells.summaries),
    maps: fakeTable(cells.maps),
    graphs: fakeTable(cells.graphs),
  }),
}));

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

let fake: FakeCloud;
let fetchBackup: typeof globalThis.fetch;

function novel(over: Partial<NovelMeta> = {}): NovelMeta {
  return {
    id: NOHASH, title: "没指纹那本", author: "", fileName: PICK_NAME, fileFormat: "txt",
    totalChars: PICK_BODY.length, chapterCount: 2,
    createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_001,
    ...over,
  } as NovelMeta;
}

/** 会话必须**从假云真 mint 一次**：手写一个 `accessToken:"a"` 打到假云上等于"云不认这把会话" */
async function mintSession() {
  const res = await fake.fetchImpl(`${fake.baseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: fake.key, "Content-Type": "application/json" },
    body: JSON.stringify({ email: FAKE_ACCOUNT.email, password: FAKE_ACCOUNT.password }),
  });
  const tok = (await res.json()) as { access_token: string; refresh_token: string };
  cloudStub.storedSession = {
    accessToken: tok.access_token, refreshToken: tok.refresh_token,
    expiresAt: Date.now() + 60_000, userSub: FAKE_ACCOUNT.sub,
  };
  cloudStub.live = { ok: true, session: { ...cloudStub.storedSession!, refreshed: false } };
}

const dataWrites = () =>
  fake.calls.filter(
    (c) =>
      c.method !== "GET" &&
      (c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer")),
  );
const bookWrites = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_books") && c.method !== "GET");
const objectWrites = () => fake.calls.filter((c) => c.path.includes("/storage/v1/") && c.method !== "GET");

async function settle(reads: number) {
  await waitFor(() => expect(cloudStub.reads).toBeGreaterThanOrEqual(reads));
  await new Promise((r) => setTimeout(r, 0));
}

function pickFile(c: HTMLElement) {
  const input = c.querySelector("#novel-hash-input") as HTMLInputElement;
  expect(input, "隐藏的文件 input 必须在，不然「指认原文件」没有出口").toBeTruthy();
  fireEvent.change(input, { target: { files: [new File([PICK_BODY], PICK_NAME, { type: "text/plain" })] } });
}

const noticeOf = (c: HTMLElement) => c.querySelector("[data-hash-notice]")?.textContent ?? "";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  hashStore.clear();
  // 本机那一行真存在（真代码里 `setNovelContentHash` 只在那一行存在时才回 `true`）
  hashStore.set(NOHASH, {});
  cells.notes = [];
  cells.summaries = [];
  cells.maps = [];
  cells.graphs = [];
  clearProgressSchedule();
  clearCellSchedule();
  clearStackSchedule();
  vi.mocked(setNovelContentHash).mockReset().mockImplementation(async (id: string, contentHash: string) => {
    if (!hashStore.has(id)) return false;
    hashStore.set(id, { contentHash });
    return true;
  });
  // 后端那一发（PATCH）默认回"补上了"：这一档要判的是指纹怎么落、几发出去，
  // 后端那格的手感由 `probe:novels-http` 的 G1..G3 真打 HTTP 判
  vi.mocked(apiFetch).mockReset().mockResolvedValue({
    ok: true, status: 200, json: async () => ({ ok: true, changed: true }),
  } as unknown as Response);

  fake = createFakeCloud({ books: [] });
  fetchBackup = globalThis.fetch;
  globalThis.fetch = fake.fetchImpl as unknown as typeof globalThis.fetch;
  cloudStub.reads = 0;
  cloudStub.cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: false };
  cloudStub.storedSession = null;
  cloudStub.live = { ok: false, kind: "not_signed_in" };
});

afterEach(() => {
  globalThis.fetch = fetchBackup;
  vi.restoreAllMocks();
});

describe("块 1：入口与云无关（云关着也点得动、指纹照样落本机）", () => {
  it("云关着：名单照常出现、点得动；指纹落本机、后端那一格也补上；一发公网都不出去", async () => {
    const onAttached = vi.fn();
    const { container } = render(<HashBackfill novels={[novel()]} onAttached={onAttached} />);
    await settle(1);

    const list = container.querySelector("[data-hash-nohash-list]");
    expect(list, "云关着也必须看见这一栏——这正是这一块要解开的那个结").toBeTruthy();
    // 文案要云中立：云关着时读「它们的阅读进度上不了云」读不通
    expect(list?.textContent).toContain("缺少识别标记");
    expect(list?.textContent).not.toContain("上不了云");

    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    // 5s：全量并发（8 worker 抢 CPU）时"读文件字节→sha256→落库"这条异步链会让默认 1s 的
    // waitFor 超时（实测偶发红）；这里等的是行为，不是等时间
    await waitFor(() => expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH), { timeout: 5000 });
    expect(setNovelContentHash).toHaveBeenCalledWith(NOHASH, PICK_HASH);
    // 后端那一格：这一发补的是"别的设备按内容认这本"的凭据
    expect(apiFetch).toHaveBeenCalledWith(`/api/novels/${NOHASH}/hash`, expect.objectContaining({ method: "PATCH" }));
    expect(onAttached).toHaveBeenCalledWith(NOHASH, PICK_HASH);
    // 云关着：一发都不许往外走（⑩）
    expect(fake.calls.filter((c) => c.path.includes("/rest/v1/"))).toHaveLength(0);
    expect(objectWrites()).toHaveLength(0);
    // 回执不许拿云端那几句来凑（这一格他读的是"我不用云"的场景）
    await waitFor(() => expect(noticeOf(container)).toContain("已重新识别完成"), { timeout: 5000 });
    expect(noticeOf(container)).not.toContain("云端开关");
    expect(noticeOf(container)).not.toContain("上云");
  });

  it("后端那一格已经有一枚指纹（changed:false）⇒ 如实说没改写，不许说成补上了", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      ok: true, status: 200, json: async () => ({ ok: true, changed: false }),
    } as unknown as Response);
    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("服务器上已经有这本书的识别标记"));
    expect(noticeOf(container)).toContain("没有改动");
    expect(hashStore.get(NOHASH)?.contentHash, "本机那一格照旧落住").toBe(PICK_HASH);
  });
});

/**
 * A5（`docs/三端同步情形总表.md` §A 第 5 行）：**后端那一格补不上时，回执要如实**。
 *
 * 上面那两条只判了"PATCH 打了／`changed:false` 如实说"，**没有一条让后端红**——
 * 而"后端不在"恰恰是「指认原文件」最常见的处境（老书本来就是没后端的时候导的）。
 * `patchBackendHash` 回来那两句承诺的是「下次**同步**会自己再补一次」，那句承诺今天有落点
 * （同步那趟的幂等补腿，`useSyncOrchestration-joined.test.ts` 里 4 条钉着），
 * 所以这一档只钉两件：**后端红的时候界面上说了什么**、**本机那一格有没有被后端连累**。
 */
describe("A5：后端那一格补不上时，回执如实说、本机那格不受连累", () => {
  it("后端回 500 ⇒ 本机那枚照落；回执点名「后端那一格没补上（HTTP 500）」＋那句承诺", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    const onAttached = vi.fn();
    const { container } = render(<HashBackfill novels={[novel()]} onAttached={onAttached} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("服务器上的记录没能更新"));
    expect(noticeOf(container), "要把后端回的那个码念出来，不然'没补上'分不清是没权限、404 还是后端不在").toContain("HTTP 500");
    expect(noticeOf(container), "承诺那半句（它的落点在同步那趟的补腿，另有 4 条判据钉着）").toContain("下次同步时会自动再试一次");
    expect(hashStore.get(NOHASH)?.contentHash, "后端那一红不许连累本机那一格").toBe(PICK_HASH);
    expect(onAttached, "本机真落住了，照常通知调用方").toHaveBeenCalledWith(NOHASH, PICK_HASH);
    expect(noticeOf(container), "本机那半句照说").toContain("已重新识别完成");
  });

  it("连不上后端（那一发直接抛）⇒ 同一句如实回执、点名原话，本机那枚照落", async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error("Failed to fetch"));
    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("服务器上的记录没能更新"));
    expect(noticeOf(container), "抛的那只错的原话要带出来，别只说'失败了'").toContain("Failed to fetch");
    expect(noticeOf(container)).toContain("下次同步时会自动再试一次");
    expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH);
  });

  it("对照臂：后端收下了 ⇒ 回执里不许出现'没补上'（不许把成功说成失败）", async () => {
    // 默认桩就是 changed:true（`beforeEach` 里那只）
    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("已重新识别完成"), { timeout: 5000 });
    expect(noticeOf(container), "后端明明收下了还说没补上＝把成功说成失败").not.toContain("没能更新");
  });

  /**
   * A5 的第二形（2026-10-16 制作人在自己那台真机上撞到的就是这一形）：后端回 **401**。
   * 那是"这一发没登录"——会话过期，或者这台压根还没连上后端那条腿；**不是"这一格写坏了"**。
   * 旧文案只写「下次同步时会自动再试一次」，在没有会话之前是句空话，读起来像"马上就补"：
   * 这句必须把前提（先把后端那条腿连上）说出来。
   */
  it("后端回 401／403 ⇒ 回执把前提说出来（「先把后端那条腿连上」），不再只说'下次同步'", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ok: false, status: 401, json: async () => ({}) } as unknown as Response);
    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("HTTP 401"));
    expect(noticeOf(container), "401 是'这一发没登录'，要把这句说出来——不然读的人会去查别处").toContain("当前未登录");
    expect(noticeOf(container), "承诺仍在，但带上了前提").toContain("同步时会自动再试一次");
    expect(hashStore.get(NOHASH)?.contentHash, "401 同样不许连累本机那一格").toBe(PICK_HASH);
  });
});

/**
 * 指认做成之后那一声（`onDone`，2026-10-16 制作人：「成功后应该自动重新获取并刷新页面」）。
 *
 * 这一声是"让调用方重读它自己那份"的**唯一信号**：多叫一次＝书架／云目录白重读一遍，
 * 少叫一次＝用户又得自己去刷页面（这条改进就白做了）。所以这里四条臂里有三条是对照臂：
 * **没做成**的那几形（没落住／用户取消）一次都不许叫。
 */
describe("指认做成之后才叫那一声（onDone）", () => {
  it("做成 ⇒ 恰好一声，且是**回执已经能读到之后**才叫的（先给结果，再让调用方去重读）", async () => {
    const onDone = vi.fn();
    const { container } = render(<HashBackfill novels={[novel()]} onDone={onDone} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("已重新识别完成"), { timeout: 5000 });
    expect(onDone, "做成一次都不叫＝用户还得自己刷页面").toHaveBeenCalledTimes(1);
    expect(onDone.mock.invocationCallOrder[0], "那一叫要排在'本机落住'之后")
      .toBeGreaterThan(vi.mocked(setNovelContentHash).mock.invocationCallOrder[0]);
  });

  it("对照臂：本机那一行不在（指纹没落住）⇒ 早退，一次都不叫", async () => {
    const onDone = vi.fn();
    hashStore.clear(); // 这一行不在 ⇒ `setNovelContentHash` 回 false（真代码同形状）
    const { container } = render(<HashBackfill novels={[novel()]} onDone={onDone} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(noticeOf(container)).toContain("没能完成识别"));
    await new Promise((r) => setTimeout(r, 0));
    expect(onDone, "一个字都没落住还叫一声重读＝让调用方白读一遍").not.toHaveBeenCalled();
  });

  it("对照臂：文件名对不上、用户在确认框里点了取消 ⇒ 一次都不叫", async () => {
    const onDone = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { container } = render(<HashBackfill novels={[novel()]} onDone={onDone} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    // 名字对不上才会弹那一道确认（拿对的那些字打不出这一形）
    const input = container.querySelector("#novel-hash-input") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([PICK_BODY], "另一个名字.txt", { type: "text/plain" })] } });

    await waitFor(() => expect(noticeOf(container)).toContain("已取消"));
    await new Promise((r) => setTimeout(r, 0));
    expect(confirmSpy).toHaveBeenCalled();
    expect(onDone, "用户按的是取消，什么都没做").not.toHaveBeenCalled();
    expect(hashStore.get(NOHASH)?.contentHash, "取消之后本机那一格也不许动").toBeUndefined();
  });
});

describe("便宜件＋块 3：云开着时那五格与原文一起走", () => {
  beforeEach(async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
  });

  it("本机有笔记／摘要／地图／图谱 ⇒ 四格各发一发，加进度共五发；原文那一发也出去（目录一行＋桶里一只对象）", async () => {
    // 五格里的"进度"要有可送的东西才发得出去（`pushNovelProgress` 读本机那条位置）
    useNovelStore.setState({
      readingPositions: { [NOHASH]: { chapterId: "c3", chapterIndex: 2, scrollTop: 10, updatedAt: 1_700_000_000_200 } },
    });
    cells.notes = [{ id: "n1", novelId: NOHASH, chapterId: "__book__", content: "一条笔记", updatedAt: 1_700_000_000_100 }];
    cells.summaries = [{ id: "s1", novelId: NOHASH, chapterId: "__global__", content: "一份总览", updatedAt: 1_700_000_000_100 }];
    cells.maps = [{ novelId: NOHASH, data: { nodes: [] }, updatedAt: 1_700_000_000_100 }];
    cells.graphs = [{ novelId: NOHASH, data: { nodes: [] }, updatedAt: 1_700_000_000_100 }];

    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(bookWrites().length, "原文那一发：云端目录要多一行").toBeGreaterThan(0));
    expect(objectWrites().length, "桶里要多一只对象（原文那份字节）").toBeGreaterThan(0);
    expect(objectWrites()[0].path).toBe(`/cloud/storage/v1/object/library/novels/${PICK_HASH}.txt`);

    // 五格：进度＋笔记＋摘要＋地图＋图谱。按**落住的类**数，不数请求总数——
    // 写那一发的 `kind` 在正文里（查询串只有 GET 才有 `kind=eq.`），所以读假云那张表更硬：
    // 它同时说明"发出去了"与"落住了"（坑 86／87）。
    expect(fake.dataRows().map((r) => r.kind).sort()).toEqual(["graphs", "maps", "notes", "progress", "summaries"]);
    expect(noticeOf(container)).toContain("已重新识别完成");
  });

  it("对照臂：本机那四格空着 ⇒ 只有进度那一发（空的几格不许拿「没有」去抹掉云上那一格）", async () => {
    // 有进度可送，才看得出"进度发了、另外四格没发"这一半——不然整条判据是"零发"，与"根本没跑"分不开
    useNovelStore.setState({
      readingPositions: { [NOHASH]: { chapterId: "c3", chapterIndex: 2, scrollTop: 10, updatedAt: 1_700_000_000_200 } },
    });
    const { container } = render(<HashBackfill novels={[novel()]} />);
    await settle(1);
    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(dataWrites().length, "进度那一发要出去").toBe(1));
    expect(fake.dataRows().map((r) => r.kind), "没有笔记／摘要／地图／图谱时那四格是 skipped:empty，零发").toEqual(["progress"]);
    // 原文那一发与那四格无关：手上就有那只文件，照传
    await waitFor(() => expect(bookWrites().length).toBeGreaterThan(0));
  });
});

/**
 * H7 云那半（2026-10-15 夜制作人拍「可以扩」）：**本机有指纹、云上目录里却没有这一份** ⇒ 允许再指认一次。
 *
 * 为什么单列一类：云上那份**原文**只有"导入那一刻"与这一只手送得上去，而删过之后
 * 重新导入同一份字节会认亲（`findShelfNovelByHash`）⇒ 压根不再上传 ⇒ 云上那份**没有任何别的路能补**。
 * 两条硬边界（判据都钉在它们上）：
 *  · 这一类**只在调用方把云目录递进来时**才成立（`cloudCatalogue`）——没读过目录就说"云上缺"是编的；
 *  · 指认的那只文件算出来的指纹必须与书架上那枚**逐字符相同**——不同就是另一本书，
 *    拿别人的字节挂在这本的目录行上，那一发覆写下去回不来（判据③）。
 */
describe("H7 云那半：云上缺这一份 ⇒ 再指认一次把原文补回去", () => {
  const WITH_HASH = "n-withhash";
  const localWithHash = (hash: string) => novel({ id: WITH_HASH, title: "本机有指纹那本", contentHash: hash });

  beforeEach(async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    hashStore.set(WITH_HASH, { contentHash: PICK_HASH });
  });

  it("对照臂：云目录里有它 ⇒ 这一类不出现；目录里是**别的**指纹 ⇒ 出现", async () => {
    const { container, unmount } = render(
      <HashBackfill novels={[localWithHash(PICK_HASH)]} cloudCatalogue={new Set([PICK_HASH])} />,
    );
    await settle(1);
    expect(container.querySelector("[data-hash-cloud-missing-list]"), "云上有它还说缺＝编").toBeNull();
    unmount();

    const { container: c2 } = render(
      <HashBackfill novels={[localWithHash(PICK_HASH)]} cloudCatalogue={new Set(["f".repeat(64)])} />,
    );
    await waitFor(() => expect(c2.querySelector(`[data-hash-cloud-missing="${WITH_HASH}"]`)).toBeTruthy());
  });

  it("不给云目录（没读过云端那一次）⇒ 这一类不出现（不许凭空说云上缺）", async () => {
    const { container } = render(<HashBackfill novels={[localWithHash(PICK_HASH)]} />);
    await settle(1);

    expect(container.querySelector("[data-hash-cloud-missing-list]")).toBeNull();
  });

  it("指认那只文件、指纹一致 ⇒ 目录一行＋桶里一只对象（就是这份字节），回执点名补的是云上那一份", async () => {
    const { container } = render(
      <HashBackfill novels={[localWithHash(PICK_HASH)]} cloudCatalogue={new Set(["f".repeat(64)])} />,
    );
    await waitFor(() => expect(container.querySelector(`[data-hash-cloud-pick="${WITH_HASH}"]`)).toBeTruthy());
    fireEvent.click(container.querySelector(`[data-hash-cloud-pick="${WITH_HASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(bookWrites().length, "云端目录要多一行").toBeGreaterThan(0));
    expect(objectWrites()[0].path).toBe(`/cloud/storage/v1/object/library/novels/${PICK_HASH}.txt`);
    const stored = fake.storedObjectBytes(`novels/${PICK_HASH}.txt`);
    // 逐字节比（两个 Uint8Array 不同源，`toEqual` 会因构造器不同而假红）：比数组内容
    expect(Array.from(stored ?? []), "桶里那只对象得是用户选的那份字节").toEqual(Array.from(new TextEncoder().encode(PICK_BODY)));
    expect(noticeOf(container)).toContain("云端缺少的那一份");
    expect(noticeOf(container), "这一支不是'补指纹'（它本来就有）").not.toContain("已重新识别完成");
  });

  it("指纹不一致 ⇒ **一个字节都不发**，回执点名'是另一本书'（不许拿别人的字节挂在这本名下）", async () => {
    const OTHER_BODY = "第一章 另一本\n\n完全不同的字节。\n";
    const { container } = render(
      <HashBackfill novels={[localWithHash(PICK_HASH)]} cloudCatalogue={new Set(["f".repeat(64)])} />,
    );
    await waitFor(() => expect(container.querySelector(`[data-hash-cloud-pick="${WITH_HASH}"]`)).toBeTruthy());
    fireEvent.click(container.querySelector(`[data-hash-cloud-pick="${WITH_HASH}"]`) as HTMLButtonElement);
    const input = container.querySelector("#novel-hash-input") as HTMLInputElement;
    // 文件名与书架那本**一样**（这样不会先撞上"文件名对不上"那一道 confirm，量的就是哈希这一道）
    fireEvent.change(input, { target: { files: [new File([OTHER_BODY], PICK_NAME, { type: "text/plain" })] } });

    await waitFor(() => expect(noticeOf(container)).toContain("另一本书"));
    expect(bookWrites(), "目录那一行一个字节都不许动").toHaveLength(0);
    expect(objectWrites(), "桶里也不许写").toHaveLength(0);
    expect(hashStore.get(WITH_HASH)?.contentHash, "本机那一枚指纹也不许被改").toBe(PICK_HASH);
  });
});
