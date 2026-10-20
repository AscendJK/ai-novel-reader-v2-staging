/**
 * 地图 SVG 的**注入面**与输出形状（此前没有专门判据）。
 *
 * 为什么重要：地名/势力/描述全是 LLM 生成的字符串，被直接插进 SVG 的文本节点与属性
 * （`renderMap` 头注 R-37 原话）。下游 `sanitizeSvg` 只是第二道防线、profile 还允许
 * style 标签与属性——第一道转义漏一个，`</text><script>` 就能逃出去。
 *
 * 判两格：① escapeXml 的字符集与类型兜底；② 真渲染一遍，输出里**不许有未转义的
 * 用户内容**（文本节点、属性、图例三处都查），且非法坐标不许把 "NaN" 写进 SVG。
 */
import { describe, it, expect } from "vitest";
import { escapeXml, renderMapToSvg } from "../renderMap";
import type { MapData } from "@/agents/types";

describe("escapeXml", () => {
  it("五个字符全转（& 先于其它，单趟替换不会二次转义）", () => {
    expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
    expect(escapeXml("A&B")).toBe("A&amp;B"); // 不得变成 &amp;amp;
  });

  it("null/undefined 回空串；数字/布尔转字符串", () => {
    expect(escapeXml(null)).toBe("");
    expect(escapeXml(undefined)).toBe("");
    expect(escapeXml(42)).toBe("42");
    expect(escapeXml(false)).toBe("false");
  });
});

const EVIL = `</text><script>alert("x")</script>`;

function mapWith(over: { placeName?: string; placeDesc?: string; layerName?: string; forceName?: string; x?: number } = {}): MapData {
  return {
    // 两级：最大层级(1)的地名画在中间，level>1 的地点才进 renderPlaces（源码的过滤条件）
    layers: [
      { level: 1, name: over.layerName ?? "中原", description: "居中" },
      { level: 2, name: "城", description: "城池" },
    ],
    places: [{
      id: `p"1`,
      name: over.placeName ?? "洛阳",
      type: "城",
      level: 2,
      parentId: "", // 指向一个不存在的地点会让 d3-force 的 link 抛 node not found
      description: over.placeDesc ?? "古都",
      importance: 5,
      x: over.x ?? 100,
      y: 100,
      affiliation: over.forceName ?? "曹魏", // 图例的势力名单取自 places[].affiliation
    }],
    regions: [{ name: "中原", places: ["洛阳"] }],
    forces: [{ id: "f1", name: over.forceName ?? "曹魏", type: "势力", places: ["洛阳"] }],
  } as MapData;
}

describe("renderMapToSvg（输出不给注入面留口）", () => {
  it("文本节点里的 </text><script> 必须被转义；输出里不许出现裸脚本标签", () => {
    const svg = renderMapToSvg(mapWith({ placeName: EVIL }), false);
    expect(svg).toContain("&lt;/text&gt;&lt;script&gt;");
    expect(svg, "未转义的脚本标签就是逃逸面").not.toContain("<script>");
    expect(svg).not.toContain("</text><script>");
  });

  it("描述（tooltip 里）与图例（layer/force 名）走的是同一把转义，三处都不许漏", () => {
    const svg = renderMapToSvg(mapWith({
      placeDesc: `<img src=x onerror="alert(1)">`,
      layerName: `<b>层</b>`,
      forceName: `A&B"'`,
    }), false);
    expect(svg).not.toContain("<img");
    expect(svg).toContain("&lt;img");
    expect(svg).toContain("&lt;b&gt;层&lt;/b&gt;");
    expect(svg).toContain("A&amp;B&quot;&apos;");
  });

  it("属性里的 id 带引号也不许逃出 data-id（原文会破属性）", () => {
    const svg = renderMapToSvg(mapWith(), false);
    expect(svg).toContain(`data-id="p&quot;1"`);
    expect(svg).not.toContain(`data-id="p"1"`);
  });

  it("非法坐标（NaN）不许写成 NaN 进 SVG——safeNum 要兜住", () => {
    const svg = renderMapToSvg(mapWith({ x: Number.NaN }), false);
    expect(svg).not.toContain("NaN");
    expect(svg).toContain("<svg");
    expect(svg.trimEnd().endsWith("</svg>"));
  });

  it("正常输入：svg 根、图例文字、地点名都在；力导向档同样产出合法 SVG", () => {
    const plain = renderMapToSvg(mapWith(), false);
    expect(plain).toContain("<svg");
    expect(plain).toContain("洛阳");
    expect(plain).toContain("中原");
    const forced = renderMapToSvg(mapWith(), true);
    expect(forced).toContain("<svg");
    expect(forced.trimEnd().endsWith("</svg>"));
    expect(forced).not.toContain("NaN");
  });
});
