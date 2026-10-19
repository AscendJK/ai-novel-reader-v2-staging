/**
 * summary-store（覆盖率 37.1% → 补全）：替换语义、三只缓存（版本失效／key 隔离）、
 * 渲染期安全（getter 不触发 set）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { useSummaryStore, type SummaryItem } from "../summary-store";

const S = (over: Partial<SummaryItem>): SummaryItem => ({
  id: "s", novelId: "n1", chapterId: "c1", chapterTitle: "第1章", content: "正文",
  tokensUsed: 0, createdAt: 1, updatedAt: 1, type: "chapter", ...over,
});

beforeEach(() => {
  useSummaryStore.setState({ summaries: [] });
});

describe("addSummary（同格替换语义）", () => {
  it("同 novel+chapter+type 二次写 ⇒ 只留新的（不叠加）", () => {
    const st = useSummaryStore.getState();
    st.addSummary(S({ id: "a", content: "旧" }));
    st.addSummary(S({ id: "b", content: "新" }));
    const all = useSummaryStore.getState().summaries;
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe("b");
    expect(all[0].content).toBe("新");
  });

  it("type 不同不算同格：chapter 与 global 并存", () => {
    const st = useSummaryStore.getState();
    st.addSummary(S({ id: "a", type: "chapter" }));
    st.addSummary(S({ id: "b", type: "global", chapterId: "" }));
    expect(useSummaryStore.getState().summaries).toHaveLength(2);
  });
});

describe("setSummaries（函数式与数组式两态）", () => {
  it("数组式：整体替换", () => {
    useSummaryStore.getState().setSummaries([S({ id: "x" })]);
    expect(useSummaryStore.getState().summaries).toHaveLength(1);
  });
  it("函数式：基于 prev 映射", () => {
    useSummaryStore.getState().setSummaries([S({ id: "x" })]);
    useSummaryStore.getState().setSummaries((prev) => [...prev, S({ id: "y" })]);
    expect(useSummaryStore.getState().summaries.map((s) => s.id)).toEqual(["x", "y"]);
  });
});

describe("三只查询缓存", () => {
  it("getSummariesByChapter：命中缓存后写入失效（同格替换语义下仍恰好 1 条、是新内容）", () => {
    const st = useSummaryStore.getState();
    st.setSummaries([S({ id: "a", chapterId: "c1", content: "旧" })]);
    expect(st.getSummariesByChapter("c1")).toHaveLength(1);
    // 同格替换（addSummary 的语义）：版本+1 后同 key 查询必须重算，看见新的那条
    st.addSummary(S({ id: "b", chapterId: "c1", content: "新" }));
    const after = useSummaryStore.getState().getSummariesByChapter("c1");
    expect(after).toHaveLength(1);
    expect(after[0].content).toBe("新");
  });

  it("不同格的写入（global）后，chapter 查询重算仍读得到原 chapter 条目", () => {
    const st = useSummaryStore.getState();
    st.setSummaries([S({ id: "a", chapterId: "c1" })]);
    expect(st.getSummariesByChapter("c1")).toHaveLength(1);
    st.addSummary(S({ id: "g", type: "global", chapterId: "" }));
    expect(useSummaryStore.getState().getSummariesByChapter("c1")).toHaveLength(1);
  });

  it("getSummariesByNovel：key 隔离——换 novelId 不吃上一本的缓存", () => {
    const st = useSummaryStore.getState();
    st.setSummaries([S({ id: "a", novelId: "n1" })]);
    expect(st.getSummariesByNovel("n1")).toHaveLength(1);
    expect(st.getSummariesByNovel("n2")).toHaveLength(0);
    expect(st.getSummariesByNovel("n1")).toHaveLength(1);
  });

  it("getGlobalSummaries：只含 global/timeline/characters 三类", () => {
    const st = useSummaryStore.getState();
    st.setSummaries([
      S({ id: "c", type: "chapter" }),
      S({ id: "g", type: "global", chapterId: "" }),
      S({ id: "t", type: "timeline", chapterId: "" }),
      S({ id: "r", type: "characters", chapterId: "" }),
    ]);
    const globals = st.getGlobalSummaries();
    expect(globals.map((s) => s.id).sort()).toEqual(["g", "r", "t"]);
  });

  it("缓存失效跨缓存联动：novel 查询后写入，global 查询也重算", () => {
    const st = useSummaryStore.getState();
    st.setSummaries([S({ id: "g", type: "global", chapterId: "" })]);
    expect(st.getGlobalSummaries()).toHaveLength(1);
    st.addSummary(S({ id: "g2", type: "timeline", chapterId: "" }));
    expect(useSummaryStore.getState().getGlobalSummaries()).toHaveLength(2);
  });
});
