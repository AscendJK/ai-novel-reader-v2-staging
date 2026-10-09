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
  /** 原文内容的 sha256（口径 ㉜：书架上"同一本"只认它，不认文件名）。由上云/取回那条链填，导入时为 undefined */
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
