/**
 * TTS 输入归一化（词表清洗）。
 *
 * 这里自成一块、不依赖任何引擎：zipvoice（浏览器）与 server（服务端）两条腿共用，
 * `text-preprocess` 也要用它判断"这一段清洗完还剩不剩字"。
 * 放进 zipvoice-engine 会让 text-preprocess 顺带拖进 worker/缓存那套模块，故单独拆出。
 */

/**
 * 清洗 TTS 输入文本：删除/替换词表（lexicon）中不存在的装饰性符号，
 * 避免 worker 打印大量 "Ignore OOV" 警告。
 * 与 text-preprocess.prepareTextForTTS 的清洗语义保持一致：
 * 引号/书名号/破折号 → 逗号（保留停顿感），省略号/杂项 → 空格。
 * 保留句读标点（，。！？；：、）——它们用于韵律控制且在词表中。
 */
export function normalizeText(text: string): string {
  return text
    // 删除孤立代理项（未配对的 \ud800-\udfff，损坏的小说源数据；JSON 传输/服务端 pybind11 会失败）
    // 用回调手动判断：高代理项后无低代理项、低代理项前无高代理项 → 孤立删除；合法代理对（如 emoji）保留
    // ⚠️ 不能用 lookahead/lookbehind：JS 正则对代理项对的 lookbehind 判定有 bug，会误删合法低代理项
    .replace(/[\uD800-\uDFFF]/g, (m, offset, str) => {
      const code = m.charCodeAt(0);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = str.charCodeAt(offset + 1);
        return next >= 0xdc00 && next <= 0xdfff ? m : "";
      }
      const prev = str.charCodeAt(offset - 1);
      return prev >= 0xd800 && prev <= 0xdbff ? m : "";
    })
    // 删除 U+FFFD 替换字符（�，损坏的小说源数据标记；Kokoro 词表无此字符，
    // 会把每个 � 读成一串怪音，造成中英混合胡话）
    .replace(/\uFFFD/g, "")
    // 中文/英文引号：词表无此字符，替换为逗号（与 prepareTextForTTS 一致，保留停顿）
    .replace(/[“”‘’"']/g, "，")
    // 书名号、括号类装饰符号 → 逗号（保留停顿）；英文方括号 [] 删除（行内装饰）
    .replace(/[《》〈〉「」『』【】〔〕]/g, "，")
    .replace(/[[\]]/g, "")
    // 省略号/间隔号/波浪线等 → 空格（保留停顿感）；破折号 → 逗号（与 prepareTextForTTS 一致）
    .replace(/[…·・〜～~]/g, " ")
    .replace(/[—–]/g, "，")
    // 杂项符号：竖线、下划线、星号、反引号、反斜杠等
    .replace(/[|_`*\\^]/g, " ")
    // emoji 等装饰符号（词表无此字符）；u 标志按码点匹配，
    // eslint 的 no-misleading-character-class 对 emoji 组合字符误报，此处按码点替换是预期行为
    // eslint-disable-next-line no-misleading-character-class
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, " ")
    // 全角字母 Ａ-Ｚ ａ-ｚ → 映射回 ASCII（实测全角字母被 espeak-ng 逐字乱读，映射后正常）
    .replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, (m) => String.fromCharCode(m.charCodeAt(0) - 0xfee0))
    // 白名单过滤（最后防线）：Kokoro 词表外字符不会被跳过，而是被 espeak-ng
    // 硬拼成一串怪音（症状：内容乱读、中英混合、时长膨胀）。只保留实测能正确
    // 朗读的字符（ASCII、Latin-1 字母/常用符号、CJK 统一表意、中文标点、
    // 全角标点/数字），其余（U+FFFD、CJK 兼容/扩展、假名、々〇、带圈字符、
    // 罗马数字、emoji、©®¤¨¬±、数学/箭头符号等）统一替换为空格保留停顿。
    .replace(/[^\u0020-\u007E\u00A2\u00A3\u00A5-\u00A7\u00AA\u00B0\u00B5-\u00B7\u00BA\u00C0-\u00FF\u2013\u2014\u2018-\u201D\u2022\u2026\u2027\u203B\u3001\u3002\u3008-\u3011\u3014\u3015\u301C\u303F\uFF01-\uFF19\uFF1A-\uFF1F\uFF3B-\uFF40\uFF5B-\uFF5E\u4E00-\u9FFF]/gu, " ")
    // 连续标点清理：标点后紧跟的逗号删除（如 "：，" → "："，"。，" → "。"），
    // 避免引号替换产生双标点朗读停顿异常
    .replace(/([，。！？；：、])(\s*，)+/g, "$1")
    // 压缩连续空白（含全角空格 U+3000）
    .replace(/\s+/g, " ")
    .trim();
}

/** 归一化之后还剩不剩字：剩空则两条腿都会出问题（server 抛"文本为空"、zipvoice 出 0 样本静默跳句） */
export function hasSpeakableText(text: string): boolean {
  return normalizeText(text).length > 0;
}
