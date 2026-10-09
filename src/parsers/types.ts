export interface Chapter {
  id: string;
  novelId: string;
  index: number;
  title: string;
  content: string;
  startOffset: number;
  endOffset: number;
}

export interface NovelMeta {
  id: string;
  title: string;
  author?: string;
  fileName: string;
  fileFormat: "txt" | "epub";
  totalChars: number;
  chapterCount: number;
  createdAt: number;
  updatedAt: number;
  /** 原文内容的 sha256（口径 ㉜：书架上"同一本"只认它，不认文件名）。口径丁之后它**同时是这本书的 id**，导入那一刻就填 */
  contentHash?: string;
}

export interface Novel extends NovelMeta {
  chapters: Chapter[];
}

export interface ParseResult {
  title: string;
  author?: string;
  chapters: { title: string; content: string }[];
  totalChars: number;
}

export interface ParserOptions {
  encoding?: string;
  onProgress?: (percent: number) => void;
}
