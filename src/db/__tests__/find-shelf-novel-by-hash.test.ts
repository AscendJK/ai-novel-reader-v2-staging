/**
 * 「这本是不是已经在书架上了」那一只手（乙口径，制作人 2026-10-10 原话
 * 「当然该是乙，我不希望发生覆盖，书本已经存在了就跳过」；同一晚他「按你的推荐选甲」
 * 之后，这一只手还要把**上一次解析留在行里的那格字数**带回去给甲比形状）。
 *
 * 为什么要单独钉：识别要**同时**认两格，而这两格来自两个年代——
 * ①`id`＝指纹（口径丁之后新导的行），②`contentHash`（老行被书架上「指认原文件」那只手补过那一格的）。
 * 只认 ① 的话，他真库里那几本补过指纹的老行就认不出来，重导会真的再插一行；
 * 只认 ② 的话，丁之后那些行的 `contentHash` 与 `id` 是同一枚串，看着能过，其实漏的是老行。
 * 真 IndexedDB 上跑，不桩 Dexie：`contentHash` 那格**没有索引**（㉜ 第 3 步特意没升版本），
 * 桩出来的 `where("contentHash")` 会替真机把路撞出来。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { setCurrentUser, deleteUserDB, getUserDB } from "../database";
import { saveNovel, findShelfNovelByHash } from "../repositories";
import type { Novel } from "@/parsers/types";

const USER = "find-hash-user";
const HASH = "d99bf0793b50908b10fbd0e33ad687aa14f09667deb7b443c382779b2f9c71e2";
const OTHER = "0".repeat(64);

function novelOf(id: string, opts: { title?: string; fileName?: string; contentHash?: string } = {}): Novel {
  const now = Date.now();
  return {
    id,
    title: opts.title ?? "起风了",
    author: "作者",
    fileName: opts.fileName ?? "起风了.txt",
    fileFormat: "txt",
    totalChars: 30,
    chapterCount: 1,
    createdAt: now,
    updatedAt: now,
    contentHash: opts.contentHash,
    chapters: [{ id: `${id}-ch0`, novelId: id, index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as Novel;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
});

afterEach(async () => {
  localStorage.clear();
  await deleteUserDB(USER);
});

describe("按内容认出书架上已有的那一本", () => {
  it("丁之后那一行的 id 就是指纹：按 id 认出来，并把标题带回去（回执要说得出书名）", async () => {
    await saveNovel(novelOf(HASH, { title: "起风了", fileName: "起风了.txt" }));
    const found = await findShelfNovelByHash(HASH);
    expect(found, "书的 id 就是那枚指纹，这一格必须命中").not.toBeNull();
    expect(found!.id).toBe(HASH);
    expect(found!.title).toBe("起风了");
    expect(found!.fileName).toBe("起风了.txt");
    // 甲口径要比"读法"，靠的就是上一次解析留在行里的那格字数
    expect(found!.totalChars, "字数要带回去（编码选错再导要认得出读法不同）").toBe(30);
  });

  it("带回去的字数是「行里存着的那一把」，不是现数章节——读者删过一章时不许把「重导」读成「换种读法」", async () => {
    await saveNovel(novelOf(HASH, { title: "三章本" }));
    // 行里的 `totalChars` 是那次解析写下的（`writeNovelOnce` 的 put），不是从章节现加起来的；
    // 库里另有删剩的章节也不影响这一格。现算的话两处一旦不一致，普通的重导就会被误判成"重写"，
    // 顺手把读者刚删掉的那一章静默放回来。
    const found = await findShelfNovelByHash(HASH);
    expect(found!.totalChars).toBe(30);
    // 反向那一半：往库里补一章（不改行上的字数），这一格必须纹丝不动
    const db = getUserDB();
    await db.chapters.put({
      id: `${HASH}-ch9`, novelId: HASH, index: 9, title: "多出来的一章",
      content: "读者手加的正文", startOffset: 0, endOffset: 6,
    });
    expect((await findShelfNovelByHash(HASH))!.totalChars).toBe(30);
  });

  it("老行被「指认原文件」补过 contentHash（id 仍是随机串）：同样认出来——只认 id 就会让这一本被重导成第二行", async () => {
    await saveNovel(novelOf("legacy-uuid-1", { title: "旧库那本", contentHash: HASH }));
    const found = await findShelfNovelByHash(HASH);
    expect(found, "contentHash 那一格也算数").not.toBeNull();
    expect(found!.id).toBe("legacy-uuid-1");
    expect(found!.title).toBe("旧库那本");
  });

  it("库里没有这一本：回 null，不许蒙（拿第一本的哈希去问另一本）", async () => {
    await saveNovel(novelOf(HASH, { title: "起风了" }));
    expect(await findShelfNovelByHash(OTHER)).toBeNull();
  });

  it("老行压根没有 contentHash 那格：拿任何哈希都不该配上它（undefined 不等于任何串）", async () => {
    await saveNovel(novelOf("legacy-uuid-2", { title: "没补过的那本" }));
    expect(await findShelfNovelByHash(HASH)).toBeNull();
    expect(await findShelfNovelByHash("")).toBeNull();
  });
});
