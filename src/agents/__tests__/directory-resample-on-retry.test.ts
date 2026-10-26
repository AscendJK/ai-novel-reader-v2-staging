/**
 * 400 自愈重发的那一发，章节目录必须按**新窗口**重新抽样（R3-22）
 *
 * 症状：厂商回 400 说"我的窗口其实只有 8192"，`chatWithContextRetry` 学到之后把预算换小、
 * 再发一发——可它换的只有 window 与输出预留，**提示词里那叠目录是闭包外按大窗口抽好的旧值**。
 * 于是第二发照样超窗。重试只有一次，界面最后看到的仍然是普通的 400：自愈那条路在千章书上
 * 等于白跑一发（钱花了，结果没变）。
 *
 * 四个调用点各钉一条，名字带任务名：只修其中一处时红的是那一条，不会四条同红归不了因
 * （`map-agent.ts` / `graph-agent.ts` / `analyzers.ts` 两处）。
 *
 * 判据只用"发出去的第 2 发 vs 第 1 发"这一对比，不去复算 `resolveOutputReserve` 的公式：
 * 复算就等于把被测的那套算法在测试里再写一遍，将来公式改了测试跟着改，牙就没了。
 *
 * 夹具的 400 走 `handleFetchError`，拿到的是产品真会抛的那枚 `APIError`（假话夹具的坑见
 * `error-handler-classify.test.ts` 顶部那一段）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Novel } from "@/parsers/types";
import { mapAgent } from "../map-agent";
import { characterGraphAgent } from "../graph-agent";
import { characterAnalysisAgent, timelineAgent } from "../analyzers";
import { globalSummarizerAgent } from "../summarizer";
import { APIError, handleFetchError } from "@/api/error-handler";

const repo = vi.hoisted(() => ({ loadNovel: vi.fn() }));
const chat = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({ config: undefined as unknown }));

vi.mock("@/db/repositories", () => ({ loadNovel: repo.loadNovel }));
vi.mock("@/api/registry", () => ({ getProvider: () => ({ format: "openai", chat }) }));
vi.mock("@/stores/api-store", () => ({
  useAPIStore: { getState: () => ({ getActiveProvider: () => store.config }) },
}));

function novel(chapterCount: number): Novel {
  const id = "book-1";
  return {
    id, title: "笑傲测试", author: "某作者", fileName: "f.txt", fileFormat: "txt",
    totalChars: 4000, chapterCount, createdAt: 1, updatedAt: 1,
    chapters: Array.from({ length: chapterCount }, (_, i) => ({
      id: `${id}-ch-${i}`, novelId: id, index: i, title: `第${i + 1}章 标题`,
      content: `第${i + 1}章正文：令狐冲练剑，岳不群在旁看着。`, startOffset: 0, endOffset: 30,
    })),
  };
}

/** 128k 窗口：目录能抽得很长，正是"学到小窗口之后必须重抽"那一格的前提 */
const cfg = (model: string) => ({
  id: "p1", format: "openai" as const, name: "t", apiKey: "k", baseUrl: "u",
  model, contextWindow: 128000, maxTokens: undefined,
});

const promptOf = (i: number) => chat.mock.calls[i][0].messages[1].content as string;
/** 目录条目：`12. 第12章 标题 (30字)` 这种行，只数行首的序号 */
const catalog = (prompt: string) => prompt.split("\n").filter((l) => /^\d+\.\s*第\d+章/.test(l));

/** 一份能过地图校验的 JSON（字段与 `map-agent.test.ts` 同一形状） */
const MAP_JSON = JSON.stringify({
  layers: [{ level: 1, name: "天下" }, { level: 2, name: "州域" }],
  places: [
    { id: "1", name: "洛阳", type: "都城", level: 1, parentId: "", description: "帝都", importance: 9, x: 500, y: 500, affiliation: "王朝" },
    { id: "2", name: "虎牢关", type: "关隘", level: 2, parentId: "1", description: "雄关", importance: 7, x: 600, y: 520, affiliation: "王朝" },
  ],
  regions: [{ name: "中原", places: ["1", "2"] }],
  forces: [{ id: "f1", name: "王朝", type: "朝廷", places: ["1", "2"] }],
});
const GRAPH_JSON = JSON.stringify({
  nodes: [{ id: "令狐冲", group: "主角", description: "其人" }, { id: "岳不群", group: "反派", description: "其人" }],
  edges: [{ source: "令狐冲", target: "岳不群", label: "师徒" }],
});

/** 厂商那句"其实我只有 8192"——产品真会拿它当窗口学进缓存（`extractContextLength`） */
async function tooLong(ceiling: number): Promise<APIError> {
  const res = new Response(JSON.stringify({
    error: { message: `This model's maximum context length is ${ceiling} tokens. However, you requested 12000 tokens.` },
  }), { status: 400 });
  return await handleFetchError(res).then(() => null, (e) => e) as APIError;
}

const reply = (content: string) => ({ content, tokensUsed: { input: 10, output: 20, total: 30 } });

const CASES = [
  { label: "地图", agent: mapAgent, ok: reply(MAP_JSON), model: "r322-map-agent" },
  { label: "图谱", agent: characterGraphAgent, ok: reply(GRAPH_JSON), model: "r322-graph-agent" },
  { label: "人物关系分析", agent: characterAnalysisAgent, ok: reply("一段分析。"), model: "r322-char-agent" },
  { label: "剧情时间线", agent: timelineAgent, ok: reply("1. **【起】**（第1章 · 开端）遇异。→ 无。"), model: "r322-timeline-agent" },
  // 第七轮 P2：R3-22 的第五处——全书总览的目录/完整 prompt 曾在闭包外按初始预算算死
  { label: "全书总览", agent: globalSummarizerAgent, ok: reply("全书分析。"), model: "r322-global-agent" },
] as const;

beforeEach(() => {
  repo.loadNovel.mockReset();
  chat.mockReset();
  repo.loadNovel.mockResolvedValue(novel(1000));
});

describe("400 自愈重发的那一发：目录按学到的新窗口重抽", () => {
  // 变异：把闭包里那句重抽删掉、改回用外面按 128k 抽好的旧值 → 四条各红在自己名字上
  it.each(CASES)("$label：第二发的目录条目必须明显变少，且照样保首尾", async ({ agent, ok, model }) => {
    store.config = cfg(model);
    chat.mockRejectedValueOnce(await tooLong(8192)).mockResolvedValue(ok);
    const r = await agent.run({ novelId: "book-1", onStatus: vi.fn() } as never);
    expect(r.success, r.error).toBe(true);
    expect(chat, "自愈只许重发一发").toHaveBeenCalledTimes(2);
    const first = catalog(promptOf(0));
    const second = catalog(promptOf(1));
    expect(first.length).toBeGreaterThan(50);
    expect(second.length, "第二发还在用按 128k 抽好的目录：那一发注定再超窗").toBeLessThan(first.length);
    // 不是"目录整个没了"那种蒙对：抽样口径仍然保首尾
    expect(second[0]).toMatch(/^1\.\s*第1章/);
    expect(second[second.length - 1]).toMatch(/^1000\.\s*第1000章/);
    expect(promptOf(1).length).toBeLessThan(promptOf(0).length);
  });

  it("没有 400 时一发自收：不许多抽一遍、更不许多发那一发", async () => {
    store.config = cfg("r322-noheal-agent");
    chat.mockResolvedValue(reply(MAP_JSON));
    const r = await mapAgent.run({ novelId: "book-1", onStatus: vi.fn() } as never);
    expect(r.success, r.error).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(catalog(promptOf(0)).length).toBeGreaterThan(50);
  });
});
