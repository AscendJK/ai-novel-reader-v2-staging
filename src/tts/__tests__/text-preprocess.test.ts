import { describe, it, expect } from "vitest";
import { prepareTextForTTS, buildOrderedParaIndices, findChunkIndexByPara } from "../text-preprocess";

describe("prepareTextForTTS", () => {
  it("空内容返回空数组", () => {
    expect(prepareTextForTTS("")).toEqual([]);
    expect(prepareTextForTTS("   ")).toEqual([]);
    expect(prepareTextForTTS(null as unknown as string)).toEqual([]);
  });

  it("单段落不合并", () => {
    const result = prepareTextForTTS("这是一段测试文本，用来验证段落处理逻辑。");
    expect(result.length).toBe(1);
    expect(result[0].paragraphIndices).toEqual([0]);
    expect(result[0].paragraphBreaks).toEqual([0]);
  });

  it("过短段落被过滤（< 5 字）", () => {
    const result = prepareTextForTTS("短。\n这是一个正常的段落内容。");
    expect(result.length).toBe(1);
    expect(result[0].paragraphIndices).toEqual([1]);
  });

  it("相邻短段落被合并", () => {
    const result = prepareTextForTTS(
      "第一段内容大约有三十个字符左右。\n第二段内容也大约有三十个字符左右。"
    );
    expect(result.length).toBe(1);
    expect(result[0].paragraphIndices).toEqual([0, 1]);
    expect(result[0].paragraphBreaks.length).toBe(2);
  });

  it("足够长的段落不合并（合计 > 150 字）", () => {
    // 每段需要清理后超过 80 字，合计才 > 150
    const longP1 = "这是第一段非常非常长的内容用来测试段落合并的阈值判断逻辑是否正确。这段文字必须足够长才能确保两个段落合计超过一百五十个字符的合并限制阈值标准。我们来仔细数一数字数是不是真的够长了。";
    const longP2 = "这是第二段非常非常长的内容也用来测试段落合并的阈值判断逻辑是否正确。这段文字也必须足够长才能确保两个段落合计超过一百五十个字符的合并限制阈值标准。我们来仔细数一数字数。";
    const result = prepareTextForTTS(`${longP1}\n${longP2}`);
    expect(result.length).toBe(2);
    expect(result[0].paragraphIndices).toEqual([0]);
    expect(result[1].paragraphIndices).toEqual([1]);
  });

  it("超长单段落按句子拆分", () => {
    const longText = "这是用来测试超长段落拆分的句子内容。".repeat(20);
    const result = prepareTextForTTS(longText);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) {
      expect(chunk.text.length).toBeLessThanOrEqual(350);
    }
  });

  it("句子完整性：不会把一句话拆开朗读（小 chunk 上限）", () => {
    // 每句约 22 字，chunk 上限 30 → 相邻句子聚合到 ≤30 字，单句不拆
    const text = "他推开门走进来，屋里的灯光很暗。夜已经很深了，窗外的雨还在下个不停。月光洒在地板上，像一层薄薄的银纱。";
    const result = prepareTextForTTS(text, 30);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) {
      // 每个 chunk 都以句号结尾（整句结束），不包含半句
      expect(chunk.text.trim().endsWith("。")).toBe(true);
    }
    // 拼接后与原文一致（无内容丢失/无硬切）
    expect(result.map(c => c.text).join("")).toBe(text);
  });

  // 第八轮 P1#13 推翻「宁超不拆」：整句保留的旧契约在 server 引擎那头 >900 字直接 400
  // （前端重试 3 次后停在该段不动）、zipvoice 单任务长时间占满唯一 worker。现在超长单句
  // 按上限硬切（句内逗号优先），「句子完整」让位给「每片都在引擎上限内」。
  it("单句超过上限 ⇒ 按上限硬切，每片不超上限、拼回原文一字不丢", () => {
    // 38 字 > 上限 30：句号落在窗口内 ⇒ 第一片切在句号上
    const longSentence = "短句一号在这里结束。然后继续说一些别的内容把整句拖到三十个字以上去验证硬切。";
    const result = prepareTextForTTS(longSentence, 30);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) {
      expect(chunk.text.length, `片长 ${chunk.text.length} 超过上限`).toBeLessThanOrEqual(30);
    }
    expect(result.map((c) => c.text).join("")).toBe(longSentence);
    expect(result[0].text.endsWith("。"), "句号在窗口内 ⇒ 优先切在句尾标点上").toBe(true);
  });

  it("窗口内没有任何句读 ⇒ 按上限硬切（不再整句保留）", () => {
    const longSentence = "这是一个非常长的句子用来验证单个句子超过字数上限时不会被硬切开的处理逻辑是否正确运行。";
    const result = prepareTextForTTS(longSentence, 30);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) expect(chunk.text.length).toBeLessThanOrEqual(30);
    expect(result.map((c) => c.text).join("")).toBe(longSentence);
  });

  it("尾句短于 5 字不许丢：并进上一片，拼回仍与原文一致", () => {
    // 上一片已满（49 字 ≤ 上限 50），剩「走。」2 字：旧写法在 splitBySentence 末尾把 <5 字的残余直接丢掉
    // ⇒ 那句不朗读、paragraphIndices 少一格，而界面仍报"读完"。
    const text = `${"一".repeat(48)}。走。`;
    const result = prepareTextForTTS(text, 50);
    const joined = result.map((c) => c.text).join("");
    expect(joined, `尾句被吞掉：拼回少了 ${text.length - joined.length} 字`).toBe(text);
    expect(result.some((c) => c.text.includes("走。")), "尾句没进任何一片").toBe(true);
  });

  it("句子完整性：无句号的长段落按逗号切分，逗号片段不拆", () => {
    // 无句号段落（逗号分隔），chunk 上限 25 → 逗号片段聚合，不拆半句
    const text = "他站在那里，静静地看着熟睡中的女儿，心里涌起一阵说不清的温柔与愧疚，眼泪悄悄滑落";
    const result = prepareTextForTTS(text, 25);
    expect(result.length).toBeGreaterThan(1);
    // 聚合后的片段要么 ≤25 字，要么是单片段超过上限（整段保留）
    for (const chunk of result) {
      expect(chunk.text.length).toBeLessThanOrEqual(30);
    }
    expect(result.map(c => c.text).join("")).toBe(text);
  });

  it("段落索引与正文渲染一致：跨行 HTML 标签不合并段落", () => {
    // 正文渲染用 content.split(/\n+/) 的下标；prepareTextForTTS 必须给出相同下标。
    // 跨行标签（<p\nclass=...>）若在 split 前全局剥除会把两行合并成一段，
    // 导致索引错位、朗读高亮指向错误段落。逐段剥标签后段落数应与 split 一致。
    const content = "<p class=\"a\">第一段内容，测试跨行标签。\n第二段内容，也应该保留。\n<img src=\"x\">";
    const result = prepareTextForTTS(content, 300);
    const rawParas = content.split(/\n+/);
    // 被过滤的段落（空/过短）不在 chunk 中，但保留的段落索引必须与 split 下标一致
    const keptIndices = result.flatMap(c => c.paragraphIndices);
    for (const idx of keptIndices) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(rawParas.length);
    }
    // 有文本内容的段落（≥5 字）都应被保留且索引正确：
    // 第一段（去标签后）与第二段必须分别存在，且索引为 0 和 1
    const texts = result.map(c => c.text);
    expect(texts.some(t => t.includes("第一段内容"))).toBe(true);
    expect(texts.some(t => t.includes("第二段内容"))).toBe(true);
    // 第三行 <img> 被剥成空 → 过滤，不产生索引 2
    expect(keptIndices.every(i => i < 2)).toBe(true);
  });

  it("合并段落的 paragraphBreaks 记录分割点", () => {
    // 使用足够长的段落以确保合并后 breaks 有多个值
    const p1 = "这是第一段内容用来测试段落合并后的分割点记录功能。";
    const p2 = "这是第二段内容用来测试段落合并后的分割点记录功能。";
    const result = prepareTextForTTS(`${p1}\n${p2}`);
    // 两段合并（合计 < 150）
    expect(result.length).toBe(1);
    const chunk = result[0];
    // paragraphBreaks 应该有两个值：[0, 第二段起始位置]
    expect(chunk.paragraphBreaks.length).toBe(2);
    expect(chunk.paragraphBreaks[0]).toBe(0);
    expect(chunk.paragraphBreaks[1]).toBeGreaterThan(0);
    expect(chunk.paragraphBreaks[1]).toBeLessThan(chunk.text.length);
  });

  it("HTML 标签被清除", () => {
    const result = prepareTextForTTS("<p>这是段落内容</p>\n<b>加粗文字</b>");
    expect(result.length).toBeGreaterThan(0);
    expect(result[0].text).not.toContain("<p>");
    expect(result[0].text).not.toContain("</p>");
  });

  it("段落级模式（server 高亮）：每段独立成 chunk，不合并短段", () => {
    // 三段短段落：默认模式会合并（合计 < 150），段落级模式每段独立
    const text = "第一段内容。\n第二段内容。\n第三段内容。";
    const merged = prepareTextForTTS(text, 150);
    expect(merged.length).toBe(1); // 默认合并成 1 个 chunk
    expect(merged[0].paragraphIndices).toEqual([0, 1, 2]);

    const single = prepareTextForTTS(text, 150, true);
    expect(single.length).toBe(3); // 段落级：3 个独立 chunk
    expect(single[0].paragraphIndices).toEqual([0]);
    expect(single[1].paragraphIndices).toEqual([1]);
    expect(single[2].paragraphIndices).toEqual([2]);
    // 每个 chunk 的 breaks 只有 [0]（单段，起点即文本开头）
    expect(single.every(c => c.paragraphBreaks.length === 1 && c.paragraphBreaks[0] === 0)).toBe(true);
  });

  it("段落级模式：超长段落仍按句拆分，短段不合并", () => {
    const text = "短段落一。\n短段落二。\n这是第三段非常长的内容用来测试段落级模式下超长段落仍然会被正确拆分的逻辑是否正确运行。";
    const single = prepareTextForTTS(text, 30, true);
    // 前两段独立成 chunk；第三段超长按句子拆分
    expect(single[0].paragraphIndices).toEqual([0]);
    expect(single[1].paragraphIndices).toEqual([1]);
    for (const chunk of single) {
      expect(chunk.text.length).toBeLessThanOrEqual(350);
    }
  });

  it("引号替换为逗号", () => {
    const result = prepareTextForTTS('"你好"说他，"再见"说她。');
    expect(result.length).toBe(1);
    expect(result[0].text).not.toContain('"');
    expect(result[0].text).not.toContain('"');
  });

  it("过滤整段方括号包裹的装饰内容（朗读杂音来源）", () => {
    const result = prepareTextForTTS("[大家新年好]\n这是正文内容，长度足够参与朗读。");
    expect(result.length).toBe(1);
    expect(result[0].text).not.toContain("新年好");
    expect(result[0].paragraphIndices).toEqual([1]);
  });

  it("过滤常见网站残留标记（[本章完]等）", () => {
    const result = prepareTextForTTS("这是正文第一段，内容长度足够。\n[本章完]\n这是正文第二段，内容长度足够。");
    expect(result.length).toBeGreaterThan(0);
    const allText = result.map(c => c.text).join("");
    expect(allText).not.toContain("本章完");
    expect(allText).not.toContain("[");
    expect(allText).toContain("第一段");
    expect(allText).toContain("第二段");
  });

  it("装饰性分隔行（★ 归一化后无字）不进朗读（R3-5）", () => {
    // 网文常见的章节分隔行：清洗后长度 6，旧规则照收；进了引擎就被归一化成空
    // ▶ server 腿抛“文本为空”→ 重试 3 次后停在那一行；zipvoice 腿 0 样本 → 静默跳句
    const text = "这是正文第一段，长度足够参与朗读。\n★★★★★★\n这是正文第二段，长度足够参与朗读。";
    const result = prepareTextForTTS(text);
    expect(result.map(c => c.text).join("")).not.toContain("★");
    expect(result.flatMap(c => c.paragraphIndices)).toEqual([0, 2]);
  });

  it("纯 emoji 行也不进朗读（归一化后只剩空白）", () => {
    const text = "这是正文第一段，长度足够参与朗读。\n😀😀😀\n这是正文第二段，长度足够参与朗读。";
    const result = prepareTextForTTS(text);
    expect(result.map(c => c.text).join("")).not.toContain("😀");
    expect(result.flatMap(c => c.paragraphIndices)).toEqual([0, 2]);
  });

  it("删除行内方括号字符（避免 OOV 与“左括号”读音）", () => {
    const result = prepareTextForTTS("他收到[系统]提示，然后继续前行。");
    expect(result.length).toBe(1);
    expect(result[0].text).not.toContain("[");
    expect(result[0].text).not.toContain("]");
    expect(result[0].text).toContain("系统");
  });

  it("多个 chunk 的 paragraphIndices 递增", () => {
    const p1 = "第一段内容大约有一百个字符左右，用来测试长段落的处理逻辑是否正确运行。这是一段比较长的内容。";
    const p2 = "第二段内容大约有一百个字符左右，用来验证分段功能的正确性运行。这是另一段比较长的内容。";
    const p3 = "第三段内容大约有一百个字符左右，确保多段落处理没有问题运行。这是第三段比较长的内容。";
    const result = prepareTextForTTS(`${p1}\n${p2}\n${p3}`);
    for (const chunk of result) {
      expect(chunk.paragraphIndices.length).toBeGreaterThan(0);
      for (let j = 1; j < chunk.paragraphIndices.length; j++) {
        expect(chunk.paragraphIndices[j]).toBeGreaterThan(chunk.paragraphIndices[j - 1]);
      }
    }
  });

  describe("buildOrderedParaIndices（进度坐标映射）", () => {
    it("过滤短段落后，展开索引就是保留段落的原始索引", () => {
      // 原文 4 段，第 0 段（“嗯。”）和第 3 段（“好。”）< 5 字被过滤
      const content = "嗯。\n这是第一段正常内容，长度足够参与朗读。\n这是第二段正常内容，长度也足够参与朗读。\n好。";
      const chunks = prepareTextForTTS(content);
      const ordered = buildOrderedParaIndices(chunks);
      expect(ordered).toEqual([1, 2]);
      // 过滤后总数 = 展开数组长度，与原文段落数解耦（修复前会用 4 做分母）
      expect(ordered.length).toBe(2);
    });

    it("进度坐标不溢出：过滤后序号始终 < 总数", () => {
      const content = Array.from({ length: 30 }, (_, i) =>
        i % 5 === 0 ? `短${i}` : `第 ${i} 段内容，长度足够，用来验证进度坐标的一致性。`
      ).join("\n");
      const chunks = prepareTextForTTS(content);
      const ordered = buildOrderedParaIndices(chunks);
      // 过滤后总数
      const total = ordered.length;
      // 任意保留段落的过滤后序号 + 1 不超过总数（进度条不会 >100%）
      for (let idx = 0; idx < ordered.length; idx++) {
        const rawIdx = ordered[idx];
        const filteredIdx = ordered.indexOf(rawIdx);
        expect(filteredIdx).toBe(idx); // 有序且一一对应
        expect(filteredIdx + 1).toBeLessThanOrEqual(total);
      }
      expect(total).toBeLessThan(30); // 确认确实发生了过滤（有短段被剔除）
    });

    it("seek 映射：点击进度条位置能映射回正确的原始段落索引", () => {
      const content = Array.from({ length: 20 }, (_, i) =>
        i % 4 === 0 ? `短${i}` : `第 ${i} 段内容，长度足够用来验证 seek 映射的准确性。`
      ).join("\n");
      const chunks = prepareTextForTTS(content);
      const ordered = buildOrderedParaIndices(chunks);
      const total = ordered.length;
      // 模拟点击进度条中部（50% 位置）
      const targetFilteredIdx = Math.min(total - 1, Math.round(0.5 * (total - 1)));
      const targetPara = ordered[targetFilteredIdx];
      // 映射回的原始索引必须存在于 ordered 中（能正确恢复位置/高亮）
      expect(ordered.includes(targetPara)).toBe(true);
      expect(ordered.indexOf(targetPara)).toBe(targetFilteredIdx);
      // 且原始索引一定是一个真实段落的索引（>=0）
      expect(targetPara).toBeGreaterThanOrEqual(0);
    });
  });

  describe("findChunkIndexByPara（chunk 精确定位）", () => {
    // 直接构造 chunk 分组（不依赖 prepareTextForTTS 的合并行为，聚焦定位逻辑）：
    //   chunk0: [0,1]（合并组）
    //   chunk1: [2]（独立段）
    //   chunk2: [3,4]（合并组）
    const chunks = [
      { text: "第一段。第二段。", paragraphIndex: 0, paragraphIndices: [0, 1], paragraphBreaks: [0, 5] },
      { text: "第三段。", paragraphIndex: 2, paragraphIndices: [2], paragraphBreaks: [0] },
      { text: "第四段。第五段。", paragraphIndex: 3, paragraphIndices: [3, 4], paragraphBreaks: [0, 5] },
    ];

    it("定位到组内第一段", () => {
      expect(findChunkIndexByPara(chunks, 0)).toBe(0);
    });

    it("定位到组内中间段（修复跳组丢句）", () => {
      // 段落 1 在 [0,1] 组内：旧逻辑（只用组首比较）会跳到下一组，新逻辑应落在本组
      expect(findChunkIndexByPara(chunks, 1)).toBe(0);
    });

    it("定位到独立段落所在组", () => {
      expect(findChunkIndexByPara(chunks, 2)).toBe(1);
    });

    it("定位到组内末段", () => {
      expect(findChunkIndexByPara(chunks, 4)).toBe(2);
    });

    it("段落不存在（超出范围）时回退到最后一个 chunk", () => {
      expect(findChunkIndexByPara(chunks, 99)).toBe(2);
    });

    it("空 chunks 返回 -1", () => {
      expect(findChunkIndexByPara([], 0)).toBe(-1);
    });
  });
});

/**
 * 第七轮 P2：长段拆分的段落映射坐标系。
 * splitBySentence 对每句 trim() 后，旧形状用 trim 后的长度累计 charOffset——而
 * m.breaks 是合并前原文（含「。」分隔符）的坐标。句读后带空白（s+ 折叠成半角空格，
 * 全角空格 U+3000 也中）的文本两者必然漂移：拆分片段的 breaks 错位（高亮先指前一段
 * 再跳回）、paragraphIndices 多含上一段（totalParagraphs 虚高，出现过 91/90 的读数）、
 * seek 落点偏一段。判据：三段合并组（第一段内含「。 」）拆成两片后，第二片必须**恰好**
 * 覆盖它该覆盖的段落——首段不含第二段、段落数各归各。
 */
describe("长段拆分的段落映射坐标系（P2）", () => {
  it("句读后带空格：拆分片的 breaks 与本片文本对齐（不许指进上一片）", () => {
    // 触发形状：**单段**超上限、段内句读后带空白（\s+ 折叠后保留半角空格）——
    // splitBySentence 对每句 trim，旧形状按 trim 后长度累计偏移，而 breaks 是
    // 原文坐标：拆出的第二片 partStart 偏小，把第一片的 breaks 区间又扫一遍。
    // 多段合并组（150 内）里塞一个带句读空白的段，让整组超过上限走拆分：
    // 段 0=64 字（内含「。 」），段 1=70 字，段 2=60 字；上限 130 ⇒ 组内必拆两片，
    // 拆分点落在段 1 内部——旧形状（trim 后坐标累计）的 partStart 偏小，会把
    // 段 1 的 breaks 区间多带一段进来（idx 重复计段）。
    const S1 = "一".repeat(30) + "。 " + "二".repeat(31); // 64 字，内含句读空白
    const S2 = "三".repeat(70);
    const S3 = "四".repeat(60);
    const NL = String.fromCharCode(10);
    const text = S1 + NL + S2 + NL + S3;
    const chunks = prepareTextForTTS(text, 130);
    expect(chunks.length, "这条形状必须真的走长段拆分（判据自身别空转）").toBeGreaterThanOrEqual(2);

    const seen = new Map<number, number>();
    for (const c of chunks) for (const i of c.paragraphIndices) seen.set(i, (seen.get(i) ?? 0) + 1);
    for (const [i, n] of seen) expect(n, "段 " + i + " 被计了 " + n + " 次＝坐标系漂移").toBe(1);
    for (const c of chunks) {
      expect(c.paragraphBreaks[0], "每片的段落映射必须从本片文本的段落起点（0）起算——偏了就是高亮指进上一片").toBe(0);
      for (let i = 1; i < c.paragraphBreaks.length; i++) {
        expect(c.paragraphBreaks[i], "breaks 必须递增（段落映射单调）").toBeGreaterThan(c.paragraphBreaks[i - 1]);
      }
    }
  });
});

// 第八轮 P1#13：超长单句「宁超不拆」的旧形状——server 引擎 >900 字直接 400（前端重试
// 3 次后停在该段不动）、zipvoice 单任务长时间占满唯一 worker。硬切后每片必须在上限内。
describe("超长单句硬切（第八轮 P1#13）", () => {
  it("无句读的 1200 字单句 ⇒ 每片不超过上限、拼回原文一字不丢", () => {
    const text = "长".repeat(1200);
    const chunks = prepareTextForTTS(text, 900);
    expect(chunks.length, "整句一个 chunk＝server 900 闸必拒").toBeGreaterThan(1);
    for (const c of chunks) expect(c.text.length, `片长 ${c.text.length} 超过引擎上限`).toBeLessThanOrEqual(900);
    expect(chunks.map((c) => c.text).join("")).toBe(text);
  });

  it("带逗号的超长句 ⇒ 优先切在句内逗号上，仍不超上限", () => {
    const text = "他沿着山道一路向北走去，".repeat(80); // 12 字 × 80 = 960
    const chunks = prepareTextForTTS(text, 900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(900);
    expect(chunks.map((c) => c.text).join("")).toBe(text);
    // 能切在逗号上就别硬切：第一片应以逗号收尾
    expect(chunks[0].text.endsWith("，")).toBe(true);
  });

  it("对照臂：普通短句不受影响（仍然整句成片）", () => {
    const chunks = prepareTextForTTS("这是一句正常的短句。", 900);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("这是一句正常的短句。");
  });
});
