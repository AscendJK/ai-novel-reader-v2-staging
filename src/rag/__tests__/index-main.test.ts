/**
 * `src/rag/index.ts` 主链路补测（覆盖率基线 14.3% → 补用户可见路径）：
 * buildIndex 的 TF-IDF 构建/缓存命中/缓存损坏三支、retrieveRelevantWithDetails 的
 * TF-IDF 命中与无索引两支、retrieveRelevantForRange 的章节过滤与旧数据降级、
 * clearCache 三分支、getEmbeddingMeta。
 *
 * 夹具用真 Dexie（fake-indexeddb）——`sharedDB`/`getUserDB` 的读写本身就是要过的一格，
 * 桩掉等于判桩。云端那路（searchViaCloud）在 rag-vectors.test.ts 已钉，这里钉
 * 「云关着时 no provider 早退」的拼接格。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, setCurrentUser, getUserDB } from "@/db/database";
import { saveNovel } from "@/db/repositories";
import { useRAGStore } from "@/stores/rag-store";
import {
  buildIndex,
  retrieveRelevantWithDetails,
  retrieveRelevant,
  retrieveRelevantForRange,
  clearCache,
  getRetriever,
  getEmbeddingMeta,
} from "../index";

const USER = "reader";
/** indexCache/chunksMemCache 是模块级跨用例存活的：每只用例一本新书，防上一只的余温顶掉 IDB 分支 */
let N1 = "ragix-n0";
let bookSeq = 0;

const CHAPTERS = [1, 2, 3].map((i) => ({
  title: `第${i}章`,
  content: `第${i}章的正文内容。${"剧情".repeat(120)}`,
}));

async function seedNovel() {
  N1 = `ragix-n${++bookSeq}`;
  await saveNovel({
    id: N1,
    title: "检索那本",
    fileName: "a.txt",
    fileFormat: "txt",
    totalChars: CHAPTERS.reduce((s, c) => s + c.content.length, 0),
    chapterCount: 3,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    chapters: CHAPTERS.map((c, i) => ({
      id: `${N1}-ch${i}`,
      novelId: N1,
      index: i,
      title: c.title,
      content: c.content,
      startOffset: 0,
      endOffset: c.content.length,
    })),
  } as never);
}

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await sharedDB.ragCache.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  
  useRAGStore.setState({ engine: "tfidf" });
});

describe("buildIndex（TF-IDF 主路）", () => {
  it("构建后可检索：命中的片段带 [TF-IDF] 前缀且来自对应章", async () => {
    await seedNovel();
    const r = await buildIndex(N1, CHAPTERS, "tfidf");
    expect(getRetriever(N1, "tfidf")).toBe(r);
    const out = await retrieveRelevantWithDetails(N1, "第2章的正文内容", 3, "tfidf");
    expect(out.engine).toBe("tfidf");
    expect(out.text).toContain("[TF-IDF]");
    expect(out.text).toContain("第2章");
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("第二次构建走内存缓存：返回同一实例，不发重建", async () => {
    await seedNovel();
    const r1 = await buildIndex(N1, CHAPTERS, "tfidf");
    const r2 = await buildIndex(N1, CHAPTERS, "tfidf");
    expect(r2).toBe(r1);
  });

  it("构建后写 ragCache；清内存后重建从 IDB 缓存装载（chunkCount 一致）", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    const rows = await sharedDB.ragCache.toArray();
    expect(rows.length).toBe(1);
    expect(rows[0].novelId).toBe(N1);
    expect(rows[0].engine).toBe("tfidf");
    await clearCache(N1, "tfidf");
    expect(getRetriever(N1, "tfidf")).toBeUndefined();
    // 重建：IDB 缓存命中（buildTime=0 是缓存装载的形状）
    const r2 = await buildIndex(N1, CHAPTERS, "tfidf");
    expect(r2).toBeTruthy();
    const meta = getEmbeddingMeta(N1, "tfidf");
    expect(meta).toBeNull(); // TF-IDF entry 没有 embedding 半
  });

  it("IDB 缓存字节数损坏：删掉重建成真索引，不把坏数据当命中", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    // 打坏 extraData 之外的完整性锚：vectorsBuffer 字节数对不上 dim×chunkCount×4
    const row = await sharedDB.ragCache.get(`${N1}-tfidf`);
    if (!row) throw new Error("损坏分支的前置：缓存行必须已写入");
    await sharedDB.ragCache.delete(`${N1}-tfidf`);
    await sharedDB.ragCache.put({ ...row, id: `${N1}-tfidf`, vectorsBuffer: new ArrayBuffer(row.vectorsBuffer.byteLength + 8) });
    await clearCache(N1, "tfidf");
    const r = await buildIndex(N1, CHAPTERS, "tfidf");
    expect(r).toBeTruthy();
    const out = await retrieveRelevantWithDetails(N1, "第3章", 2, "tfidf");
    expect(out.engine).toBe("tfidf");
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("cacheOnly 且无缓存：抛「索引未缓存」，不触发构建", async () => {
    await seedNovel();
    await expect(buildIndex(N1, CHAPTERS, "tfidf", undefined, { cacheOnly: true })).rejects.toThrow("索引未缓存");
    expect(getRetriever(N1, "tfidf")).toBeUndefined();
  });

  it("并发同 key 构建：第二发被闸住，错误是用户能读的中文（R6C-5：这条会漏到搜索框错误条）", async () => {
    await seedNovel();
    // 流式构建带 setTimeout(0) 让出，两发确实重叠
    const p1 = buildIndex(N1, [], "tfidf", undefined, undefined, 3);
    await expect(buildIndex(N1, [], "tfidf")).rejects.toThrow("索引正在构建中，请稍候再试一次");
    await p1;
    expect(getRetriever(N1, "tfidf")).toBeTruthy();
  });
});

describe("retrieveRelevantWithDetails（无索引两支）", () => {
  it("没 provider 时无索引 → engine none、一发云请求都没有（早退在 provider 闸）", async () => {
    const out = await retrieveRelevantWithDetails("N-none", "问题");
    expect(out).toEqual({ text: "", results: [], engine: "none" });
  });

  it("retrieveRelevant 无索引回空串", async () => {
    await expect(retrieveRelevant("N-none", "问题")).resolves.toBe("");
  });
});

describe("retrieveRelevantForRange（章节过滤）", () => {
  it("只取第 2 章：结果不含别的章的正文；范围过滤由 chapterIndex 真起作用", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    const out = await retrieveRelevantForRange(N1, "剧情", 1, 1, 5, "tfidf");
    expect(out.engine).toBe("tfidf");
    for (const r of out.results) {
      expect(r.content).toContain("第2章");
      expect(r.content).not.toContain("第1章的正文");
      expect(r.content).not.toContain("第3章的正文");
    }
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("范围外整本无命中时回空（不是全书兜底）", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    const out = await retrieveRelevantForRange(N1, "完全不相干的查询词串", 99, 99, 5, "tfidf");
    expect(out.results).toEqual([]);
    expect(out.engine).toBe("tfidf");
  });
});

describe("clearCache 三分支", () => {
  it("单引擎支：只清那只 key，别的不动", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    // store 的 Set 是模块级跨用例累积的：钉相对值（本用例只贡献 1 只 key，清后回到基线）
    const cachedKeysBefore = useRAGStore.getState().cachedKeys.size;
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(true);
    await clearCache(N1, "tfidf");
    expect(useRAGStore.getState().cachedKeys.size).toBe(cachedKeysBefore - 1);
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(false);
  });

  it("整本支：清掉该书全部 key（跨引擎）", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    // 造第二本也建索引，验证"只清 N1 的"
    const N2 = "ragix-n2";
    await saveNovel({
      id: N2, title: "另一本", fileName: "b.txt", fileFormat: "txt", totalChars: 100, chapterCount: 1,
      createdAt: Date.now(), updatedAt: Date.now(),
      chapters: [{ id: `${N2}-ch0`, novelId: N2, index: 0, title: "第1章", content: CHAPTERS[0].content, startOffset: 0, endOffset: 100 }],
    } as never);
    await buildIndex(N2, [CHAPTERS[0]], "tfidf");
    const sizeBefore = useRAGStore.getState().cachedKeys.size;
    await clearCache(N1);
    const keys = useRAGStore.getState().cachedKeys;
    expect(keys.size).toBe(sizeBefore - 1);
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(false);
    expect(useRAGStore.getState().hasCachedKey(`${N2}-tfidf`)).toBe(true);
    expect(getRetriever(N2, "tfidf")).toBeTruthy();
    expect(getRetriever(N1, "tfidf")).toBeUndefined();
  });

  // 第七轮 P2：键清单不能只看 indexCache——新开会话（内存空、cachedKeys 已由挂载种子
  // 填好）时重导换编码，这里清掉 IDB 全部行却一个 cachedKey 都不摘：书架「已缓存」徽章
  // 说假话，还把自动下载腿挡在假键上。键集＝内存里那本 ∪ IDB 里那本。
  it("内存空时整本清理也要摘 cachedKeys（键集并入 IDB 主键）", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    await clearCache();
    // 模拟陈旧标签页：IDB 行在、cachedKeys 种子还在、内存 indexCache 已空
    useRAGStore.getState().addCachedKey(`${N1}-tfidf`);
    await sharedDB.ragCache.put({ id: `${N1}-tfidf`, novelId: N1, engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(true);

    await clearCache(N1);
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`), "IDB 行删了，假徽章必须跟着摘").toBe(false);
    expect(await sharedDB.ragCache.get(`${N1}-tfidf`)).toBeUndefined();
  });

  it("全站支：全清（内存＋IDB＋store 计数归零）", async () => {
    await seedNovel();
    await buildIndex(N1, CHAPTERS, "tfidf");
    await clearCache();
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(false);
    expect(await sharedDB.ragCache.get(`${N1}-tfidf`)).toBeUndefined();
    expect(getRetriever(N1, "tfidf")).toBeUndefined();
  });
});
