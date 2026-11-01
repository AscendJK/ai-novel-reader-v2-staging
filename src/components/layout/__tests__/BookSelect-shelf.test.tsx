import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { BookSelect } from "../BookSelect";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { useBuildStore } from "@/stores/build-store";
import { loadAllNovelMeta, deleteNovel } from "@/db/repositories";
import { apiFetch } from "@/lib/api-client";
import { ensureModelReady } from "@/rag/model-loader";
import { buildAndPollRAGIndex, downloadAndCacheIndex } from "@/rag/build-index";
import { enqueuePendingLeave, clearPendingLeave } from "@/sync/pending-leave";
import { markRetired, isRetired } from "@/sync/retired-books";
import { setMissingOnServer, loadMissingOnServer } from "@/sync/server-missing";
import type { NovelMeta } from "@/parsers/types";

/**
 * `BookSelect` 里那些**只在组件内部发生**的语义。
 *
 * 浏览器那一档（`e2e/specs/b2-shelf.spec.ts`）钉的是"用户看得见的那一半"：卡片在不在、
 * 按钮能不能点、点完服务器收到几发。它有三件事天生做不到，全在这里补：
 *  1. 读库失败那一条分支（jsdom 里能让 `loadAllNovelMeta` 直接抛，真浏览器没有合法的注入点）；
 *  2. 构建状态轮询往 `build-store` 里映射的那四个分支（服务端回一样状态时浏览器层看不出区别）；
 *  3. 索引"下载→被驱逐→不许再自动下回来"那圈防抖（时间尺度在毫秒，e2e 拿不到）。
 *
 * 桩一律照真接口的形状给：`apiFetch` 回的是 `{ok, json()}` 而不是裸对象，
 * `broadcast.onDataChanged` 回的是 unsubscribe 函数——桩替被测代码把故障补好，
 * 变异就演不出来（这条踩过两次，见记忆里"桩不忠实"那一族）。
 */

const USER = "unit-shelf-user";
const ENGINE = "Xenova/bge-small-zh-v1.5";

function meta(over: Partial<NovelMeta> & { id: string; title: string }): NovelMeta {
  return {
    author: "",
    fileName: `${over.id}.txt`,
    fileFormat: "txt",
    totalChars: 120,
    chapterCount: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_001,
    ...over,
  } as NovelMeta;
}

// —— 接缝桩（全部 vi.hoisted 共享，好在每个用例里换剧本）
const { dataChangedCb, evictionCb } = vi.hoisted(() => ({
  dataChangedCb: { current: null as null | (() => void) },
  evictionCb: { current: null as null | ((e: { id: string }[]) => void) },
}));
const dbSpies = vi.hoisted(() => ({
  novelPut: vi.fn(),
  chapterPut: vi.fn(),
  bodyPut: vi.fn(),
}));
/**
 * 书架统计那一趟读的是 `ragCache`（2026-10-17 性能审查甲2 从 `toArray()` 改成 `each` 逐条游标，
 * 因为每行都带着向量字节，整表读＝大书库导入/删除时的主线程长任务＋内存尖峰）。
 * 原来这四只桩只给 `toArray`——**旧形状还挂在桩上，改回去反而没人红**。现在两枚都给，
 * 判据钉"只用 `each`、一次都不许 `toArray`"。
 */
const ragSpies = vi.hoisted(() => ({
  each: vi.fn(async (cb?: (entry: Record<string, unknown>) => void) => { void cb; }),
  toArray: vi.fn(async () => [] as Record<string, unknown>[]),
  rows: [] as Record<string, unknown>[],
}));
const reupload = vi.hoisted(() => vi.fn());

vi.mock("@/db/repositories", () => ({
  loadAllNovelMeta: vi.fn().mockResolvedValue([]),
  deleteNovel: vi.fn().mockResolvedValue(true),
  loadNovel: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/db/database", () => ({
  sharedDB: { ragCache: { each: ragSpies.each, toArray: ragSpies.toArray } },
  getUserDB: () => {
    // `transaction(mode, ...tables, fn)`：表是变长的（A5 之后"加入书架"那一趟多带 `chapterBodies`），
    // 按位置取第 4 个参数会把回调绑错——桩必须自己认"最后一个才是正文"。
    const db = {
      novels: { put: dbSpies.novelPut },
      chapters: { put: dbSpies.chapterPut },
      chapterBodies: { put: dbSpies.bodyPut },
      transaction: (mode: string, ...rest: unknown[]) => {
        void mode;
        const fn = rest[rest.length - 1] as () => Promise<void>;
        return fn();
      },
    };
    return db;
  },
}));
vi.mock("@/sync/reupload-novel", () => ({ reuploadNovelToServer: reupload }));

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

vi.mock("@/lib/broadcast", () => ({
  broadcast: {
    onDataChanged: (cb: () => void) => {
      dataChangedCb.current = cb;
      return () => { dataChangedCb.current = null; };
    },
    send: vi.fn(),
    // auth.ts 模块作用域会订阅 cloud-identity-changed（第八轮 P2）——桩要备着 on
    on: () => () => {},
  },
}));

vi.mock("@/rag/model-loader", () => ({ ensureModelReady: vi.fn().mockResolvedValue(true) }));
vi.mock("@/rag/engines", () => ({
  resolveModelKey: () => "Xenova/bge-small-zh-v1.5",
  getEngineDisplayName: (e: string) => e,
}));
vi.mock("@/rag/build-index", () => ({
  buildAndPollRAGIndex: vi.fn().mockResolvedValue(undefined),
  downloadAndCacheIndex: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/rag/rag-cache-utils", () => ({
  onCacheEviction: (cb: (e: { id: string }[]) => void) => {
    evictionCb.current = cb;
    return () => { evictionCb.current = null; };
  },
}));
vi.mock("@/sync/pending-leave", () => ({
  enqueuePendingLeave: vi.fn(),
  clearPendingLeave: vi.fn(),
  markCloudDelivered: vi.fn(),
}));
vi.mock("@/hooks/useFileParser", () => ({
  useFileParser: () => ({
    parseFile: vi.fn().mockResolvedValue(null),
    isParsing: false,
    progress: 0,
    warning: undefined,
  }),
}));
vi.mock("@/components/common/NovelBuildWindow", () => ({
  NovelBuildWindow: () => null,
}));

/** 轮询要读到的那一发：`/api/rag/statuses/all` 回 `{ok:true, json()}`。 */
function stubStatuses(statuses: Record<string, Record<string, unknown>>) {
  vi.mocked(apiFetch).mockImplementation(async () =>
    ({ ok: true, status: 200, json: async () => statuses }) as unknown as Response);
}

function freshRows(rows: NovelMeta[]) {
  // 每次返回**新数组**：`mockResolvedValue(同一引用)` 会让 `setSavedNovels` 认成"状态没变"，
  // 于是轮询那条 effect 根本不再重跑——桩把自己的故障补好了，判据就成了空判。
  vi.mocked(loadAllNovelMeta).mockImplementation(async () => rows.map((r) => ({ ...r })));
}

async function rerunShelf() {
  // 借 `data-changed` 那一身重读一次：这是组件自己那条重读路，不重新挂载。
  // 必须等"调用次数真的加一"：首帧已经打过一次，拿 `toHaveBeenCalled()` 当地球人是空等。
  await waitFor(() => expect(dataChangedCb.current).not.toBeNull());
  const before = vi.mocked(loadAllNovelMeta).mock.calls.length;
  dataChangedCb.current!();
  await waitFor(() => expect(vi.mocked(loadAllNovelMeta).mock.calls.length).toBeGreaterThan(before));
  await new Promise((r) => setTimeout(r, 10));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-token", "unit-token");
  useNovelStore.setState({ currentNovel: null, novels: [], readingPositions: {} });
  useUIStore.setState({ offlineMode: false });
  useRAGStore.setState({ engine: ENGINE, cachedKeys: new Set(), lruKeys: new Set() });
  useBuildStore.setState({ builds: new Map() });
  vi.mocked(loadAllNovelMeta).mockReset().mockResolvedValue([]);
  vi.mocked(deleteNovel).mockClear();
  // 待办账那两只也要逐条清干净：上一支用例打过一次，漏清会把"这一支压根没记账"读成"记了"
  vi.mocked(enqueuePendingLeave).mockReset();
  vi.mocked(clearPendingLeave).mockReset();
  vi.mocked(ensureModelReady).mockReset().mockResolvedValue(true);
  const dlResult = { cacheKey: `n1-${ENGINE}`, chunkCount: 3, dim: 512 };
  vi.mocked(buildAndPollRAGIndex).mockReset().mockResolvedValue(dlResult);
  vi.mocked(downloadAndCacheIndex).mockReset().mockResolvedValue(dlResult);
  vi.mocked(apiFetch).mockReset();
  dbSpies.novelPut.mockReset().mockResolvedValue(undefined);
  dbSpies.chapterPut.mockReset().mockResolvedValue(undefined);
  dbSpies.bodyPut.mockReset().mockResolvedValue(undefined);
  // 游标桩要真把每一行喂给回调（不喂＝产品里那段逐条统计压根没跑，判据成空判）
  ragSpies.rows = [];
  ragSpies.each.mockReset().mockImplementation(async (cb?: (e: Record<string, unknown>) => void) => {
    for (const r of ragSpies.rows) await cb?.(r);
  });
  ragSpies.toArray.mockReset().mockResolvedValue([]);
  reupload.mockReset().mockResolvedValue({ ok: true, hashDropped: false });
  stubStatuses({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BookSelect：书架那一列从哪来", () => {
  it("没登录就不去读库——空书架和「读失败」不能长得一样", async () => {
    localStorage.removeItem("sync-username");
    render(<BookSelect />);
    await new Promise((r) => setTimeout(r, 20));
    expect(loadAllNovelMeta).not.toHaveBeenCalled();
  });

  it("读库失败停在旧列表上：不许把书架刷成空", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValueOnce([
      meta({ id: "n1", title: "洛阳旧事", fileName: "luoyang.txt" }),
    ]);
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");

    vi.mocked(loadAllNovelMeta).mockRejectedValueOnce(new Error("IDB 炸了"));
    await rerunShelf();
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByText("《洛阳旧事》")).toBeInTheDocument();
  });

  it("排序按「最后一次打开」，最近读过的排最前", async () => {
    localStorage.setItem(
      `novel-reader-last-opened:${USER}`,
      JSON.stringify({ n1: 100, n2: 900 }),
    );
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      meta({ id: "n1", title: "先建的" }),
      meta({ id: "n2", title: "后读的" }),
    ]);
    render(<BookSelect />);
    await screen.findByText("《后读的》");

    const cards = screen.getAllByText(/^《/).map((el) => el.textContent);
    expect(cards.slice(0, 2)).toEqual(["《后读的》", "《先建的》"]);
  });

  it("搜索框按书名/作者/文件名三个字段都算命中，计数跟着过滤走", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      meta({ id: "n1", title: "内部题名", author: "佚名", fileName: "外来档案.epub", fileFormat: "epub" }),
      meta({ id: "n2", title: "洛阳旧事" }),
    ]);
    render(<BookSelect />);
    await screen.findByText("《内部题名》");

    const box = document.querySelector("#bookshelf-search") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "外来档案" } });
    expect(screen.getByText("《内部题名》")).toBeInTheDocument();
    expect(screen.queryByText("《洛阳旧事》")).toBeNull();
    expect(screen.getByRole("heading", { name: /我的书架/ }).textContent).toContain("1/2");

    fireEvent.change(box, { target: { value: "佚名" } });
    expect(screen.getByText("《内部题名》")).toBeInTheDocument();
  });
});

describe("BookSelect：构建状态那一圈", () => {
  it("模型没下来也要「看得见地失败」——条目必须在门之前就建起来", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    vi.mocked(ensureModelReady).mockResolvedValue(false);
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");

    fireEvent.click(screen.getByRole("button", { name: "构建" }));

    await waitFor(() => {
      const entry = useBuildStore.getState().getBuildStatus("n1", ENGINE);
      expect(entry?.status).toBe("error");
      // 原因不能丢：只有"失败"两个字，用户不知道该不该再点一次
      expect(entry?.error).toContain("稍后再点一次构建");
    });
    expect(buildAndPollRAGIndex).not.toHaveBeenCalled();
  });

  /**
   * 真后端上限流那一发是 `ensureModelReady` **自己抛**（`/api/rag/model-proxy` 挂着
   * rateLimit(10)/分钟，实测用户那次取模型会被掐成 429 → fetch 抛错），不是老老实实回 false。
   * 这条单独钉是因为"条目在门之前就建好"这条契约**只有抛出去才量得出来**：
   * 回 false 的话门后面那句 `startBuild` 也来得及建条目，界面照样有失败——变异演不出来。
   */
  it("取模型那一发直接抛（服务端限流）时，卡片仍然要留下失败条目而不是「点了没反应」", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    vi.mocked(ensureModelReady).mockRejectedValue(new Error("429 Too Many Requests"));
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");

    fireEvent.click(screen.getByRole("button", { name: "构建" }));

    await waitFor(() => {
      const entry = useBuildStore.getState().getBuildStatus("n1", ENGINE);
      expect(entry, "条目必须已经在 store 里，failBuild 只改已有条目（build-store.ts 那句 if (existing)）").toBeDefined();
      expect(entry?.status).toBe("error");
      expect(entry?.error).toContain("429");
    });
  });

  it("轮询把服务端四种状态映射进 build-store：进行中推进度、ready 收尾、error 带原因", async () => {
    freshRows([meta({ id: "n1", title: "洛阳旧事" })]);
    stubStatuses({ n1: { [ENGINE]: { status: "building", current: 2, total: 5, message: "编码中" } } });
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    await waitFor(() => {
      const e = useBuildStore.getState().getBuildStatus("n1", ENGINE);
      expect(e?.status).toBe("building");
      expect(e?.current).toBe(2);
      expect(e?.total).toBe(5);
    });

    // 第二轮才是"进度会往前推"那一眼：第一轮走的是"条目还没有"那一支（startBuild + 进度），
    // 只测第一轮的话，"已有条目不再搬进度"这种坏法演不出来（第一版就是这么漏的）。
    stubStatuses({ n1: { [ENGINE]: { status: "building", current: 4, total: 5, message: "编码中" } } });
    await rerunShelf();
    await waitFor(() => expect(useBuildStore.getState().getBuildStatus("n1", ENGINE)?.current).toBe(4));

    stubStatuses({ n1: { [ENGINE]: { status: "ready" } } });
    await rerunShelf();
    // `finishBuild` 是把条目转成 done（3 秒后才关窗口），不是把条目抹掉——
    // 判"还挂着构建中"就够了，别去判"消失"（那是 cleanup 的时限，不在这条契约上）
    await waitFor(() => expect(useBuildStore.getState().getBuildStatus("n1", ENGINE)?.status).toBe("done"));

    stubStatuses({ n1: { [ENGINE]: { status: "error", error: "白名单里没有这只模型" } } });
    await rerunShelf();
    await waitFor(() => {
      const e = useBuildStore.getState().getBuildStatus("n1", ENGINE);
      expect(e?.status).toBe("error");
      expect(e?.error).toContain("白名单");
    });
  });

  it("没有 token 时一轮轮询都不发（离线门那半在 e2e B15 里钉）", async () => {
    localStorage.removeItem("sync-token");
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    await new Promise((r) => setTimeout(r, 20));
    expect(
      vi.mocked(apiFetch).mock.calls.filter((c) => String(c[0]).includes("statuses/all")),
    ).toEqual([]);
  });

  it("服务端 ready 而本地没缓存就自动下索引；被驱逐过的那本不许再自动下回来", async () => {
    freshRows([meta({ id: "n1", title: "洛阳旧事" })]);
    stubStatuses({ n1: { [ENGINE]: { status: "ready" } } });
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    await waitFor(() => expect(downloadAndCacheIndex).toHaveBeenCalledTimes(1));

    // 驱逐通知进来之后，同一份 ready 再走一轮 effect 也不许重下（否则 下载→驱逐→下载 来回抖）
    evictionCb.current!([{ id: `n1-${ENGINE}` }]);
    await rerunShelf();
    await new Promise((r) => setTimeout(r, 30));
    expect(downloadAndCacheIndex).toHaveBeenCalledTimes(1);
  });

  // 第八轮 P2 收尾：设置里清空缓存后，腿几秒内把整份索引原样下回来＝用户的显式操作
  // 被静默撤销。清过的书（rag-no-auto-download 记名）不许再被自动下载；
  // 解禁走显式动作（书架点构建／重传重导），对照臂保证「解了名腿照常工作」。
  it("用户清过的书不再被自动下载；书架点构建解禁后恢复", async () => {
    const { markNoAutoDownload, clearNoAutoDownload } = await import("@/rag/rag-no-auto-download");
    freshRows([meta({ id: "n1", title: "洛阳旧事" })]);
    stubStatuses({ n1: { [ENGINE]: { status: "ready" } } });
    markNoAutoDownload(["n1"]);
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    await new Promise((r) => setTimeout(r, 60));
    expect(downloadAndCacheIndex, "清过的书不许被腿自动下回来").not.toHaveBeenCalled();

    // 解禁＝显式要这本的索引：书架上点构建（handleBuild 摘记名）
    clearNoAutoDownload("n1");
    await rerunShelf();
    await waitFor(() => expect(downloadAndCacheIndex, "解了名之后腿要照常工作（对照臂）").toHaveBeenCalledTimes(1));
  });

  it("书架上发起构建＝显式要索引：handleBuild 摘记名，构建完腿把成品取回来", async () => {
    freshRows([meta({ id: "n1", title: "洛阳旧事" })]);
    stubStatuses({ n1: { [ENGINE]: { status: "ready" } } });
    const nodl = await import("@/rag/rag-no-auto-download");
    nodl.markNoAutoDownload(["n1"]);
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    await new Promise((r) => setTimeout(r, 40));
    expect(downloadAndCacheIndex).not.toHaveBeenCalled();

    // 构建/重试按钮只在「未构建」态渲染：先把状态 stub 回未构建，点掉再 stub 回 ready
    stubStatuses({});
    await rerunShelf();
    fireEvent.click(screen.getByRole("button", { name: "构建" }));
    await waitFor(() => expect(vi.mocked(buildAndPollRAGIndex)).toHaveBeenCalled());
    stubStatuses({ n1: { [ENGINE]: { status: "ready" } } });
    await rerunShelf();
    await waitFor(() => expect(vi.mocked(downloadAndCacheIndex).mock.calls.length, "构建是显式要索引——记名要被摘掉，腿把成品取回来（stub 下载不落缓存，腿每轮都会再取，判至少一次）").toBeGreaterThanOrEqual(1));
  });
});

describe("BookSelect：删除与 join 那两步", () => {
  it("leave 先记账再发；404 也算送达，不许留着队列反复补发", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    const order: string[] = [];
    vi.mocked(enqueuePendingLeave).mockImplementation(() => { order.push("enqueue"); });
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      // 只记 leave 那一发：组件挂载时构建状态轮询也要打 apiFetch，全记会串成本地顺序
      if (String(url).includes("/leave")) order.push("leave");
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    });
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");

    const asked = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deleteNovel).toHaveBeenCalledWith("n1"));
    await new Promise((r) => setTimeout(r, 20));

    // ㊁ 那句确认框的实话（制作人 2026-10-12 午「我接受你的全部建议」）：原文留着、正文能取回来，
    // 而**删除那一刻**这本名下云上那五样就替整个账号摘掉了——取回来的是一本干净的正文，那五样回不来。
    // （旧那句「取回的那一刻才摘」讲的是丙那一记，㊁ 把摘格的手搬回删除那一刻；
    //  再旧的「笔记、摘要、地图、图谱取不回来」讲的是"删除章挡住下云"那一套，㊀-A 之后已经没有删除章了。）
    expect(String(asked.mock.calls[0][0])).toContain("把正文取回来");
    expect(String(asked.mock.calls[0][0])).toContain("云端它名下的阅读进度／笔记／摘要／地图／图谱也会同时清空");
    expect(String(asked.mock.calls[0][0]), "㊁：那一句是替整个账号说的，不是只说这一台").toContain("向你的整个账号生效");
    expect(String(asked.mock.calls[0][0])).toContain("无法恢复");
    // 批次 11（话术跟上 ㊁ 的实测形状）：那句还得说清**射程到哪几台**——同一账号别台推上云的那几格一起摘，
    // 而那几台本机的副本不动、只是那本不再自动搬回去。少这一句，读者会以为"摘的只有这台看得见的那五格"。
    expect(String(asked.mock.calls[0][0])).toContain("此操作对整个账号生效");
    expect(String(asked.mock.calls[0][0])).toContain("不会再自动出现在那些设备");

    expect(order, "记账必须发生在请求之前，否则这一发压根没送达就没人知道").toEqual(["enqueue", "leave"]);
    // ㊁ 那本账一行两位：这一本没记内容指纹（旧版那一扇门导的形状）⇒ 云上那半句**不许编一个 key 去打**，
    // 传空串进去 = 那一位直接算说完（`cloud-retreat.test.ts` 判据 R7D 那条"空指纹直接划掉"是同一件事的另一头）
    expect(enqueuePendingLeave).toHaveBeenCalledWith("n1", "");
    expect(clearPendingLeave).toHaveBeenCalledWith("n1");
  });

  /**
   * 审查 R2-1（10-13 第二轮代码审查）：本机那份**没删掉**时不许假装删掉。
   * 旧形状：`deleteNovel` 把异常吞掉、调用方不看成败 ⇒ 卡片照样消失、回执照样说摘了几格，
   * 而库里那 7 张表的行一条没少（刷新后又回来，用户还以为数据没了）。
   */
  it("本机那份没删掉（事务失败）⇒ 卡片不许消失，而且要给一句实话", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    vi.mocked(deleteNovel).mockResolvedValue(false); // 新契约：false＝本机那行没删掉
    const urls: string[] = [];
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      urls.push(String(url));
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    });
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deleteNovel).toHaveBeenCalledWith("n1"));
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.queryByText("《洛阳旧事》"), "本机那行还在，卡片就不许消失").not.toBeNull();
    const notice = document.querySelector("[data-notice]")?.textContent ?? "";
    expect(notice, "没删掉就要说没删掉，不许沉默、也不许说摘了几格").toContain("没删掉");
    // R3-7：本机这一份都没删掉＝这趟不算数，**对账号说话的两件事一件都不许发出去**。
    // 旧形状里这两步排在上面那道 return 之前：用户看到"还在书架上"，而后端名单已经划掉、
    // 待办账也留了行，下一趟同步照着账把云上那五格摘掉——中止不是中止。
    expect(urls.some((u) => u.includes("/leave")), "本机没删掉却替账号把后端名单划掉了").toBe(false);
    expect(enqueuePendingLeave, "本机没删掉却留下了待办账").not.toHaveBeenCalled();
  });

  it("确认框点取消 ⇒ 本机不删、后端不划、云上不发、卡片还在", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([meta({ id: "n1", title: "洛阳旧事" })]);
    const urls: string[] = [];
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      urls.push(String(url));
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    });
    render(<BookSelect />);
    await screen.findByText("《洛阳旧事》");

    const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByTitle("删除此书"));
    await new Promise((r) => setTimeout(r, 30));

    expect(asked).toHaveBeenCalledTimes(1);
    expect(deleteNovel, "取消＝什么都不做，不许先删了再问").not.toHaveBeenCalled();
    expect(urls.some((u) => u.includes("/leave")), "取消后后端名单不许被划掉").toBe(false);
    expect(enqueuePendingLeave, "取消后不许留待办账").not.toHaveBeenCalled();
    expect(screen.queryByText("《洛阳旧事》"), "取消后卡片必须还在").not.toBeNull();
  });

  it("章节没取回来就不许把书挂上书架（半截 join 比不响应更糟）", async () => {
    render(<BookSelect />);
    await screen.findByRole("button", { name: "从文件夹导入" });

    vi.mocked(apiFetch).mockImplementation(async (url) => {
      const u = String(url);
      if (/\/api\/novels(\?|$)/.test(u)) {
        return { ok: true, status: 200, json: async () => [
          meta({ id: "srv-1", title: "云端旧事" }),
        ] } as unknown as Response;
      }
      return { ok: false, status: 500, json: async () => ({ error: "炸了" }) } as unknown as Response;
    });

    fireEvent.click(screen.getByRole("button", { name: "扫描书库" }));
    await screen.findByText("《云端旧事》");
    fireEvent.click(screen.getByRole("button", { name: "加入书架" }));
    await new Promise((r) => setTimeout(r, 30));

    // 取章节失败：这一本**不许**长出书架卡片。书库那一行仍然挂着《云端旧事》是
    // 对的（它本来就在服务器上），所以判据要落在"书架仍是空的"那一面。
    expect(screen.getByText("书架上还没有书，上传第一本小说吧")).toBeInTheDocument();
    expect(useNovelStore.getState().novels).toEqual([]);
    // R6E-1：失败必须看得见——按钮弹回去了，屏上还得有一句红字，
    // 否则用户只知道"点了没反应"（同 handleBuild 的"看得见的失败"口径）。
    expect(screen.getByText(/没能加入书架/)).toBeInTheDocument();
  });

  it("R6E-1：扫描书库连不上服务器 ⇒ 有看得见的红字，不是无声返回", async () => {
    render(<BookSelect />);
    await screen.findByRole("button", { name: "从文件夹导入" });
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (/\/api\/novels(\?|$)/.test(String(url))) throw new Error("服务器不在");
      return { ok: true, status: 200, json: async () => [] } as unknown as Response;
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描书库" }));
    await waitFor(() => expect(screen.getByText(/没能读到服务器书库/)).toBeInTheDocument());
  });

  it("R6E-1：点书卡开书失败（loadNovel 返回 null）⇒ 有看得见的红字，不开书也不静默", async () => {
    vi.mocked(apiFetch).mockImplementation(async () => ({ ok: true, status: 200, json: async () => [] } as unknown as Response));
    // 书架列表来自 loadAllNovelMeta（且要登录着）：给它一本真会渲染出来的书
    localStorage.setItem("sync-username", "shelf-user");
    vi.mocked(loadAllNovelMeta).mockResolvedValue([{
      id: "bk-1", title: "打不开的书", author: "谁", fileName: "a.txt", fileFormat: "txt",
      totalChars: 1, chapterCount: 0, createdAt: 1, updatedAt: 1,
    } as never]);
    useNovelStore.setState({
      currentNovel: null,
      novels: [{
        id: "bk-1", title: "打不开的书", author: "谁", fileName: "a.txt", fileFormat: "txt",
        totalChars: 1, chapterCount: 0, chapters: [], createdAt: 1, updatedAt: 1,
      } as never],
      readingPositions: {},
    });
    render(<BookSelect />);
    await screen.findByText("《打不开的书》");
    fireEvent.click(screen.getByText("《打不开的书》"));
    await waitFor(() => expect(screen.getByText(/这本书打不开/)).toBeInTheDocument());
    expect(useNovelStore.getState().currentNovel, "失败时不许把半截书塞进阅读器").toBeNull();
  });

  it("加入书架成功 ⇒ 书与章节落库、发 join、上屏", async () => {
    const chapters = [
      { id: "srv-1-ch0", novelId: "srv-1", index: 0, title: "第一章", content: "正文一", startOffset: 0, endOffset: 3 },
      { id: "srv-1-ch1", novelId: "srv-1", index: 1, title: "第二章", content: "正文二", startOffset: 0, endOffset: 3 },
    ];
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      const u = String(url);
      if (/\/api\/novels(\?|$)/.test(u)) {
        return {
          ok: true, status: 200,
          json: async () => [{
            id: "srv-1", title: "云端旧事", fileName: "s.txt", fileFormat: "txt",
            totalChars: 10, chapterCount: 2, createdAt: 1, updatedAt: 1, joined: false,
            // 服务器列表本来就下发指纹（database.js 列表白名单里有它）——join 腿必须把它带上
            contentHash: "a".repeat(64),
          }],
        } as unknown as Response;
      }
      if (u.includes("/chapters")) return { ok: true, status: 200, json: async () => chapters } as unknown as Response;
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    render(<BookSelect />);
    await screen.findByRole("button", { name: "从文件夹导入" });
    fireEvent.click(screen.getByRole("button", { name: "扫描书库" }));
    await screen.findByText("《云端旧事》");
    fireEvent.click(screen.getByRole("button", { name: "加入书架" }));

    await waitFor(() => expect(dbSpies.chapterPut).toHaveBeenCalledTimes(2));
    // R6A-2：join 腿落库必须带 contentHash——少了它，这本书的五格（进度/笔记/摘要/地图/图谱）
    // 在云腿全部按 no_hash 静默跳过、拉取全进 orphan，界面上一个字都不说。
    expect(dbSpies.novelPut).toHaveBeenCalledWith(expect.objectContaining({
      id: "srv-1", title: "云端旧事", contentHash: "a".repeat(64),
    }));
    // A5：目录行与正文两张表——正文必须落到 `chapterBodies`，且**不许**再塞回目录行。
    // 只查"bodyPut 被打了两次"没有牙：把正文顺手写回目录行的修法一样能过，而那正是这一版要根除的形状。
    await waitFor(() => expect(dbSpies.bodyPut).toHaveBeenCalledTimes(2));
    expect(dbSpies.bodyPut.mock.calls.map((c) => c[0])).toEqual([
      { id: "srv-1-ch0", novelId: "srv-1", content: "正文一" },
      { id: "srv-1-ch1", novelId: "srv-1", content: "正文二" },
    ]);
    for (const [row] of dbSpies.chapterPut.mock.calls) {
      expect("content" in (row as object), `${String((row as { id: string }).id)} 那一行不许带正文`).toBe(false);
    }
    await waitFor(() => expect(
      vi.mocked(apiFetch).mock.calls.some(([u]) => String(u).includes("/api/novels/srv-1/join")),
    ).toBe(true));
    expect(useNovelStore.getState().novels.some((n) => n.id === "srv-1"), "成功之后要上屏").toBe(true);
  }, 20000);

  it("H7「补上传」⇒ 清掉退役记号并重传；按完读数为空、回执报本数", async () => {
    markRetired("book-x");
    setMissingOnServer(["book-x"]);
    reupload.mockResolvedValue({ ok: true, hashDropped: false });

    render(<BookSelect />);
    const btn = await screen.findByRole("button", { name: "补上传" });
    fireEvent.click(btn);

    await waitFor(() => expect(reupload).toHaveBeenCalledWith("book-x"));
    await waitFor(() => expect(loadMissingOnServer()).toEqual([]));
    expect(isRetired("book-x"), "点了补上传＝这台改主意了，退役记号必须作废").toBe(false);
    const notice = document.querySelector("[data-notice]")?.textContent ?? "";
    expect(notice).toContain("已将 1 本重新上传到服务器");
  }, 20000);
});

/**
 * iOS 上那颗「从文件夹导入」只能干一件坏事（制作人 2026-09-28 拍方案 A：入口摘掉，指引留下）。
 *
 * 机制（都查证过，不是猜的）：
 *  - `handleFolderPick` 先看 `"showOpenFilePicker" in window`。**iOS Safari 从未实现 File System
 *    Access API**（caniuse：Safari / iOS Safari 全版本 Not supported），所以 iOS 上必然落到
 *    第二支——点那个隐藏的 `webkitdirectory` input；
 *  - `webkitdirectory` 在 iOS 上从 Safari 18.4 起才支持（WebKit 发布说明原文："adds iOS support
 *    for the webkitdirectory attribute"），而它的语义就是**只能选文件夹**，返回该文件夹（含子目录）
 *    的**扁平全文件列表** → `processFiles` 把里面每个 .txt/.epub 逐本解析入库。
 *  也就是说：iPhone 上那颗按钮没有"部分导入"这种走法，一按就是整包上架。桌面不受影响
 *  （真页面实测 `showOpenFilePicker` 在，走的是多选文件），所以只摘 iOS 这一支。
 *
 * `isIOS` 是模块级常量（`BookSelect.tsx:45`，import 时算一次），所以每条用例都要
 * `vi.resetModules()` + 换 UA + 动态 import 才能拿到属于自己的那一本组件。
 *
 * 刀账 **IOS1..IOS4**（基线：`BookSelect.tsx` 改完后 sha256 45783beb280eff20，每刀反向编辑还原并核 SHA）：
 *  立红（产品未改）：红 3——「那颗按钮不出现」「支路也不在」「iOS 那句实话」；两条保护格当时就绿。
 *  IOS1 摘掉整条 `!isIOS &&` → 一档红 2（按钮＋支路，同一个门管两处），e2e B18 同盘红 1；
 *  IOS2 只把 `#novel-file-input` 改成 `disabled={isIOS}`（入口还在但成了死门）→ 红 1「入口不许跟着没」。
 *       **这一刀第一次下是 0 红**：那时那条判据只断"元素存在"。补强成
 *       "存在 ＋ enabled ＋ 点卡片真的把请求递给这只 input"之后重打同一刀才红 1（S13→S13b 同一族坑）；
 *  IOS3 指引不分 iOS（沿用桌面那句"可多选文件"）→ 红 1「iOS 那句实话」；
 *  IOS4 条件写反（`isIOS &&`）→ 红 3：iOS 那两条 ＋ 桌面保护格——两个相反的值都咬着，没写成单边。
 */
describe("iOS 上文件夹导入那一支整条不出现（方案 A）", () => {
  const IOS_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1";
  const DESKTOP_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const realUA = Object.getOwnPropertyDescriptor(navigator, "userAgent");

  async function mountWithUA(ua: string) {
    vi.resetModules();
    Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
    const { BookSelect: Fresh } = await import("../BookSelect");
    const view = render(<Fresh />);
    await new Promise((r) => setTimeout(r, 20));
    return view;
  }

  afterEach(() => {
    if (realUA) Object.defineProperty(navigator, "userAgent", realUA);
    else vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("那颗「从文件夹导入」在 iPhone 上根本不出现", async () => {
    await mountWithUA(IOS_UA);
    expect(screen.queryByRole("button", { name: "从文件夹导入" })).toBeNull();
  });

  it("那条 webkitdirectory 支路（隐藏 input）也不在 DOM 里——不是只把按钮藏起来", async () => {
    const { container } = await mountWithUA(IOS_UA);
    expect(container.querySelector("#novel-folder-input")).toBeNull();
  });

  it("唯一的选文件入口不许跟着一起没，也不许变成按不动的死门", async () => {
    const { container } = await mountWithUA(IOS_UA);
    const input = container.querySelector<HTMLInputElement>('#novel-file-input');
    expect(input).not.toBeNull();
    expect(input).toBeEnabled();
    // 点卡片仍然要把请求递给这只 input——"入口在但没人去点它"是同一格的另一种死法
    const clicked: string[] = [];
    const realClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function (this: HTMLInputElement) { clicked.push(this.id); };
    try {
      fireEvent.click(screen.getByText("点击上传或拖拽小说文件到此处"));
    } finally {
      HTMLInputElement.prototype.click = realClick;
    }
    expect(clicked).toEqual(["novel-file-input"]);
  });

  it("iPhone 上那行指引说人话：这里只能整包上传、入口已隐藏、点这里选文件", async () => {
    await mountWithUA(IOS_UA);
    expect(screen.getByText(
      "支持 .txt、.epub 格式。iPhone/iPad 上「从文件夹导入」只能整包上传，已隐藏；点这里选文件即可"
    )).toBeInTheDocument();
    expect(screen.queryByText("支持 .txt、.epub 格式，可多选文件")).toBeNull();
  });

  it("桌面照旧：按钮、隐藏支路、原文案三样都在，iOS 那句实话不许串台", async () => {
    const { container } = await mountWithUA(DESKTOP_UA);
    await screen.findByRole("button", { name: "从文件夹导入" });
    expect(container.querySelector("#novel-folder-input")).not.toBeNull();
    expect(container.querySelector('#novel-file-input')).not.toBeNull();
    expect(screen.getByText("支持 .txt、.epub 格式，可多选文件")).toBeInTheDocument();
    expect(screen.queryByText(/iPhone\/iPad 上「从文件夹导入」只能整包上传/)).toBeNull();
  });
});

describe("BookSelect：向量缓存那行统计只能逐条读（性能审查甲2 的牙）", () => {
  it("书架数量一变就去统计：只走 each 游标，一次都不许把整表 toArray 进内存", async () => {
    ragSpies.rows = [
      { id: "k-n1", novelId: "n1", dim: 512, chunkCount: 3, vectorsBuffer: new Uint8Array(8) },
      { id: "k-other", novelId: "n9", dim: 512, chunkCount: 3, vectorsBuffer: new Uint8Array(8) },
    ];
    freshRows([]);
    render(<BookSelect />);
    await new Promise((r) => setTimeout(r, 20));

    // 计数一变（0 → 1）才会去扫表：挂载那一趟是早退的（`savedNovels.length` 没变）
    freshRows([meta({ id: "n1", title: "要被统计的那本" })]);
    await rerunShelf();
    await waitFor(() => expect(ragSpies.each).toHaveBeenCalled());

    expect(ragSpies.toArray, "统计改回整表读＝每行都带向量字节，大书库会造出主线程长任务＋内存尖峰（甲2 修掉的病）").not.toHaveBeenCalled();
    const state = useRAGStore.getState();
    expect(state.cachedKeys.has("k-n1"), "本机那本书的缓存键要打上（界面那行「已缓存」读它）").toBe(true);
    expect(state.cachedKeys.has("k-other"), "别人那本的行不许算成这一台已缓存").toBe(false);
    expect(state.ragCacheSizeBytes, "字节数按 chunkCount×dim×4 逐条累加").toBe(2 * 3 * 512 * 4);
  });
});
