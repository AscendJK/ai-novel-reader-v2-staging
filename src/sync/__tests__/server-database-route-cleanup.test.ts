/**
 * 后端「清尾」与「原子入库」的路由级函数（单测里此前 0 次命中，只有真后端 e2e 碰过）。
 *
 * 破坏性最强、也最容易漏一张表的几只：
 *  - `deleteNovel`：管理页硬删，九张表一张不许剩（漏一张就是永远清不掉的孤儿）；
 *  - `leaveNovel`：**只清这个用户名下的六张表**，别把同书的另一位用户一起带走；
 *  - `upsertNovelWithChapters`：书与章要么都落、要么都不落（半截书会让自愈重下拿不到章节）；
 *  - `joinNovel`：重复 join 不许加出第二行；列表里的 joined 要按用户名分开算。
 */
import { describe, it, expect, beforeEach } from "vitest";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");

const U1 = "cleanup-u1";
const U2 = "cleanup-u2";

let seq = 0;
const novelId = () => `cleanup-n${++seq}`;

function makeNovel(id: string, title = "待清那本") {
  return {
    id, title, author: "作者", fileName: `${id}.txt`, fileFormat: "txt",
    totalChars: 100, chapterCount: 1, contentHash: "a".repeat(64), createdAt: 1, updatedAt: 10,
  };
}

function makeChapter(novelIdValue: string, index = 0) {
  return {
    id: `${novelIdValue}-ch${index}`, novelId: novelIdValue, index,
    title: `第${index + 1}章`, content: "正文", startOffset: 0, endOffset: 2,
  };
}

/** 往一本书的六张用户表各写一行 */
function seedUserNovel(username: string, nid: string) {
  db.createUser(username);
  db.joinNovel(username, nid);
  db.saveProgress(username, nid, `${nid}-ch0`, 0, 100);
  db.upsertSummary({
    id: `sum-${username}-${nid}`, novelId: nid, chapterId: `${nid}-ch0`, chapterTitle: "第1章",
    username, content: "摘要", tokensUsed: 1, createdAt: 1, type: "chapter", updatedAt: 1,
  });
  db.upsertNote({
    id: `note-${username}-${nid}`, novelId: nid, chapterId: `${nid}-ch0`, chapterTitle: "第1章",
    username, content: "笔记", source: "user", sourceLabel: null, createdAt: 1, updatedAt: 1,
  });
  db.upsertMap({
    id: `map-${username}-${nid}`, novelId: nid, username,
    data: JSON.stringify({ places: [] }), createdAt: 1, updatedAt: 1,
  });
  db.upsertGraph({
    id: `graph-${username}-${nid}`, novelId: nid, username,
    data: JSON.stringify({ nodes: [], edges: [] }), createdAt: 1, updatedAt: 1,
  });
}

function counts(username: string, nid: string) {
  return {
    joined: db.getUserNovelIds(username).includes(nid),
    progress: !!db.getProgress(username).readingPositions[nid],
    summaries: db.getSummaries(username, nid).length,
    notes: db.getNotes(username, nid).length,
    maps: db.getMaps(username, nid).length,
    graphs: db.getGraphs(username, nid).length,
  };
}

beforeEach(() => {
  db.createUser(U1);
  db.createUser(U2);
});

describe("upsertNovelWithChapters 原子性", () => {
  it("章节写坏了 ⇒ novel 那一行也回滚，旧章一条不少", () => {
    const N = novelId();
    db.insertNovel(makeNovel(N, "原名"));
    db.insertChapters([makeChapter(N, 0)]);

    // 缺 title 的章节会让 INSERT 抛（命名参数缺失）
    const { title: _omitted, ...badChapter } = makeChapter(N, 1);
    void _omitted;
    expect(() => db.upsertNovelWithChapters({ ...makeNovel(N, "新名"), updatedAt: 20 }, [badChapter]))
      .toThrow();

    expect(db.getNovel(N)?.title, "书行不许留下半截更新").toBe("原名");
    expect(db.getChapterList(N), "旧章要先恢复，不许被删在半路").toHaveLength(1);
  });
});

describe("deleteNovel（管理页硬删）", () => {
  it("九张表一起清：两位用户的六格、章节、索引、书行全部归零", () => {
    const N = novelId();
    db.insertNovel(makeNovel(N));
    db.insertChapters([makeChapter(N)]);
    seedUserNovel(U1, N);
    seedUserNovel(U2, N);
    db.db.prepare("INSERT INTO rag_indices (novel_id, engine) VALUES (?, ?)").run(N, "tfidf");

    db.deleteNovel(N);

    expect(db.getNovel(N)).toBeUndefined();
    expect(db.getChapterList(N)).toHaveLength(0);
    expect(db.getUserNovelIds(U1)).not.toContain(N);
    expect(db.getUserNovelIds(U2)).not.toContain(N);
    expect(counts(U1, N)).toEqual({ joined: false, progress: false, summaries: 0, notes: 0, maps: 0, graphs: 0 });
    expect(counts(U2, N)).toEqual({ joined: false, progress: false, summaries: 0, notes: 0, maps: 0, graphs: 0 });
    const idx = db.db.prepare("SELECT COUNT(*) AS n FROM rag_indices WHERE novel_id = ?").get(N);
    expect(idx.n).toBe(0);
  });

  it("只清这一本：另一本的书与用户数据原样留着", () => {
    const N1 = novelId();
    const N2 = novelId();
    db.insertNovel(makeNovel(N1));
    db.insertNovel(makeNovel(N2, "另一本"));
    db.insertChapters([makeChapter(N1)]);
    db.insertChapters([makeChapter(N2)]);
    seedUserNovel(U1, N1);
    seedUserNovel(U1, N2);

    db.deleteNovel(N1);

    expect(db.getNovel(N2)?.title).toBe("另一本");
    expect(db.getChapterList(N2)).toHaveLength(1);
    expect(counts(U1, N2)).toEqual({ joined: true, progress: true, summaries: 1, notes: 1, maps: 1, graphs: 1 });
  });
});

describe("leaveNovel（账号级退仓）", () => {
  it("只清这个用户名的六张表；同书的另一位用户与正文原样留着", () => {
    const N = novelId();
    db.insertNovel(makeNovel(N));
    db.insertChapters([makeChapter(N)]);
    seedUserNovel(U1, N);
    seedUserNovel(U2, N);

    db.leaveNovel(U1, N);

    expect(counts(U1, N)).toEqual({ joined: false, progress: false, summaries: 0, notes: 0, maps: 0, graphs: 0 });
    expect(counts(U2, N), "第二个人那六格一格都不许少").toEqual({
      joined: true, progress: true, summaries: 1, notes: 1, maps: 1, graphs: 1,
    });
    expect(db.getNovel(N), "退仓不是删书").toBeTruthy();
    expect(db.getChapterList(N)).toHaveLength(1);
  });
});

describe("joinNovel 与名单状态", () => {
  it("重复 join 是幂等的：这个用户名下只有一行", () => {
    const N = novelId();
    db.insertNovel(makeNovel(N));
    db.joinNovel(U1, N);
    db.joinNovel(U1, N);

    expect(db.getUserNovelIds(U1).filter((id: string) => id === N)).toHaveLength(1);
  });

  it("listNovelsWithUserStatus 的 joined 按用户名分开算，并带出 contentHash", () => {
    const N = novelId();
    db.insertNovel(makeNovel(N));
    db.joinNovel(U1, N);

    const forU1 = db.listNovelsWithUserStatus(U1).find((n: { id: string }) => n.id === N);
    const forU2 = db.listNovelsWithUserStatus(U2).find((n: { id: string }) => n.id === N);

    expect(forU1).toMatchObject({ joined: true, contentHash: "a".repeat(64) });
    expect(forU2).toMatchObject({ joined: false, contentHash: "a".repeat(64) });
  });
});
