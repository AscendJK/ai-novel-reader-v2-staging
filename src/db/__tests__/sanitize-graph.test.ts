/**
 * 第七轮 P2：图谱直通路径的清洗。当次生成的返回值此前不落库不清洗直接进视图——
 * AI 返回缺 id/group 的节点时 CharacterGraph 渲染即崩（n.id.toLowerCase() /
 * group.split）。sanitizeGraphData 从此导出并在 SummaryPanel 的 handleSaveGraph
 * 挂上；group 缺省补「其他」（DB 旧行路径同样受益）。
 */
import { describe, it, expect } from "vitest";
import { sanitizeGraphData } from "../repositories";

describe("sanitizeGraphData（P2 图谱直通）", () => {
  it("缺 group 的节点补「其他」（旧版本存量行／AI 直通返回都会走到）", () => {
    const out = sanitizeGraphData({ nodes: [{ id: "a", description: "x" }], edges: [] });
    expect(out?.nodes[0].group).toBe("其他");
  });
  it("缺 id 的节点照旧滤掉；edges 缺省空数组（既有口径不回退）", () => {
    const out = sanitizeGraphData({ nodes: [{ name: "张三" }, { id: "b", group: "主角" }] });
    expect(out?.nodes.map((n) => n.id)).toEqual(["b"]);
    expect(out?.edges).toEqual([]);
  });
  it("对照臂：畸形输入照旧回 null", () => {
    expect(sanitizeGraphData(null)).toBeNull();
    expect(sanitizeGraphData({ nodes: [] })).toBeNull();
  });
});
