/**
 * 摘要主流程（非问答）的 hook 级判据。
 *
 * `SummaryPanel` 的组件测试把整个 hook 桩掉了，所以「批量总结/全局/人物/时间线/地图/图谱」
 * 这六条主线在单测里一直是空的。这里把 agent 与落库换成可观察的桩，钉的是 hook 自己
 * 的编排语义：
 *  - 批量总结要跳过已有章节、逐章落库、单章失败不拖垮整批；
 *  - 全书类结果落库时带上 type/chapterId 与「精简版」标记；
 *  - 失败要写进那本书的错误台账（面板不在场时回来还能看见）；
 *  - 地图/图谱在任务里自落库并挂云推，不依赖发起它的面板还在不在。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSummarizer } from "../useSummarizer";
import { useNovelStore } from "@/stores/novel-store";
import { useAPIStore } from "@/stores/api-store";
import { useAiTaskStore } from "@/stores/ai-task-store";

const NOVEL = "sum-n1";

const m = vi.hoisted(() => ({
  runAiTask: vi.fn(),
  summarizerRun: vi.fn(),
  globalRun: vi.fn(),
  characterRun: vi.fn(),
  timelineRun: vi.fn(),
  graphRun: vi.fn(),
  mapRun: vi.fn(),
  saveSummary: vi.fn(),
  saveSummaryDeduped: vi.fn(async (_summary?: unknown) => { void _summary; return true; }),
  saveMap: vi.fn(async () => true),
  saveGraph: vi.fn(async () => true),
  deleteMap: vi.fn(async () => true),
  showToast: vi.fn(),
  loadNovel: vi.fn(),
  loadChapters: vi.fn(),
  summaryFirst: vi.fn(),
  summaryToArray: vi.fn(),
  scheduleCell: vi.fn(),
  scheduleStack: vi.fn(),
  pushNow: vi.fn(),
  statusCalls: [] as string[],
  signal: new AbortController().signal,
  buildIndex: vi.fn(),
  retrieve: vi.fn(),
  runWhenAiIdle: vi.fn((fn: () => void) => fn()), // 立即执行：对既有用例行为透明；新用例据此断言批量路径接了闸
}));

vi.mock("@/lib/ai-task-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-task-queue")>();
  return { ...actual, runAiTask: m.runAiTask, cancelNovelTasks: vi.fn(), cancelAllAiTasks: vi.fn() };
});
vi.mock("@/agents/summarizer", () => ({
  summarizerAgent: { run: m.summarizerRun },
  globalSummarizerAgent: { run: m.globalRun },
}));
vi.mock("@/agents/analyzers", () => ({
  characterAnalysisAgent: { run: m.characterRun },
  timelineAgent: { run: m.timelineRun },
}));
vi.mock("@/agents/graph-agent", () => ({ characterGraphAgent: { run: m.graphRun } }));
vi.mock("@/agents/map-agent", () => ({ mapAgent: { run: m.mapRun } }));
vi.mock("@/db/repositories", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/repositories")>();
  return {
    ...actual,
    saveSummary: m.saveSummary,
    saveSummaryDeduped: m.saveSummaryDeduped,
    saveMap: m.saveMap,
    saveGraph: m.saveGraph,
    deleteMap: m.deleteMap,
    loadNovel: m.loadNovel,
    loadChapters: m.loadChapters,
  };
});
vi.mock("@/db/database", () => ({
  getUserDB: () => ({
    summaries: {
      where: () => ({ first: m.summaryFirst, toArray: m.summaryToArray }),
    },
  }),
}));
vi.mock("@/hooks/useCloudCellSync", () => ({
  scheduleCellPushGated: m.scheduleCell,
  scheduleStackPushGated: m.scheduleStack,
}));
vi.mock("@/sync/sync-client", () => ({ syncClient: { pushNow: m.pushNow } }));
vi.mock("@/lib/ai-state", () => ({ runWhenAiIdle: m.runWhenAiIdle }));
vi.mock("@/lib/toast-store", () => ({ showToast: m.showToast }));
vi.mock("@/rag/index", () => ({
  buildIndex: m.buildIndex,
  retrieveRelevantWithDetails: m.retrieve,
}));

const CHAPTERS = [1, 2, 3].map((i) => ({
  id: `c${i}`,
  novelId: NOVEL,
  index: i - 1,
  title: `第${i}章`,
  content: `第${i}章的正文内容，足够长到可以总结。`.repeat(3),
  startOffset: 0,
  endOffset: 60,
}));

const NOVEL_OBJ = {
  id: NOVEL,
  title: "测试书",
  fileName: "a.txt",
  fileFormat: "txt",
  totalChars: 300,
  chapterCount: 3,
  chapters: CHAPTERS,
  createdAt: 1,
  updatedAt: 1,
};

const MAP_DATA = {
  places: [{ id: "p1", name: "渡口", x: 100, y: 200, level: 1, type: "地点", description: "起点" }],
  routes: [],
};
const GRAPH_DATA = {
  nodes: [{ id: "a", group: "主角", description: "主角" }],
  edges: [{ source: "a", target: "a", label: "自省" }],
};

function chapterResult(id: string) {
  return {
    success: true,
    data: { summaries: [{ chapterTitle: `《${id}》`, content: `总结-${id}`, tokens: 11 }] },
    tokensUsed: 11,
    metadata: { usedFallback: true, truncated: false },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.statusCalls.length = 0;
  m.signal = new AbortController().signal;

  useNovelStore.setState({ novels: [NOVEL_OBJ as never], currentNovel: NOVEL_OBJ as never, selectedChapterId: "c1" });
  useAPIStore.setState({
    providers: [{
      id: "p1", format: "openai", name: "测试", apiKey: "k",
      baseUrl: "https://example.invalid/v1", model: "m",
    }],
    activeProviderId: "p1",
  });
  useAiTaskStore.setState({ tasks: [], errorByNovel: {}, engineByNovel: {} });

  m.runAiTask.mockImplementation(async (
    _meta: unknown,
    fn: (ctx: unknown) => Promise<unknown>,
  ) => fn({
    novelId: NOVEL,
    signal: m.signal,
    status: (msg: string) => m.statusCalls.push(msg),
    progress: vi.fn(),
    usedEngine: vi.fn(),
  }));
  m.loadNovel.mockResolvedValue(NOVEL_OBJ);
  m.loadChapters.mockResolvedValue(CHAPTERS);
  m.saveSummary.mockResolvedValue(true);
  m.saveSummaryDeduped.mockResolvedValue(true); // 第八轮 P2：hook 改走事务内去重助手
  m.saveMap.mockResolvedValue(true);
  m.saveGraph.mockResolvedValue(true);
  m.deleteMap.mockResolvedValue(true);
  m.summaryFirst.mockResolvedValue(null);
  m.summaryToArray.mockResolvedValue([]);
  m.buildIndex.mockResolvedValue(undefined);
  m.retrieve.mockResolvedValue({ text: "", results: [], engine: "tfidf" });
  m.pushNow.mockResolvedValue(undefined);
  m.summarizerRun.mockImplementation(async (ctx: { chapterIds: string[] }) => chapterResult(ctx.chapterIds[0]));
  m.globalRun.mockResolvedValue({
    success: true,
    data: { content: "全书主线", usedFallback: true },
    tokensUsed: 7,
  });
  m.characterRun.mockResolvedValue({ success: true, data: { content: "人物关系", usedFallback: false }, tokensUsed: 5 });
  m.timelineRun.mockResolvedValue({ success: true, data: { content: "时间线", usedFallback: false }, tokensUsed: 5 });
  m.graphRun.mockResolvedValue({ success: true, data: { graphData: GRAPH_DATA } });
  m.mapRun.mockResolvedValue({ success: true, data: { mapData: MAP_DATA } });
});

function setup() {
  return renderHook(() => useSummarizer());
}

describe("单章总结的删书交点（第九轮 P3-6）", () => {
  it("书已从书架删掉却在飞 agent 带回 success ⇒ 不落孤儿总结", async () => {
    const hook = setup();
    m.summarizerRun.mockImplementation(async () => {
      useNovelStore.setState({ novels: [] }); // 删书：与 abort 同一刻，agent 仍带回部分结果
      return chapterResult("c1");
    });

    await act(async () => { await hook.result.current.summarizeChapter("c1"); });

    expect(m.saveSummaryDeduped, "书已经不在书架，落库就是删不掉的孤儿行").not.toHaveBeenCalled();
  });

  it("对照：书还在书架 ⇒ 照常落库", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.summarizeChapter("c1"); });

    expect(m.saveSummaryDeduped).toHaveBeenCalledTimes(1);
  });
});

describe("批量总结所有章节", () => {
  it("跳过已有总结的章，只跑缺的那几章；单章失败不拖垮整批，最后报失败章数", async () => {
    m.summaryToArray.mockResolvedValue([{ chapterId: "c1" }]);
    m.summarizerRun.mockImplementation(async (ctx: { chapterIds: string[] }) => {
      if (ctx.chapterIds[0] === "c3") return { success: false, error: "这一章失败" };
      return chapterResult(ctx.chapterIds[0]);
    });

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.summarizerRun.mock.calls.map((c) => c[0].chapterIds[0])).toEqual(["c2", "c3"]);
    expect(m.saveSummaryDeduped).toHaveBeenCalledTimes(1);
    expect(m.saveSummaryDeduped.mock.calls[0][0]).toMatchObject({
      novelId: NOVEL,
      chapterId: "c2",
      content: "总结-c2",
      type: "chapter",
      usedFallback: true,
      truncated: false,
    });
    expect(useAiTaskStore.getState().errorByNovel[NOVEL]).toBe("批量总结完成，1 章失败");
    expect(m.pushNow, "批量跑完要补一次同步").toHaveBeenCalled();
  });

  it("第九轮 P2-2：批量跑完的补推必须过 AI 排空闸（裸 pushNow 在任务仍在册时被同步侧吞掉）", async () => {
    m.summaryToArray.mockResolvedValue([]); // 三章都要跑，确保进入 try/finally

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.runWhenAiIdle, "批量 finally 必须挂 runWhenAiIdle，不能直发 pushNow").toHaveBeenCalledTimes(1);
    expect(m.pushNow).toHaveBeenCalledTimes(1);
  });

  it("所有章节都已有总结 ⇒ 一章都不跑、一个字不写，并把原因写进任务状态", async () => {
    m.summaryToArray.mockResolvedValue(CHAPTERS.map((c) => ({ chapterId: c.id })));

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.summarizerRun).not.toHaveBeenCalled();
    expect(m.saveSummaryDeduped).not.toHaveBeenCalled();
    expect(m.statusCalls).toContain("所有章节已有总结");
  });

  // 第七轮 P2：系统性失败（key 失效/厂商挂/429）不许逐章打完整本书——连败 3 章即熔断，
  // 根因要透传（旧形状只报「N 章失败」，401 被盖住，用户不知道该去改 key）。
  it("连续 3 章失败 ⇒ 熔断中止且根因透传", async () => {
    m.summaryToArray.mockResolvedValue([]);
    m.summarizerRun.mockResolvedValue({ success: false, error: "401 invalid api key" });

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.summarizerRun, "连败 3 章就停，不许把整本书打完").toHaveBeenCalledTimes(3);
    const msg = useAiTaskStore.getState().errorByNovel[NOVEL];
    expect(msg).toContain("连续");
    expect(msg, "根因要透传，不许被「N 章失败」盖住").toContain("401");
  });

  // 第八轮 P2：saveSummary 落库失败（配额满/库被占）被旧契约吞掉——hook 照样计成功、
  // 界面报成功、刷新即丢；熔断那格 lastError 又只看 result.error，saved===0 时是「未知」。
  // 新契约：saveSummary 返回 boolean，saved===0 计失败且根因写明「写库」。
  it("写库失败（saveSummaryDeduped 回 false）连败 3 章 ⇒ 熔断且根因说「写库」而不是「未知」", async () => {
    m.summaryToArray.mockResolvedValue([]);
    m.summarizerRun.mockResolvedValue({ success: true, data: { summaries: [{ chapterTitle: "第一章", content: "正文", tokens: 1 }] }, tokensUsed: 0 });
    m.saveSummaryDeduped.mockResolvedValue(false); // 写库失败的 boolean 契约

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.summarizerRun, "三条都写不进去就得熔断，不许装成功").toHaveBeenCalledTimes(3);
    const msg = useAiTaskStore.getState().errorByNovel[NOVEL];
    expect(msg).toContain("连续");
    expect(msg, "根因要说「存储写入失败」，不许是「未知」").toContain("存储写入失败");
  });

  it("R6B-1：软删墓碑不算「已有」——删光之后批量重建要动手", async () => {
    // DataMgr 的删除是软删（墓碑行留在库里，只从界面收走）。批量总结的"跳过已有"
    // 直接查裸表，把墓碑章也数成"已有" ⇒ 用户删光总结后点批量，永远回"所有章节已有总结"。
    m.summaryToArray.mockResolvedValue(CHAPTERS.map((c) => ({ chapterId: c.id, deleted: 123 })));

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    expect(m.summarizerRun).toHaveBeenCalledTimes(3);
    expect(m.saveSummaryDeduped).toHaveBeenCalledTimes(3);
    expect(m.statusCalls).not.toContain("所有章节已有总结");
  });

  it("R6B-3：失败占位不落库——agent 回包里的「总结生成失败:」行按该章失败计，不许存成正文", async () => {
    // 多章形状下 agent 一章失败整包 success:true（hasAnySuccess）；占位行混在
    // data.summaries 里，旧代码原样 saveSummary ⇒ 错误文案被当成该章总结入库并上云。
    m.summaryToArray.mockResolvedValue([]);
    m.summarizerRun.mockImplementation(async (ctx: { chapterIds: string[] }) => {
      const id = ctx.chapterIds[0];
      if (id === "c2") {
        return {
          success: true,
          data: { summaries: [{ chapterTitle: "第二章", content: "总结生成失败: 网络炸了", tokens: 0 }] },
          tokensUsed: 0,
        };
      }
      return chapterResult(id);
    });

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters(); });

    const savedChapterIds = m.saveSummaryDeduped.mock.calls.map((c) => (c[0] as { chapterId: string }).chapterId);
    expect(savedChapterIds, "占位行不许进库（c2 跳过，c1/c3 照旧）").toEqual(["c1", "c3"]);
    expect(useAiTaskStore.getState().errorByNovel[NOVEL], "占位＝该章失败，回执要说出来").toBe("批量总结完成，1 章失败");
  });

  it("skipExisting=false ⇒ 已经有总结的章也重跑", async () => {
    m.summaryToArray.mockResolvedValue(CHAPTERS.map((c) => ({ chapterId: c.id })));

    const hook = setup();
    await act(async () => { await hook.result.current.summarizeAllChapters({ skipExisting: false }); });

    expect(m.summarizerRun).toHaveBeenCalledTimes(3);
    expect(m.saveSummaryDeduped).toHaveBeenCalledTimes(3);
  });
});

describe("全书类总结", () => {
  it("全局总结成功 ⇒ 按 global 落库，标题带「精简版」标记", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.generateGlobalSummary(); });

    expect(m.globalRun).toHaveBeenCalledTimes(1);
    expect(m.saveSummaryDeduped).toHaveBeenCalledTimes(1);
    expect(m.saveSummaryDeduped.mock.calls[0][0]).toMatchObject({
      novelId: NOVEL,
      chapterId: "__global__",
      chapterTitle: "全书总结（精简版）",
      content: "全书主线",
      tokensUsed: 7,
      type: "global",
      usedFallback: true,
    });
  });

  it("全局总结失败 ⇒ 不落库，错误写进那本书的台账", async () => {
    m.globalRun.mockResolvedValue({ success: false, error: "厂商拒绝" });

    const hook = setup();
    await act(async () => { await hook.result.current.generateGlobalSummary(); });

    expect(m.saveSummaryDeduped).not.toHaveBeenCalled();
    expect(useAiTaskStore.getState().errorByNovel[NOVEL]).toBe("厂商拒绝");
  });

  it("人物分析与时间线各落各的 type/chapterId（不许互相覆盖）", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.generateCharacterAnalysis(); });
    await act(async () => { await hook.result.current.generateTimeline(); });

    const rows = m.saveSummaryDeduped.mock.calls.map((c) => c[0]);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "characters", chapterId: "__characters__", content: "人物关系" }),
      expect.objectContaining({ type: "timeline", chapterId: "__timeline__", content: "时间线" }),
    ]));
  });
});

describe("图谱与地图（任务里自落库）", () => {
  it("图谱成功 ⇒ saveGraph 落库并挂上云推，返回图数据", async () => {
    const hook = setup();
    let out: unknown;
    await act(async () => { out = await hook.result.current.generateCharacterGraph(); });

    expect(out).toBe(GRAPH_DATA);
    expect(m.saveGraph).toHaveBeenCalledWith(NOVEL, GRAPH_DATA);
    expect(m.scheduleStack).toHaveBeenCalledWith(NOVEL, "graphs");
  });

  it("图谱任务成功但没带回 graphData ⇒ 不落库、不推云，并留下可读的错误", async () => {
    m.graphRun.mockResolvedValue({ success: true, data: {} });

    const hook = setup();
    await act(async () => { await hook.result.current.generateCharacterGraph(); });

    expect(m.saveGraph).not.toHaveBeenCalled();
    expect(m.scheduleStack).not.toHaveBeenCalled();
    expect(useAiTaskStore.getState().errorByNovel[NOVEL]).toContain("图谱生成成功但数据解析失败");
  });

  it("地图成功 ⇒ saveMap 落库并挂 maps 云推，返回地图数据", async () => {
    const hook = setup();
    let out: unknown;
    await act(async () => { out = await hook.result.current.generateMap(); });

    expect(out).toBe(MAP_DATA);
    expect(m.saveMap).toHaveBeenCalledWith(NOVEL, MAP_DATA);
    expect(m.scheduleStack).toHaveBeenCalledWith(NOVEL, "maps");
  });

  it("重生成地图 ⇒ 先删旧图再生成，删完立刻挂一次云推（中途失败对面也得知道旧图没了）", async () => {
    const hook = setup();
    await act(async () => { await hook.result.current.regenerateMap(); });

    expect(m.deleteMap).toHaveBeenCalledWith(NOVEL);
    expect(m.scheduleStack.mock.calls.slice(0, 1)).toEqual([[NOVEL, "maps"]]);
    expect(m.saveMap).toHaveBeenCalledWith(NOVEL, MAP_DATA);
  });

  it("重生成地图：旧图没删掉就不许推「已删除」那一记，并当场说一句", async () => {
    // 那记推出去＝对面把这本的地图清空，而这台其实还留着旧图
    m.deleteMap.mockResolvedValueOnce(false);
    m.mapRun.mockResolvedValueOnce({ success: false, error: "厂商断了" } as never);
    const hook = setup();
    await act(async () => { await hook.result.current.regenerateMap(); });

    expect(m.deleteMap).toHaveBeenCalledWith(NOVEL);
    expect(m.scheduleStack, '没删成不许推"已删除"').not.toHaveBeenCalled();
    expect(m.showToast.mock.calls.some((c) => String(c[0]).includes("没能删掉")), "失败没上屏").toBe(true);
  });

  it("地图/图谱生成好了但存不进本机 ⇒ 屏上那份留着，必须说一句「刷新会丢」", async () => {
    // 落库只在任务里做，屏上是内存里的那份；不说一句的话用户以为存住了，刷新之后什么都没有了
    const hook = setup();
    m.saveMap.mockResolvedValueOnce(false);
    let out: unknown;
    await act(async () => { out = await hook.result.current.generateMap(); });
    expect(out, "存不进去也不该把已生成的那份吞掉").toBe(MAP_DATA);
    expect(m.showToast.mock.calls.some((c) => String(c[0]).includes("没能存进本机")), "地图：写失败没上屏").toBe(true);

    m.showToast.mockClear();
    m.saveGraph.mockResolvedValueOnce(false);
    await act(async () => { await hook.result.current.generateCharacterGraph(); });
    expect(m.showToast.mock.calls.some((c) => String(c[0]).includes("没能存进本机")), "图谱：写失败没上屏").toBe(true);
  });
});
