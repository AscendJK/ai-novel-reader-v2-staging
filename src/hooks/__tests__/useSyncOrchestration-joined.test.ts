// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
import { markSeen } from "@/sync/seen-on-server";
import { loadMissingOnServer } from "@/sync/server-missing";
import { syncClient } from "@/sync/sync-client";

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

afterEach(() => {
  vi.unstubAllGlobals();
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

  // 第八轮 P1：账号级 leave 在服务端留墓碑，自动 join 被拒（410）。这台本机的副本不是
  // 用户"弄回来的"（retired 没记），但账号已经说过了不要——必须照 retired 口径记上，
  // 停掉这台的自动恢复；否则下一趟同步又是一发 join（服务端虽拒，客户端永远在重试）。
  it("join 被账号级删除墓碑拒了（410）⇒ 本机记 retired、数据不动、不再重试", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "srv-9", title: "别台删掉的书", fileName: "i.txt", fileFormat: "txt", totalChars: 10, createdAt: 1 } as never);
    await db.chapters.bulkPut([CHAPTER("srv-9-ch0", 0, { novelId: "srv-9" })] as never);
    serve([{ id: "srv-9", title: "别台删掉的书", fileName: "i.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, joined: false }]);
    apiFetch.mockImplementation(async (url: string) => (
      /\/join$/.test(url)
        ? { ok: false, status: 410, json: async () => ({ error: "left_tombstone" }) }
        : { ok: true, status: 200, json: async () => [{ id: "srv-9", joined: false }] }
    ));

    await run();

    expect(isRetired("srv-9"), "410＝账号级删除的墓碑，本机必须跟着放弃自动恢复").toBe(true);
    expect(await db.novels.get("srv-9"), "墓碑只停 join，不许动本地数据").toBeTruthy();
    expect(await db.chapters.where("novelId").equals("srv-9").count()).toBe(1);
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


/**
 * A5（2026-10-15 夜量的那格）：**服务器那行的 `content_hash` 空着，而这台有** ⇒ 同步这一趟顺手补一次。
 *
 * 为什么要这条腿：`HashBackfill` 指认原文件时会给后端打一发 `PATCH /api/novels/:id/hash`；
 * 后端不在的那一发就没了——而那时界面上写的是「下次上传这本时会自己再补一次」，**那是假话**：
 * 同一份字节重新导入会走 `findShelfNovelByHash` 认亲、回执「已经在书架上了…这次没动它」并**压根不再上传**
 * （`useFileParser.ts:123-129`），一本已经上传好的书也没有"下次上传"。
 * 实测后果：后端那一格长期空着 ⇒ **别的设备**从后端拉这本时拿不到指纹 ⇒ 那本在那边落进「没有指纹」栏。
 *
 * 判据就在名单里（`listNovelsWithUserStatus` 带 `contentHash`，`server/database.js:444`）：
 * **服务器空 + 本机有** ⇒ 打一发；**补上即停**（幂等，补上之后那趟不再白打公网）。
 */
describe("A5 补腿：服务器那行没指纹、这台有 ⇒ 同步顺手补一次", () => {
  const HASH = "a".repeat(64);
  const patches = () =>
    apiFetch.mock.calls.filter(([u, i]) => /\/api\/novels\/[^/]+\/hash$/.test(u) && (i as { method?: string })?.method === "PATCH");

  async function seedLocalWithHash(id: string) {
    const db = getUserDB();
    await db.novels.put({ id, title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, contentHash: HASH } as never);
    await db.chapters.bulkPut([CHAPTER(`${id}-ch0`, 0, { novelId: id })] as never);
  }

  it("台架前置：这一趟确实跑过（不然下面那条 0 发是恒真）", async () => {
    await seedLocalWithHash("srv-9");
    serve([{ id: "srv-9", title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, contentHash: null }]);

    await run();

    expect(apiFetch.mock.calls.filter(([u, i]) => (i as { method?: string })?.method !== "POST" && u.startsWith("/api/novels?")).length,
      "这一趟压根没去列名单 ⇒ 下面那条『打了 1 发』量的不是这条腿").toBe(1);
  });

  it("服务器那行没指纹 ⇒ 恰好一发 PATCH，正文带本机那枚指纹", async () => {
    await seedLocalWithHash("srv-9");
    serve([{ id: "srv-9", title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, contentHash: null }]);

    await run();

    expect(patches(), "服务器那行空着、这台有 ⇒ 这一趟要补一次").toHaveLength(1);
    expect(patches()[0][0]).toBe("/api/novels/srv-9/hash");
    expect(JSON.parse(String((patches()[0][1] as { body?: string })?.body ?? "{}"))).toEqual({ contentHash: HASH });
  });

  it("服务器那行已经有指纹 ⇒ 一发都不打（幂等：不许每 30 秒白打公网）", async () => {
    await seedLocalWithHash("srv-9");
    serve([{ id: "srv-9", title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, contentHash: HASH }]);

    await run();

    expect(patches()).toHaveLength(0);
  });

  it("本机那枚不是 64 位十六进制（老行/脏数据）⇒ 也不打：后端只会回 400，打了是白刷", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "srv-9", title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, contentHash: "不是十六进制" } as never);
    await db.chapters.bulkPut([CHAPTER("srv-9-ch0", 0, { novelId: "srv-9" })] as never);
    serve([{ id: "srv-9", title: "老书", fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, joined: true, contentHash: null }]);

    await run();

    expect(patches()).toHaveLength(0);
  });
});

/**
 * H7（2026-10-15 夜制作人拍「可以扩」）：**架上有、服务器上没有** ⇒ 开机那一趟问一次。
 *
 * 三条边界（判据都钉在这三条上）：
 *  ①**分得开两种"服务器上没有"**：从没见过＝刚导入还没传上去 ⇒ **照旧自动补传、不问**（control 臂，C1 那条路不动）；
 *    见过、现在没了 ⇒ 被（管理页）删过 ⇒ 问。少了这枚记号就会误伤前者。
 *  ②**确认** ⇒ 把它补回服务器（书＋章节＋join），书架那行读数清掉。
 *  ③**取消** ⇒ **不补、也不许偷偷补**：那本记成"这台不推它"（`retired-books` 的记号）——
 *    `sync-bridge` 的 `gatherChanges` 按这枚记号过滤 ⇒ 它名下的行不再把整本书当孤儿推回去（H7 那条复活路径）；
 *    而**书架那行读数要留着**（那是用户改主意的唯一入口：点「补上去」＝`clearRetired`＋重传）。
 */
describe("H7｜架上有、服务器上没有 ⇒ 问一次（确认＝补传；取消＝这台不再推它）", () => {
  const HASH = "a".repeat(64);
  const localOnly = async (id: string, title: string) => {
    const db = getUserDB();
    await db.novels.put({ id, title, fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, contentHash: HASH } as never);
    await db.chapters.bulkPut([CHAPTER(`${id}-ch0`, 0, { novelId: id })] as never);
  };
  const posts = () => apiFetch.mock.calls.filter(([u, i]) => u === "/api/novels" && (i as { method?: string })?.method === "POST");
  /** 同一个 hook 实例连打两趟开机（"每页只问一次"要跨调用才看得出来，同 `runTwo` 那套） */
  const runBootTwice = async () => {
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
  };

  it("①控制臂：**从没见过**（刚导入、当时后端不在）⇒ 不弹、照旧自动补传", async () => {
    await localOnly("srv-a", "刚导入的那本");
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => true);

    vi.stubGlobal("confirm", confirmSpy);
    await run();

    expect(confirmSpy, "用户刚做的事，不该再问一遍").not.toHaveBeenCalled();
    expect(posts(), "这一本该走原来那条自动补传").toHaveLength(1);
  });

  it("②见过 + 名单里没有 ⇒ 弹一次；确认 ⇒ 补传（书＋章节＋join）且书架那行读数清掉", async () => {
    await localOnly("srv-b", "被删过的那本");
    markSeen(["srv-b"]);
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => true);

    vi.stubGlobal("confirm", confirmSpy);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });

    expect(confirmSpy, "开机那一趟只问一次").toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0]?.[0] ?? "")).toContain("服务器上已经没有");
    expect(posts()).toHaveLength(1);
    expect(apiFetch.mock.calls.some(([u, i]) => u === "/api/novels/srv-b/join" && (i as { method?: string })?.method === "POST")).toBe(true);
    expect(loadMissingOnServer(), "全补上了，书架那行读数就该没").toEqual([]);
  });

  it("③取消 ⇒ 一发都不补、那本记成'这台不推它'，**而书架那行读数要留着**（用户改主意的唯一入口）", async () => {
    await localOnly("srv-c", "先不补的那本");
    markSeen(["srv-c"]);
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => false);

    vi.stubGlobal("confirm", confirmSpy);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });

    expect(posts(), "点了【取消】还补传＝把用户的决定当耳旁风").toHaveLength(0);
    expect(isRetired("srv-c"), "不记这一笔 ⇒ 它名下的行下一趟又会把整本书当孤儿推回去").toBe(true);
    expect(loadMissingOnServer(), "读数被清掉＝书架那行消失，用户再想补就没入口了").toEqual(["srv-c"]);

    // ⚠ **这三条必须在第二趟也看**——第一趟那本还没退役、账也没被收过，什么都看得出来。
    // 这里曾经只有一条"读数要留着"，而它**过得是错的理由**：第二趟那笔退役账已被
    // "只留服务器仍说 joined 的"那把 prune 抹掉 ⇒ `toAsk == knownMissing` ⇒ 读数被重算回来。
    // 所以那把刀（读数改成只记 `toAsk`）当时不红＝这条判据没牙（坑：判据过得是错的理由）。
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    expect(isRetired("srv-c"), "第二趟那笔账不许被'只留服务器仍说 joined 的'收账抹掉").toBe(true);
    expect(posts(), "账被抹掉 ⇒ 第二趟它就被重新推回后端＝用户那次【取消】被静默盖掉").toHaveLength(0);
    expect(loadMissingOnServer(), "第二趟它已经退役了；读数若只记'还没退役的候选'，这行就没了＝唯一的出口没了").toEqual(["srv-c"]);
  });

  it("④同一个身份连打两趟开机 ⇒ 只弹一次（不许每趟都问）", async () => {
    await localOnly("srv-d", "要被问第二次的那本");
    markSeen(["srv-d"]);
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => false);

    vi.stubGlobal("confirm", confirmSpy);
    await runBootTwice();

    expect(confirmSpy, "第二趟还问＝每次开机都拿同一句话烦人").toHaveBeenCalledTimes(1);
  });

  it("⑤跨身份：换一位之后那位自己的账说了算（第一位的'问过'不替第二位关掉）", async () => {
    await localOnly("srv-e", "第二位的书");
    markSeen(["srv-e"]);
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => false);

    vi.stubGlobal("confirm", confirmSpy);
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    localStorage.setItem("sync-username", "另一位");
    markSeen(["srv-e"]);          // 第二位自己的账里也有它（同一个 novelId）
    serve([]);
    await act(async () => { await result.current.syncJoinedNovels({ bootTrip: true }); });

    expect(confirmSpy, "第一位的'问过'不许替第二位关掉（`askedMissing` 按身份记）").toHaveBeenCalledTimes(2);
  });
});

/**
 * R4-5 那一刀的**另一半**（坑 274 点名过）：`isRetired` 原来只挂在搬书那一圈（下载），
 * 而同一趟里"服务器说这本没 join、本机还有 ⇒ 恢复 join"那条腿**不查它**。
 *
 * 语义：【取消】＝「**这台**不要它了」——而"本机还有这一行"在退过之后只可能来自**用户自己明确弄回来**
 * （重新导入 / 从云端取回 / 按书架上那颗「补上去」），那三条路都会先 `clearRetired`。
 * 所以记号还在＝这不是用户的决定 ⇒ 同步那一趟不许替这个账号把它**恢复 join**
 * （不然用户那次【取消】就被静默盖掉了，与 H7 那条真 bug 同族）。
 */
describe("这台退过它 ⇒ 也不许替它恢复 join（R4-5 的另一半）", () => {
  const localRow = (id: string, title: string) => ({ id, title, fileName: "f.txt", fileFormat: "txt", totalChars: 60, createdAt: 1 });
  const joinPosts = () =>
    (apiFetch.mock.calls as unknown as Array<[string, { method?: string } | undefined]>)
      .filter(([u, i]) => /\/join$/.test(u) && i?.method === "POST")
      .map(([u]) => u);

  it("④ 服务器说没 join、本机有、而这台退过它 ⇒ 一发 join 都不许出", async () => {
    const db = getUserDB();
    await db.novels.put(localRow("srv-40", "退过的那本") as never);
    markRetired("srv-40");
    serve([{ ...localRow("srv-40", "退过的那本"), chapterCount: 1, joined: false }]);

    await run();

    expect(joinPosts(), "退过的那本被恢复 join＝用户那次【取消】被静默盖掉").toHaveLength(0);
    expect(await db.novels.get("srv-40"), "这一刀只挡 join，本机那一行照旧留着").toBeTruthy();
  });

  it("⑤ 对照臂：没退过的那本照旧恢复 join（不许把这一格写成「不同步了」）", async () => {
    const db = getUserDB();
    await db.novels.put(localRow("srv-41", "没退过的那本") as never);
    serve([{ ...localRow("srv-41", "没退过的那本"), chapterCount: 1, joined: false }]);

    await run();

    expect(joinPosts(), "没退过的那本不许不恢复（那会把 join 这条自愈腿打死）").toEqual(["/api/novels/srv-41/join"]);
  });
});

/**
 * H7 的**第四格**：问与推的**先后**（2026-12-01 真浏览器实测补的判据）。
 *
 * 上面那一组 H7 都是**直接**调 `syncJoinedNovels({ bootTrip: true })`——所以"取消不补"一直绿着，
 * 而真浏览器上仍然是「问完书又回去了」。根因不在那一组里：真机上"问"是通过
 * `startSync → syncOnce({force}) → 趟内 apply → applySyncData → syncJoinedNovels()` 到的，
 * 而旧代码在 apply 里恒**不带** `bootTrip`（不问、直接补传），整趟结束之后才由 `.then` 去问
 * ⇒ 读数 `POST@513ms → 问@515ms → join@520ms`，用户点【取消】时那一发早已上路。
 *
 * 这两条判据钉的正是"链子有没有接上"：
 *  ⑥ `startSync` 必须把 `bootTrip: true` 交给 `syncOnce`（不然 apply 里那一发又是不问的）；
 *  ⑦ 趟内 apply 收到 `bootTrip: true` ⇒ **先问、取消后一发不推**；收到空 meta（定时器那一趟）
 *     ⇒ 照旧不问、直接补传（那条口径不许被这次收窄掉）。
 */
describe("H7｜开机趟的『问』必须发生在补传之前", () => {
  const HASH = "b".repeat(64);
  const localOnly = async (id: string, title: string) => {
    const db = getUserDB();
    await db.novels.put({ id, title, fileName: "x.txt", fileFormat: "txt", totalChars: 60, chapterCount: 1, createdAt: 1, contentHash: HASH } as never);
    await db.chapters.bulkPut([CHAPTER(`${id}-ch0`, 0, { novelId: id })] as never);
  };
  const posts = () => apiFetch.mock.calls.filter(([u, i]) => u === "/api/novels" && (i as { method?: string })?.method === "POST");

  it("⑥ startSync 把 bootTrip 交给 syncOnce（否则趟内 apply 又是不问的那一发）", async () => {
    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    const once = vi.spyOn(syncClient, "syncOnce").mockResolvedValue(true);

    result.current.startSync();
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    // ⚠ 只钉这一条：`startSync` 是 `setTimeout(…, 0)` 里发的，所以等一拍再看。
    // 趟后那发 `syncJoinedNovels({bootTrip:true})` 是**闭包捕获**的，spy 对象上的那只同名方法
    // 拦不到它（第一版就这么假红过一次）——它的行为由上面 ⑦ 与 H7 ①②③ 那组管。
    expect(once, "开机那一趟必须带 bootTrip，否则问永远排在推之后").toHaveBeenCalledWith(expect.objectContaining({ force: true, bootTrip: true }));
    once.mockRestore();
  });

  it("⑦ 趟内 apply 带 bootTrip ⇒ 先问、取消后一发不推；空 meta（定时器那一趟）⇒ 不问、照旧补传", async () => {
    await localOnly("srv-h7-1", "被管理页删过的那本");
    markSeen(["srv-h7-1"]);
    const order: string[] = [];
    const confirmSpy = vi.fn<(msg?: string) => boolean>(() => { order.push("ask"); return false; });
    vi.stubGlobal("confirm", confirmSpy);

    const { result } = renderHook(() => useSyncOrchestration({ onSyncReady: vi.fn(), setLocalUsers: vi.fn() }));
    // 抓到 prepareSync 注册进 syncClient 的那只 applyData —— 真机上趟内的 apply 走的就是它
    const startSpy = vi.spyOn(syncClient, "start");
    result.current.prepareSync();
    const applyData = startSpy.mock.calls[0]?.[0]?.applyData as (d: unknown, meta?: { bootTrip?: boolean }) => Promise<void>;
    expect(applyData, "prepareSync 必须把 applyData 交给 sync-client").toBeTypeOf("function");

    serve([]);
    await act(async () => { await applyData({}, { bootTrip: true }); });
    expect(order, "开机趟：问要在推之前，且取消之后不许再推").toEqual(["ask"]);
    expect(posts(), "点了【取消】还补传＝把用户的决定当耳旁风").toHaveLength(0);
    expect(isRetired("srv-h7-1")).toBe(true);

    // 反向臂：定时器那一趟（空 meta）不许问，也不许被这次收窄掉补传
    await act(async () => { await applyData({}); });
    expect(confirmSpy, "定时器那一趟不该拿同一句话烦人").toHaveBeenCalledTimes(1);
    startSpy.mockRestore();
  });
});
