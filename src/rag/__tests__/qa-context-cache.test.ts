/**
 * 清向量的那一只手，必须把"追问装配好的那段检索正文"一起清掉（R3-15）
 *
 * 症状：同一份文件换一种解析形状重导（章节切法变了），导入那一条路会 `clearCache(novel.id)`
 * 把内存索引与 `db.ragCache` 都清掉，可追问缓存住在 `useSummarizer` 的模块层里，没人清它。
 * 于是同话题的下一问命中 `keywordOverlap > 0.5`，照样装配**上一回那叠正文段**去问模型——
 * 那些段落引用的是旧的章节切法，界面上看不出任何异常，答案却是在讲另一套章节号。
 *
 * 修法是把缓存搬到向量那一层、由 `clearCache` 一起清，所以判据判的是**这一条接线**：
 * 三条各打 `clearCache` 的一个分支（整本／单引擎／全站）。
 *
 * 刀 KR3-15：只把 `src/rag/index.ts` 退回 HEAD（新模块与 `useSummarizer` 的引用都留着）⇒
 * 三条红在"缓存还在"上。留着一个只有断言、没有接线的模块不算被修过——那正是这一格本来的样子。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

/** Dexie 那一侧真被调成了什么：`where(索引名).equals(值).delete()` 这条链少给一层就会抛在 try 里被咽掉 */
const dbCalls = vi.hoisted(() => [] as string[]);

vi.mock("@/db/database", () => ({
  sharedDB: {
    ragCache: {
      delete: vi.fn(async (key: string) => { dbCalls.push(`delete:${key}`); }),
      where: vi.fn((index: string) => ({
        equals: vi.fn((value: string) => ({
          delete: vi.fn(async () => { dbCalls.push(`where.${index}=${value}`); }),
        })),
      })),
      clear: vi.fn(async () => { dbCalls.push("clear"); }),
    },
  },
}));
vi.mock("@/rag/rag-cache-utils", () => ({
  updateRagCacheSize: vi.fn(async () => undefined),
  updateAccessTime: vi.fn(async () => undefined),
  onCacheEviction: vi.fn(),
  enforceIndexedDBQuota: vi.fn(async () => undefined),
}));

import { clearCache } from "../index";
import { qaContextCache } from "../qa-context-cache";

const entry = (question: string, text: string) => ({ question, text, followUps: 1 });

beforeEach(() => {
  qaContextCache.clear();
  dbCalls.length = 0;
});

describe("clearCache 的三个分支都要把追问缓存一起作废", () => {
  it("清整本：那一本没了，别本原样留着", async () => {
    qaContextCache.set("A", entry("令狐冲在第几章出场", "旧切法的第 3 章那一段"));
    qaContextCache.set("B", entry("岳不群是谁", "另一本的段落"));
    await clearCache("A");
    expect(qaContextCache.has("A"), "索引都清了还留着装配好的正文段，下一问就在引用旧章节号").toBe(false);
    expect(qaContextCache.get("B")?.text).toBe("另一本的段落");
    // 顺手钉住"Dexie 那一半真的走了"：这一句没了，上面两条可以在整支 clearCache 悄悄抛错的情况下照样绿
    expect(dbCalls).toContain("where.novelId=A");
  });

  it("只清一个引擎：那一本同样作废（那段文字可能就是这台引擎捞出来的）", async () => {
    qaContextCache.set("A", entry("任盈盈", "A 本的段落"));
    await clearCache("A", "bge");
    expect(qaContextCache.has("A")).toBe(false);
    expect(dbCalls).toContain("delete:A-bge");
  });

  it("全站清：一家都不留", async () => {
    qaContextCache.set("A", entry("甲", "段落甲"));
    qaContextCache.set("B", entry("乙", "段落乙"));
    await clearCache();
    expect(qaContextCache.size).toBe(0);
    expect(dbCalls).toContain("clear");
  });
});
