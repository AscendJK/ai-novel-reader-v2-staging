import type { Novel } from "./types";

export { type Novel, type Chapter, type ParseResult, type ParserOptions } from "./types";

function uuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    try { return crypto.randomUUID(); } catch { /* fall through */ }
  }
  // Fallback for environments without crypto.randomUUID
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * 书的身份＝**那份字节本身**（口径丁，制作人 2026-10-10 拍：①本机旧库②后端③已发包④旧 `.json` 备份全不兼容）。
 *
 * 为什么不用随机 UUID：`uuid()` 造的那串是"这台机器上这一次导入"的编号，跟"这本书是什么"无关——
 * 同一本在两台设备上各有一串，于是云端那六类格子只能靠「第几章」跨设备说话，回到本机要重映射，
 * 对不上的那条在界面上连个落点都没有（`docs/云端书库方案.md` §45.8）。派生 id 之后两边天然同 id，
 * 那一整层（认亲改名、索引重映射）从根上不需要了。
 *
 * 接受的代价：改一个字节（换个编码另存、补一章、EPUB 重新打包）＝这本书换了身份，
 * 旧行留在库里。制作人在口径阶段明说接受。
 *
 * @param contentHash 那份字节的 sha256（`src/cloud/content-hash.ts`，与云端 `content_hash` 同一只手算的）
 */
export function createNovel(
  parseResult: import("./types").ParseResult,
  fileName: string,
  fileFormat: "txt" | "epub",
  contentHash: string,
): Novel {
  // 不许悄悄退回随机串：两制并存正是这批要消灭的东西——宁可不入库，也不给书架留一本"按名字猜"的书
  if (!/^[0-9a-f]{64}$/.test(contentHash)) {
    throw new Error("算不出这份文件的指纹（sha256），这本没有入库");
  }
  const novelId = contentHash;
  return {
    id: novelId,
    // 优先使用解析结果中的标题（EPUB 从 OPF 元数据提取），无则回退到文件名
    title: (parseResult.title && parseResult.title.trim())
      ? parseResult.title.trim()
      : fileName.replace(/\.[^.]+$/, "").replace(/^《/, "").replace(/》$/, ""),
    author: parseResult.author,
    fileName,
    fileFormat,
    totalChars: parseResult.totalChars,
    chapterCount: parseResult.chapters.length,
    contentHash,
    chapters: parseResult.chapters.map((ch, i) => ({
      // 章的身份＝这本书＋第几章（与 `server/routes/novels.js:92` 补的那一枚同一个形状）
      id: `${novelId}-ch${i}`,
      novelId,
      index: i,
      title: ch.title || `第${i + 1}章`,
      content: ch.content,
      startOffset: 0,
      endOffset: ch.content.length,
    })),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export { uuid };
