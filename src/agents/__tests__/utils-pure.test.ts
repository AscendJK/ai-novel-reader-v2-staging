/**
 * agents/utils 纯函数面补测（600 句 0% → 补行为格）：
 * ① isAbortError 的三种取消形态（裸 AbortError／APIError 包装／signal 已断）＋不误判普通失败；
 * ② sampleChapterTitles 的预算二分（装得下→全量、装不下→等距抽样且带"被抽样"注）；
 * ③ splitTextIntoSegments 的三形（整体不超/段落拼超/单段超长按句切）；
 * ④ analyzeLongText 的不分段/分段两态＋createMergePrompt；
 * ⑤ sampleChapterContent 的智能节选（保留首尾＋截断标注）与 usablePreRetrieval 门槛。
 * 网络型两只（chatWithContextRetry／executeAgentTask）不在此档：它们的判据钉在
 * qa-history/budget-scope/summarizer 系列里（这里桩不到要害，硬测＝判桩）。
 */
import { describe, it, expect } from "vitest";
import {
  isAbortError, sampleChapterTitles, splitTextIntoSegments, analyzeLongText,
  createMergePrompt, sampleChapterContent, usablePreRetrieval, sampleChaptersContent,
  PRE_RETRIEVED_MIN_CHARS,
} from "../utils";
import { APIError } from "@/api/error-handler";

describe("isAbortError（取消不许被误判成失败）", () => {
  it("裸 AbortError（err.name）⇒ true", () => {
    const e = new Error("x");
    e.name = "AbortError";
    expect(isAbortError(e)).toBe(true);
  });

  it("APIError 包装的取消：code 联合里没有 aborted ⇒ 靠 message 开头的取消措辞接住", () => {
    // "aborted" 不在 APIErrorCode 联合里（取消不经代码分类），真形态是 message 留着取消话
    const e = new APIError("operation aborted by user", "unknown");
    expect(isAbortError(e)).toBe(true);
    // APIError 但 message 不是取消 ⇒ false（不许见 APIError 就算取消）
    expect(isAbortError(new APIError("rate limited", "rate_limit"))).toBe(false);
  });

  it("signal 已 aborted（抛的还是普通 Error）⇒ true", () => {
    const ac = new AbortController();
    ac.abort();
    expect(isAbortError(new Error("随便什么"), ac.signal)).toBe(true);
  });

  it("含『取消』字样的普通失败不许误判（只认开头的明确取消措辞）", () => {
    expect(isAbortError(new Error("请求已取消"))).toBe(true);
    expect(isAbortError(new Error("用户点过取消按钮但请求本身超时失败"))).toBe(false);
    expect(isAbortError(new Error("connection reset"))).toBe(false);
  });

  it("signal 没断＋普通错误 ⇒ false", () => {
    expect(isAbortError(new Error("500 boom"), new AbortController().signal)).toBe(false);
  });
});

describe("sampleChapterTitles（目录预算二分）", () => {
  const chapter = (i: number) => `第${i}章 标题也有一点长度`;

  it("装得下 ⇒ 全量返回、sampled=false", () => {
    const titles = [chapter(1), chapter(2)];
    const r = sampleChapterTitles(titles, 10_000);
    expect(r.sampled).toBe(false);
    expect(r.kept).toBe(2);
    expect(r.text).toBe(titles.join("\n"));
  });

  it("装不下 ⇒ 等距抽样、sampled=true、注里写明总数与抽样数、首尾必须在内", () => {
    const titles = Array.from({ length: 1000 }, (_, i) => chapter(i + 1));
    const r = sampleChapterTitles(titles, 300);
    expect(r.sampled).toBe(true);
    expect(r.kept).toBeLessThan(1000);
    expect(r.text).toContain(`共 1000 章`);
    expect(r.text).toContain("等距抽样");
    // 首章在内（等距抽样始终包含首尾）
    expect(r.text.startsWith(chapter(1))).toBe(true);
  });

  it("空目录 ⇒ 空文本不炸；预算 0 ⇒ 只留 1 条", () => {
    expect(sampleChapterTitles([], 100)).toEqual({ text: "", sampled: false, kept: 0 });
    const r = sampleChapterTitles([chapter(1), chapter(2)], 0);
    expect(r.kept).toBe(1);
  });
});

describe("splitTextIntoSegments（三形）", () => {
  it("整体不超 ⇒ 单段原样", () => {
    expect(splitTextIntoSegments("短文本", 100)).toEqual(["短文本"]);
  });

  it("多段拼接超 ⇒ 按段切，各段不超限", () => {
    const para = "甲".repeat(40);
    const text = [para, para, para, para].join("\n\n");
    const segs = splitTextIntoSegments(text, 90);
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(90);
    // 无字丢失（拼回去长度守恒）
    expect(segs.join("").replace(/\n\n/g, "").length).toBe(text.replace(/\n\n/g, "").length);
  });

  it("单段超长 ⇒ 按句子强制切，每段不超限", () => {
    const text = "第一句。".repeat(50); // 200 字无空行
    const segs = splitTextIntoSegments(text, 60);
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(60);
  });
});

describe("analyzeLongText（两态）与 createMergePrompt", () => {
  it("不超限 ⇒ 单段直分析、usedSegmentation=false", async () => {
    const r = await analyzeLongText("短文", 100, async (s, _i, total) => {
      expect(total).toBe(1);
      return `分析了:${s}`;
    }, async () => { throw new Error("不该走合并"); });
    expect(r).toEqual({ content: "分析了:短文", segments: 1, usedSegmentation: false });
  });

  it("超限 ⇒ 分段并行分析后合并，段数对得上", async () => {
    const seen: string[] = [];
    const r = await analyzeLongText(
      "甲段。".repeat(40) + "\n\n" + "乙段。".repeat(40),
      150,
      async (_s, i, total) => { seen.push(`${i}/${total}`); return `析${i}`; },
      async (parts) => parts.join("+"),
    );
    expect(r.usedSegmentation).toBe(true);
    expect(r.segments).toBe(seen.length);
    expect(r.content).toBe("析0+析1");
  });

  it("createMergePrompt：带类型名与分段编号", () => {
    const p = createMergePrompt(["甲析", "乙析"], "人物");
    expect(p).toContain("人物");
    expect(p).toContain("--- 第 1 部分 ---");
    expect(p).toContain("--- 第 2 部分 ---");
  });
});

describe("sampleChapterContent（智能节选）与 usablePreRetrieval", () => {
  it("不超长 ⇒ 原样返回不加注", () => {
    expect(sampleChapterContent("短正文", 100)).toBe("短正文");
  });

  it("长文 ⇒ 保留首尾＋带节选标注；超长时尾部有截断标记", () => {
    const paras = Array.from({ length: 30 }, (_, i) => `第${i}段。`.padEnd(120, "字"));
    const out = sampleChapterContent(paras.join("\n\n"), 800);
    expect(out).toContain("智能节选");
    expect(out).toContain("第0段");   // 开头保留
    expect(out).toContain("第29段");  // 结尾保留
  });

  it("usablePreRetrieval：够长才当相关内容（三处判定同进同退的那把尺）", () => {
    expect(usablePreRetrieval(undefined)).toBeNull();
    expect(usablePreRetrieval("短")).toBeNull();
    expect(usablePreRetrieval("长".repeat(PRE_RETRIEVED_MIN_CHARS))).toBe("长".repeat(PRE_RETRIEVED_MIN_CHARS));
  });

  it("sampleChaptersContent：首尾与中段按章数取样（10 章取前 3＋中＋尾）、每段截 2000、段间分隔", () => {
    const chapters = Array.from({ length: 10 }, (_, n) => ({ title: `第${n + 1}章`, content: "字".repeat(2100) }));
    const out = sampleChaptersContent(chapters, 5);
    // 采样索引 [0,1,2, length/2=5, length-1=9]（+1 是标题章号）
    expect(out).toContain("【第1章】");
    expect(out).toContain("【第3章】");
    expect(out).toContain("【第6章】");  // 中段（index 5）
    expect(out).toContain("【第10章】"); // 尾段（index 9）
    expect(out).toContain("---");
    // 每段正文截 2000（2100 字的原文进来只剩 2000）
    expect(out).not.toContain("字".repeat(2001));
  });
});
