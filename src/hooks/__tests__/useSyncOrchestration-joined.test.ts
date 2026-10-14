// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

/**
 * `syncJoinedNovels` 那两条"绝不删本地数据"的策略（覆盖地板第 2 档第二批）。
 *
 * 为什么值得单独钉：这一条写着一整段历史教训的注释，症状是**用户数据没了**——
 * join 请求是 fire-and-forget，后端重启/网络闪断都会让服务器 `joined=false` 而本地数据
 * 完整；旧实现在这里软删本地副本，于是小说连同摘要/笔记/地图/图谱全部丢失且不会重下。
 * （㊀-B 之前还有第二条：`novels` 行不在而章节墓碑在 = 用户明确删过。那枚墓碑现在不留了，
 *  "删掉的书会不会回来"改成由 `shelf-retreat-server-leg.test.ts` 判据 T1 那一族管。）
 *
 * IndexedDB 用真的（fake-indexeddb），因为要判的就是"库里那几行还在不在"；
 * 只有网络与模型下载是桩。
 */

type FakeResp = { ok: boolean; status: number; json: () => Promise<unknown> };
// 签名要写全：不带参数类型的话调用记录是空元组，
// 下面 `mock.calls.filter(([u, i]) => ...)` 与 mockImplementation 都过不了 tsc
const apiFetch = vi.hoisted(() => vi.fn<(url: string, init?: { method?: string }) => Promise<FakeResp>>()
  .mockImplementation(async () => ({ ok: false, status: 599, json: async () => [] })));
vi.mock("@/lib/api-client", () => ({ apiFetch, getEffectiveServerUrl: () => "" }));
vi.mock("@/sync/pending-leave", () => ({ flushPendingLeaves: vi.fn(async () => undefined), getPendingCloudHalves: vi.fn(() => []), markCloudDelivered: vi.fn() }));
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
import { markRetired, isRetired } from "@/sync/retired-books";

const USER = "orch-joined-user";
const CHAPTER = (id: string, index: number, extra: Record<string, unknown> = {}) => ({
  id, novelId: extra.novelId ?? "srv-1", index, title: `第${index + 1}章`, content: "正文。".repeat(30),
  startOffset: 0, endOffset: 60, ...extra,
});

/** 让 apiFetch 按剧本回话：服务器侧的书单 + 每本书的章节 */
function serve(novels: Array<Record<string, unknown>>, chaptersByNovel: Record<string, unknown[]> = {}) {
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.startsWith("/api/novels?")) {
      return { ok: true, status: 200, json: async () => novels };
    }
    if (method === "GET" && /\/api\/novels\/([^/]+)\/chapters$/.test(url)) {
      const id = url.match(/\/api\/novels\/([^/]+)\/chapters$/)![1];
      return { ok: true, status: 200, json: async () => chaptersByNovel[id] ?? [] };
    }
    return { ok: true, status: 200, json: async () => ({ novelId: url.split("/")[3] }) };
  });
}

async function run() {
  const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
  await act(async () => { await result.current.syncJoinedNovels(); });
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  vi.clearAllMocks();
  serve([]);
  const db = getUserDB();
  await Promise.all([db.novels.clear(), db.chapters.clear(), db.summaries.clear(), db.notes.clear(), db.maps.clear(), db.graphs.clear()]);
  useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
});

describe("服务器说 joined=false 时", () => {
  it("本地数据完整的书一条都不许删，只补一次幂等 join", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "srv-1", title: "本地已有的书", fileName: "a.txt", fileFormat: "txt", totalChars: 100, createdAt: 1 } as never);
    await db.chapters.bulkPut([CHAPTER("srv-1-ch0", 0), CHAPTER("srv-1-ch1", 1)] as never);
    serve([{ id: "srv-1", title: "本地已有的书", fileName: "a.txt", fileFormat: "txt", totalChars: 100, chapterCount: 2, createdAt: 1, joined: false }]);

    await run();

    expect(await db.novels.get("srv-1"), "本地已有的书被 joined=false 抹掉了").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("srv-1").count()).toBe(2);
    const joins = apiFetch.mock.calls.filter(([u, i]) => /\/join$/.test(u) && (i as { method?: string })?.method === "POST");
    expect(joins).toHaveLength(1);
  });

  it("join 补不上（服务器 500）也要保留本地副本，下次再试", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "srv-2", title: "另一本", fileName: "b.txt", fileFormat: "txt", totalChars: 50, createdAt: 1 } as never);
    await db.chapters.bulkPut([CHAPTER("srv-2-ch0", 0, { novelId: "srv-2" })] as never);
    serve([{ id: "srv-2", title: "另一本", fileName: "b.txt", fileFormat: "txt", totalChars: 50, chapterCount: 1, createdAt: 1, joined: false }]);
    apiFetch.mockImplementation(async (url: string) => (
      /\/join$/.test(url)
        ? { ok: false, status: 500, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => [{ id: "srv-2", title: "另一本", fileName: "b.txt", fileFormat: "txt", totalChars: 50, chapterCount: 1, createdAt: 1, joined: false }] }
    ));

    await run();

    expect(await db.novels.get("srv-2")).toBeTruthy();
    expect(await db.chapters.where("novelId").equals("srv-2").count()).toBe(1);
  });
});

/**
 * ㊁（制作人 2026-10-12 午「新设备自动搬」）之后这一条的锚：**卡＝并集，`joined` 而本机没有 ⇒ 照名单搬下来**。
 * 旧形状是"`novels` 行不在而章节墓碑在 ⇒ 跳过重新下载"，那枚墓碑就是"整本正文压箱底当收据"，
 * ㊀-B 不留它；㊀-C 一度把它换成"这台报上来的书架对账 ⇒ 发 leave"，㊁ 又把那条腿整条拆了
 * （`user_novels` 主键没有设备那一维 ⇒ "这台没有"会被翻译成"这个人不要"，第二台第一次同步就抹掉老设备后端的笔记）。
 * 现在这一族搬家到 `shelf-retreat-server-leg.test.ts` 判据 T1：那里既数了"整本搬下来"，也数了"同步里零发 `leave`"。
 */
describe("㊁ 卡＝并集：`joined` 而这台没有那一本 ⇒ 按服务器名单搬下来并且上屏", () => {
  it("记录与章节都不存在（这台第一次见这本）⇒ 走下载，并且要上屏", async () => {
    const db = getUserDB();
    serve(
      [{ id: "srv-4", title: "另一台设备导入的书", fileName: "d.txt", fileFormat: "txt", totalChars: 60, chapterCount: 2, createdAt: 1, joined: true }],
      { "srv-4": [CHAPTER("srv-4-ch0", 0, { novelId: "srv-4" }), CHAPTER("srv-4-ch1", 1, { novelId: "srv-4" })] },
    );

    await run();

    expect(await db.novels.get("srv-4")).toBeTruthy();
    expect(await db.chapters.where("novelId").equals("srv-4").count()).toBe(2);
    expect(useNovelStore.getState().novels.map((n) => n.id)).toContain("srv-4");
  });
});

/**
 * 认亲（把"这台自己导入的那一行"并到后端那一行上去）只认**字节指纹**。
 *
 * 制作人 2026-10-10 拍「乙」：原先那条按 `title`＋`totalChars` 猜的闸**整个摘掉**。摘的理由是
 * 那把尺既拦错也拦漏——同名不同内容的两本书会被错误合并（本地章节改键后与服务器章节同 id
 * 相互覆盖，摘要/笔记/图谱全归并过去，数据找不回来）；而丁之后 `novelId` 就是那份字节的
 * sha256，指纹这一格比名字硬。**已批的固有代价**：升级前那几本没记指纹的行不再认亲
 * ⇒ 同一本书可能在书架上出现两张卡、后端多一份同名行，出路＝「指认原文件」补一次指纹（文档 §43）。
 */
describe("认亲只认字节指纹（乙）", () => {
  const HASH = "c".repeat(64);
  const OTHER_HASH = "d".repeat(64);
  /** 本地那一行：两台设备各导入一本，这台的 id 与书名都与服务器不同 */
  async function seedLocal(id: string, title: string, over: Record<string, unknown> = {}) {
    const db = getUserDB();
    await db.novels.put({ id, title, fileName: "e.txt", fileFormat: "txt", totalChars: 120, createdAt: 1, ...over } as never);
    await db.chapters.bulkPut([CHAPTER(`${id}c0`, 0, { novelId: id }), CHAPTER(`${id}c1`, 1, { novelId: id })] as never);
    await db.summaries.bulkPut([
      { id: "sm1", novelId: id, chapterId: `${id}c1`, chapterTitle: "第2章", content: "第二章的总结", createdAt: 1, updatedAt: 1, type: "chapter" },
    ] as never);
    await db.notes.bulkPut([
      { id: "nt1", novelId: id, chapterId: `${id}c0`, chapterTitle: "第1章", content: "第一条笔记", source: "user", createdAt: 1, updatedAt: 1 },
    ] as never);
    return db;
  }
  const uploaded = () =>
    (apiFetch.mock.calls as unknown as Array<[string, { method?: string } | undefined]>).some(([u, init]) => u === "/api/novels" && init?.method === "POST");

  it("同指纹 → 认亲并重键到服务器 id，哪怕两边书名不同（摘要/笔记的 chapterId 跟着改）", async () => {
    const db = await seedLocal("local-9", "这台自己起的名字", { contentHash: HASH });
    serve([{ id: "srv-9", title: "另一台取的名字", fileName: "e.txt", fileFormat: "txt", totalChars: 120, chapterCount: 2, contentHash: HASH, createdAt: 1, joined: true }]);

    await run();

    expect(await db.novels.get("local-9"), "认亲后本地 id 应当消失").toBeUndefined();
    const summary = await db.summaries.get("sm1");
    expect(summary?.novelId).toBe("srv-9");
    expect(summary?.chapterId, "章节重键后摘要指向旧 chapterId → 按章查询永远落空").toBe("srv-9-ch1");
    const note = await db.notes.get("nt1");
    expect(note?.chapterId).toBe("srv-9-ch0");
    expect(await db.chapters.get("srv-9-ch1")).toBeTruthy();
    expect(uploaded(), "认上了还整本再传一遍＝后端两份").toBe(false);
  });

  it("同名且字数也一样，但指纹不同 = 两本不同的书，不许合并（并照乙的代价再传一份）", async () => {
    const db = await seedLocal("local-10", "同名不同内容", { contentHash: HASH });
    serve([{ id: "srv-10", title: "同名不同内容", fileName: "f.txt", fileFormat: "txt", totalChars: 120, chapterCount: 2, contentHash: OTHER_HASH, createdAt: 1, joined: true }]);

    await run();

    expect(await db.novels.get("local-10"), "凭书名就把两本搅在一起：改了内容的那本会被覆盖").toBeTruthy();
    expect((await db.novels.get("local-10"))?.contentHash, "本地这一行的身份不许被服务器那枚盖掉").toBe(HASH);
    expect(await db.summaries.get("sm1"), "另一本的摘要不许被搬过去").toHaveProperty("novelId", "local-10");
    expect(await db.novels.get("srv-10"), "服务器那本走自己的下载分支，各留各的").toBeTruthy();
    expect(uploaded(), "认不上亲就整本传一份（乙已批的代价，这一发要打得出去）").toBe(true);
  });

  it("两边都没有指纹 → 不猜、各留各的（不许退回按同名认亲）", async () => {
    const db = await seedLocal("local-11", "升级前那几本");
    serve([{ id: "srv-11", title: "升级前那几本", fileName: "e.txt", fileFormat: "txt", totalChars: 120, chapterCount: 2, createdAt: 1, joined: true }]);

    await run();

    expect(await db.novels.get("local-11"), "没指纹就不认——认错的代价是数据没了").toBeTruthy();
    expect((await db.summaries.get("sm1"))?.novelId).toBe("local-11");
  });
});


/**
 * 字节指纹这一格（文档 §54.1，制作人 2026-10-10「一起做」）。
 *
 * 为什么值得钉在这一条腿上：自愈重下用的是**整行 `novels.put`**（覆盖，不是合并）。这一发里
 * 不带 `contentHash`，就等于把这台机器算出来的身份抹掉——而 `pushNovelCell` 与 `pullCloudCells`
 * 都**只按 `contentHash` 认**（`src/cloud/cell.ts:247-249`／`:346-347`，不看 `id`），抹掉之后
 * 那本书的阅读进度与笔记整叠再也挂不上云端那一格，症状是"明明在书架上，云上却一直没这本"。
 */
describe("字节指纹（content_hash）跟着这条腿走", () => {
  const HASH_LOCAL = "a".repeat(64);
  const HASH_SERVER = "b".repeat(64);
  const novelRow = (over: Record<string, unknown> = {}) => ({
    id: "srv-20", title: "要自愈的那本", fileName: "g.txt", fileFormat: "txt",
    totalChars: 60, createdAt: 1, updatedAt: 1, ...over,
  } as never);
  const serverRow = (over: Record<string, unknown> = {}) => ({
    id: "srv-20", title: "要自愈的那本", fileName: "g.txt", fileFormat: "txt",
    totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, ...over,
  });

  it("自愈重下（章节全软删）不许抹掉本机那枚指纹，服务器另一枚也不许盖过来", async () => {
    const db = getUserDB();
    await db.novels.put(novelRow({ contentHash: HASH_LOCAL }));
    await db.chapters.bulkPut([CHAPTER("srv-20-ch0", 0, { novelId: "srv-20", deleted: true })] as never);
    serve(
      [serverRow({ contentHash: HASH_SERVER })],
      { "srv-20": [CHAPTER("srv-20-ch0", 0, { novelId: "srv-20" })] },
    );

    await run();

    const row = await db.novels.get("srv-20");
    expect(row?.contentHash, "自愈重下把本机指纹抹掉了 ⇒ 这本再也挂不上云端那一格（§54.1 那一洞）").toBe(HASH_LOCAL);
    expect(await db.chapters.where("novelId").equals("srv-20").count(), "章节该被重新下载回来（这一趟确实走了自愈那条腿）").toBe(1);
  });

  it("本机这行没有指纹 ⇒ 采纳服务器那枚（升级前那几本补身份的出路）", async () => {
    const db = getUserDB();
    await db.novels.put(novelRow());
    await db.chapters.bulkPut([CHAPTER("srv-20-ch0", 0, { novelId: "srv-20", deleted: true })] as never);
    serve(
      [serverRow({ contentHash: HASH_SERVER })],
      { "srv-20": [CHAPTER("srv-20-ch0", 0, { novelId: "srv-20" })] },
    );

    await run();

    expect((await db.novels.get("srv-20"))?.contentHash, "本机缺指纹时不采纳服务器那枚 ⇒ 旧行永远补不上身份，只能重导").toBe(HASH_SERVER);
  });

  it("从没本地化过的书：下载回来的那一行自带服务器那枚指纹", async () => {
    const db = getUserDB();
    serve(
      [serverRow({ contentHash: HASH_SERVER })],
      { "srv-20": [CHAPTER("srv-20-ch0", 0, { novelId: "srv-20" })] },
    );

    await run();

    expect((await db.novels.get("srv-20"))?.contentHash).toBe(HASH_SERVER);
  });

  it("上传那一发把指纹一起送上去（后端手里只有解析后的正文，那枚 sha256 只能这台算）", async () => {
    const db = getUserDB();
    await db.novels.put(novelRow({ id: "local-21", contentHash: HASH_LOCAL }));
    await db.chapters.bulkPut([CHAPTER("local-21-ch0", 0, { novelId: "local-21" })] as never);
    serve([]);

    await run();

    const upload = apiFetch.mock.calls.find(([u, i]) => u === "/api/novels" && (i as { method?: string })?.method === "POST");
    expect(upload, "本地独有的书这一趟压根没往后端传").toBeTruthy();
    const body = JSON.parse((upload![1] as { body: string }).body) as { novel: { contentHash?: string } };
    expect(body.novel.contentHash, "不送指纹 ⇒ 后端那一副本永远没有身份，自愈时也带不回来").toBe(HASH_LOCAL);
  });
});

/**
 * R4-5（第四轮复审，P1）：这台刚退掉的那一本，同步那一趟不许把它搬回来。
 *
 * 症状（真后端台架 `R-B4` 同顺序 2/2 红、只单跑绿）：删除那一发的 `leave` 是 fire-and-forget，
 * 而 `syncJoinedNovels` 那一趟的服务器名单是**它开头**拉的 —— 删除落在这一趟中间时，名单还写着
 * `joined: true` ⇒ 那本被重新下载回本机，紧接着"`!joined` 且本机有 ⇒ 恢复 join"那条又把它在服务器上
 * 重新 join。**删除是可以被撤销的。**
 *
 * 四条：① 退过的书不许搬回来（立红那条）；② 对照臂 —— 没退过的照旧搬（这条判据不是"同步什么都不搬"）；
 * ③④ 服务器不再说它 `joined` 时，那条记录自己消失（**管理页把书从书库硬删掉**就是③那一形）。
 */
describe("R4-5 这台刚退过的书，同步那一趟不许搬回来", () => {
  const srvRow = (id: string, joined: boolean) => ({
    id, title: "刚退掉的那本", fileName: "g.txt", fileFormat: "txt", totalChars: 60,
    chapterCount: 2, createdAt: 1, joined,
  });

  it("① 这台退过、名单还写着 joined ⇒ 不许下载、不许上屏", async () => {
    const db = getUserDB();
    markRetired("srv-30");
    serve([srvRow("srv-30", true)], { "srv-30": [CHAPTER("srv-30-ch0", 0, { novelId: "srv-30" })] });

    await run();

    expect(await db.novels.get("srv-30"), "退过的书被同步搬回来了（删除被撤销）").toBeUndefined();
    expect(useNovelStore.getState().novels.map((n) => n.id), "退过的书又上了屏").not.toContain("srv-30");
  });

  it("② 对照臂：没退过的那一本照旧搬下来（不许把判据写成「同步什么都不搬」）", async () => {
    const db = getUserDB();
    serve([srvRow("srv-31", true)], { "srv-31": [CHAPTER("srv-31-ch0", 0, { novelId: "srv-31" })] });

    await run();

    expect(await db.novels.get("srv-31"), "没退过的书也不搬＝把新设备自动搬整架整条打死了").toBeTruthy();
  });

  it("③ 服务器说 joined=false ⇒ 那条记录自己消失（不会变成没人清的孤儿）", async () => {
    markRetired("srv-32");
    serve([srvRow("srv-32", false)]);

    await run();

    expect(isRetired("srv-32"), "服务器都不认这本 joined 了，记录还留着＝死数据").toBe(false);
  });

  it("④ 管理页把书从书库删掉（名单里压根没有这本）⇒ 记录同样自己消失", async () => {
    markRetired("srv-33");
    serve([]);

    await run();

    expect(isRetired("srv-33"), "服务器那份已经硬删了，这台那条记录没人清").toBe(false);
  });
});

