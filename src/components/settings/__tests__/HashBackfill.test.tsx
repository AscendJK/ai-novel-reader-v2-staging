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

const dataWrites = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data") && c.method !== "GET");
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
    expect(list?.textContent).toContain("没有指纹");
    expect(list?.textContent).not.toContain("上不了云");

    fireEvent.click(container.querySelector(`[data-hash-pick="${NOHASH}"]`) as HTMLButtonElement);
    pickFile(container);

    await waitFor(() => expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH));
    expect(setNovelContentHash).toHaveBeenCalledWith(NOHASH, PICK_HASH);
    // 后端那一格：这一发补的是"别的设备按内容认这本"的凭据
    expect(apiFetch).toHaveBeenCalledWith(`/api/novels/${NOHASH}/hash`, expect.objectContaining({ method: "PATCH" }));
    expect(onAttached).toHaveBeenCalledWith(NOHASH, PICK_HASH);
    // 云关着：一发都不许往外走（⑩）
    expect(fake.calls.filter((c) => c.path.includes("/rest/v1/"))).toHaveLength(0);
    expect(objectWrites()).toHaveLength(0);
    // 回执不许拿云端那几句来凑（这一格他读的是"我不用云"的场景）
    await waitFor(() => expect(noticeOf(container)).toContain("指纹已补上"));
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

    await waitFor(() => expect(noticeOf(container)).toContain("后端"));
    expect(noticeOf(container)).toContain("没改写");
    expect(hashStore.get(NOHASH)?.contentHash, "本机那一格照旧落住").toBe(PICK_HASH);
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
    expect(noticeOf(container)).toContain("指纹已补上");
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
