/**
 * 后端路由级 getters 与补指纹（文档/管理页/同步都走它们，但单测此前 0 次）：
 *  - `setNovelContentHash`：fill-once，空着才补、已有那枚不许被后来的请求改写；
 *  - `listNovels`：camelCase 别名 + updated_at 倒序；
 *  - `getAllChapters` / `getChapter`：带正文、按 index 排；
 *  - `userExists`：真库里的存在性。
 */
import { describe, it, expect, beforeEach } from "vitest";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function novel(id: string, over: Record<string, unknown> = {}) {
  return {
    id, title: `书-${id}`, author: "作者", fileName: `${id}.txt`, fileFormat: "txt",
    totalChars: 100, chapterCount: 2, contentHash: null,
    createdAt: 1, updatedAt: 10, ...over,
  };
}

function chapter(novelId: string, index: number) {
  return {
    id: `${novelId}-ch${index}`, novelId, index,
    title: `第${index + 1}章`, content: `正文-${index}`,
    startOffset: index * 10, endOffset: index * 10 + 5,
  };
}

const N1 = "getter-n1";
const N2 = "getter-n2";

beforeEach(() => {
  db.insertNovel(novel(N1, { updatedAt: 20 }));
  db.insertNovel(novel(N2, { updatedAt: 30 }));
  db.insertChapters([chapter(N1, 0), chapter(N1, 1)]);
});

describe("setNovelContentHash（fill-once）", () => {
  it("空着 ⇒ 补上并回 true；再来一枚 ⇒ 不改写并回 false", () => {
    expect(db.setNovelContentHash(N1, HASH_A)).toBe(true);
    expect(db.getNovel(N1).contentHash).toBe(HASH_A);

    expect(db.setNovelContentHash(N1, HASH_B), "已有指纹不许被后来的请求改写").toBe(false);
    expect(db.getNovel(N1).contentHash).toBe(HASH_A);
  });

  it("不存在的书 ⇒ false，不抛", () => {
    expect(db.setNovelContentHash("missing", HASH_A)).toBe(false);
  });
});

describe("listNovels", () => {
  it("camelCase 别名齐全，按 updated_at 倒序", () => {
    const list = db.listNovels() as Array<Record<string, unknown>>;
    const ours = list.filter((n) => n.id === N1 || n.id === N2);
    expect(ours.map((n) => n.id)).toEqual([N2, N1]);
    expect(ours[0]).toMatchObject({
      id: N2, title: `书-${N2}`, author: "作者",
      fileName: `${N2}.txt`, fileFormat: "txt",
      totalChars: 100, chapterCount: 2, createdAt: 1, updatedAt: 30,
    });
    expect(ours[0]).toHaveProperty("contentHash");
  });
});

describe("getAllChapters / getChapter", () => {
  it("全量带正文且按 index 排；单章按 index 取；没有就 undefined", () => {
    const all = db.getAllChapters(N1) as Array<{ index: number; content: string }>;
    expect(all.map((c) => c.index)).toEqual([0, 1]);
    expect(all.map((c) => c.content)).toEqual(["正文-0", "正文-1"]);

    expect(db.getChapter(N1, 1)).toMatchObject({ id: `${N1}-ch1`, content: "正文-1" });
    expect(db.getChapter(N1, 9)).toBeUndefined();
    expect(db.getChapter("missing", 0)).toBeUndefined();
  });
});

describe("userExists", () => {
  it("建过为真、没建过为假", () => {
    db.createUser("getter-user");
    expect(db.userExists("getter-user")).toBe(true);
    expect(db.userExists("getter-ghost")).toBe(false);
  });
});
