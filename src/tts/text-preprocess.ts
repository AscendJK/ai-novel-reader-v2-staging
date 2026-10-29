/**
 * TTS 文本预处理
 * 将小说章节内容分割为适合 TTS 朗读的段落
 * 保留原始段落索引 + 段落分割点用于 UI 逐段高亮
 */

import { hasSpeakableText } from "./normalize-text";

export interface TTSChunk {
  text: string;
  paragraphIndex: number;        // 组内第一段的原始索引（兼容旧字段）
  paragraphIndices: number[];    // 组内所有段落的原始索引
  paragraphBreaks: number[];     // 每个段落在合并文本中的起始字符位置（用于 onboundary 追踪）
}

/**
 * 由 chunks 构建“过滤后保留的原始段落索引”有序数组。
 * 进度条/段数显示/seek 统一用该数组中的位置（过滤后序号，0-based）作为坐标，
 * 与正文高亮使用的原始段落索引解耦，避免过滤短段落后出现 90/80 段、进度 >100% 的错位。
 */
export function buildOrderedParaIndices(chunks: TTSChunk[]): number[] {
  return chunks.flatMap(c => c.paragraphIndices);
}

/**
 * 按“原始段落索引”定位所在 chunk。
 * 优先匹配包含该段落的 chunk（组内任意段）；找不到（如段落已被过滤）时
 * 回退到第一个起点 >= paraIndex 的 chunk；再无则回退最后一个。
 * 用于位置恢复 / seek 跳转：避免只用组内第一段比较导致跳到下一组丢句。
 */
export function findChunkIndexByPara(chunks: TTSChunk[], paraIndex: number): number {
  if (chunks.length === 0) return -1;
  // 1) 包含该段落的 chunk（paraIndex 落在 [组首, 组尾] 区间内）
  const contain = chunks.findIndex(c =>
    paraIndex >= c.paragraphIndex &&
    paraIndex <= c.paragraphIndices[c.paragraphIndices.length - 1]
  );
  if (contain >= 0) return contain;
  // 2) 回退：第一个起点 >= paraIndex 的 chunk
  const next = chunks.findIndex(c => c.paragraphIndex >= paraIndex);
  if (next >= 0) return next;
  // 3) 兜底：最后一个 chunk
  return chunks.length - 1;
}

/**
 * 将章节文本分割为适合 TTS 的段落
 * - 按自然段落分割
 * - 过滤过短段落（< 5 字）
 * - 合并相邻短段落减少 utterance 数量（singleParagraphPerChunk=true 时跳过合并，每段独立成 chunk）
 * - 超长段落按句号拆分
 * - 清理特殊字符
 * - paragraphBreaks 供移动端基于时间估算的段落追踪回退
 *
 * @param singleParagraphPerChunk 段落级生成：每个 chunk 恰好一个段落（用于 server 引擎精确高亮；
 *   chunk 边界 = 段落边界，高亮零估算误差）。zipvoice 推理慢仍需合并摊薄成本，保持 false。
 */
export function prepareTextForTTS(
  content: string,
  maxChunkLength: number = 300,
  singleParagraphPerChunk: boolean = false,
): TTSChunk[] {
  if (!content || content.trim().length === 0) return [];

  // 步骤1: 清洗每个段落，保留原始索引
  // 注意：必须先按原始换行 split，再逐段剥 HTML 标签——
  // 若在 split 前全局剥标签，跨行标签（如 <p\nclass=...>）内的换行会被
  // 一并删除导致相邻段落合并，段落索引与正文渲染（content.split(/\n+/)）
  // 错位，朗读高亮会指向错误段落。逐段剥则段落数与正文严格一致。
  const cleaned = content
    .split(/\n+/)
    .map((p, i): { text: string; index: number } | null => {
      const text = p
        .replace(/<[^>]*>/g, "") // 去除 HTML 标签（逐段剥，不影响段落数）
        .replace(/\s+/g, " ") // 合并连续空白
        .replace(/["""]/g, "，") // 引号替换为逗号停顿
        .replace(/[''']/g, "，")
        .replace(/\s*[—–]\s*/g, "，") // 破折号替换为逗号停顿
        .replace(/[《》〈〉]/g, "，") // 书名号替换为逗号停顿
        // 连续标点清理：标点后紧跟的逗号删除（"：，" → "："），与 zipvoice-engine.normalizeText 一致
        .replace(/([，。！？；：、])(\s*，)+/g, "$1")
        .trim();
      // 过滤整段由方括号包裹的装饰性内容（作者的话/网站标记/占位符，
      // 如 "[大家新年好]"、"[本章完]"、"[]"）。这类内容不属于正文，
      // 朗读出来就是正文里的“杂音”。
      if (/^\[[^[\]]{1,40}\]$/.test(text)) return null;
      return {
        // 删除行内方括号：matcha-tts 词表无此字符（OOV 警告），
        // 且浏览器 TTS 会把 "[" 读成“左方括号”。
        text: text.replace(/[[\]]/g, ""),
        index: i,
      };
    })
    // 过滤过短段落；再滤掉"长度够、归一化后却是空"的装饰行（如 `★★★★★★`、整行 emoji）——
    // 这类行进了引擎两腿都出事：server 抛"文本为空"重试后停在那一行、zipvoice 出 0 样本静默跳句
    .filter((p): p is { text: string; index: number } => p !== null && p.text.length >= 5 && hasSpeakableText(p.text));

  if (cleaned.length === 0) return [];

  // 步骤2: 合并相邻短段落（合计 < 150 字），记录段落分割点。
  // 段落级模式（server 精确高亮）跳过合并：每段独立成 chunk，chunk 边界 = 段落边界
  interface MergedGroup {
    text: string;
    indices: number[];
    breaks: number[]; // 每个段落在 text 中的起始字符位置
  }
  const merged: MergedGroup[] = [];
  if (singleParagraphPerChunk) {
    for (const p of cleaned) {
      merged.push({ text: p.text, indices: [p.index], breaks: [0] });
    }
  } else {
    let buffer = "";
    let bufferIndices: number[] = [];
    let bufferBreaks: number[] = [0];

    for (const p of cleaned) {
      if (buffer.length > 0 && buffer.length + p.text.length + 1 < 150) {
        // 合并到当前缓冲区
        bufferBreaks.push(buffer.length + 1); // +1 for "。" separator
        bufferIndices.push(p.index);
        buffer += "。" + p.text;
      } else {
        // 输出当前缓冲区
        if (buffer.length > 0) {
          merged.push({ text: buffer, indices: [...bufferIndices], breaks: [...bufferBreaks] });
        }
        buffer = p.text;
        bufferIndices = [p.index];
        bufferBreaks = [0];
      }
    }
    if (buffer.length > 0) {
      merged.push({ text: buffer, indices: [...bufferIndices], breaks: [...bufferBreaks] });
    }
  }

  // 步骤3: 拆分超长段落（拆分后的各片段共享同一组段落索引）
  const chunks: TTSChunk[] = [];
  for (const m of merged) {
    if (m.text.length <= maxChunkLength) {
      chunks.push({
        text: m.text,
        paragraphIndex: m.indices[0],
        paragraphIndices: m.indices,
        paragraphBreaks: m.breaks,
      });
    } else {
      // 长段落拆分：按句子边界切分。**返回原始跨度**：句子会被 trim（句读后的空白），
      // 若用 trim 后的长度累计偏移，与 m.breaks 的原文坐标系必然漂移——拆分片段的
      // paragraphBreaks 错位（高亮先指前一段再跳回）、paragraphIndices 多含上一段
      // （totalParagraphs 虚高）、seek 落点偏一段（第七轮 P2）
      const parts = splitBySentence(m.text, maxChunkLength);
      // 计算每个 part 覆盖哪些段落（偏移按**原始跨度**累计，与 breaks 同一坐标系）
      let charOffset = 0;
      for (const part of parts) {
        const partStart = charOffset;
        const partEnd = charOffset + part.raw.length;
        // 找到起始和结束的段落索引
        let startPara = 0;
        let endPara = m.breaks.length - 1;
        for (let i = 0; i < m.breaks.length; i++) {
          if (m.breaks[i] <= partStart) startPara = i;
          if (m.breaks[i] < partEnd) endPara = i;
        }
        // 平移到本片坐标后**成对剔除**落在本片文本之外的段落：trim 吃掉的前导空白
        // 会把起点段落推到负坐标（本片文本从它的中后部起），那种段落不归这一片——
        // 只滤 break 不滤 indices 的话段 0 会被重复计（totalParagraphs 虚高的根）。
        const textLen = part.text.length;
        const pairs: { index: number; br: number }[] = [];
        for (let i = startPara; i <= endPara; i++) {
          const br = m.breaks[i] - partStart - (part.raw.length - part.raw.trimStart().length);
          if (br >= 0 && br < textLen) pairs.push({ index: m.indices[i], br });
        }
        if (pairs.length === 0) pairs.push({ index: m.indices[startPara], br: 0 });
        chunks.push({
          text: part.text,
          paragraphIndex: pairs[0].index,
          paragraphIndices: pairs.map((p) => p.index),
          paragraphBreaks: pairs.map((p) => p.br),
        });
        charOffset += part.raw.length;
      }
    }
  }

  return chunks;
}

/**
 * 按句子边界拆分长段落
 * 优先按句号拆分，无标点时按逗号分割；
 * 保证句子完整：单个句子超过 maxLength 时整句独立成一个 chunk（宁超不拆），
 * 不会把一句话硬切成两段朗读。
 *
 * 返回**原始跨度**（raw）+ 清洗后的文本（text）：调用方按 raw.length 累计偏移才能与
 * m.breaks 的原文坐标系对齐——句子 trim 掉的前导空白不再让后续片的段落映射漂移
 * （第七轮 P2）。
 */
function splitBySentence(text: string, maxLength: number): { raw: string; text: string }[] {
  // 按中文句号、问号、叹号、分号分割
  let sentences = text.split(/(?<=[。！？；\n])/);

  // 如果只有一段（无句号等），按逗号分割
  if (sentences.length <= 1) {
    sentences = text.split(/(?<=[，,])/);
  }

  const parts: { raw: string; text: string }[] = [];
  let currentRaw = "";

  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    // 单句超过上限：按上限硬切（第八轮 P1#13）。旧形状「宁超不拆」整句独立成 chunk——
    // server 引擎 >900 字直接 400（前端重试 3 次后停在该段不动）、zipvoice 单任务长时间
    // 占满唯一 worker。优先切在窗口内最后一个逗号（朗读停顿自然），窗口内没有逗号才按上限切。
    if (sentence.length > maxLength) {
      if (currentRaw.trim().length > 0) parts.push({ raw: currentRaw, text: currentRaw.trim() });
      currentRaw = "";
      let rest = raw;
      while (rest.trim().length > maxLength) {
        const window = rest.slice(0, maxLength + 1);
        let cut = -1;
        // 优先切在窗口内最后一个句读上（句尾标点 > 逗号：TTS 停顿最自然）
        for (let i = window.length - 1; i >= 1; i--) {
          if (/[。！？；,，]/.test(window[i])) { cut = i + 1; break; }
        }
        if (cut <= 0) cut = maxLength;
        parts.push({ raw: rest.slice(0, cut), text: rest.slice(0, cut).trim() });
        rest = rest.slice(cut);
      }
      if (rest.trim().length > 0) parts.push({ raw: rest, text: rest.trim() });
      continue;
    }
    if ((currentRaw + raw).trim().length > maxLength && currentRaw.length > 0) {
      parts.push({ raw: currentRaw, text: currentRaw.trim() });
      currentRaw = raw;
    } else {
      currentRaw += raw;
    }
  }

  if (currentRaw.trim().length > 0) {
    const tail = currentRaw.trim();
    // 短尾句不单开一片，但**不能丢掉**（旧写法 `<5` 直接不 push＝那句永不朗读、段落索引少一格）：并进上一片
    if (tail.length >= 5 || parts.length === 0) parts.push({ raw: currentRaw, text: tail });
    else {
      const last = parts[parts.length - 1];
      parts[parts.length - 1] = { raw: last.raw + currentRaw, text: last.text + tail };
    }
  }

  return parts;
}
