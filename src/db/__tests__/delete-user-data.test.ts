/**
 * deleteUserData 专属判据（全应用破坏性最强的函数——"删这个用户的全部数据"，
 * 出 bug 的两向都致命：删漏一格＝下一个同名登录的人继承上一台的账，多删一格＝把别人的东西带走了）。
 *
 * 既有触达：credential-containment 只顺带调一次、只核云钥匙那五枚。这里逐格核：
 * ① 用户专属库真删 ② RAG 缓存：无他人共享→删、有他人共享→留 ③ 逐枚 localStorage 账键清掉
 * ④ 口味键清（老那把设备级的不动）⑤ 云钥匙五枚清 ⑥ 本地名单摘除、别人的名单不动
 * ⑦ map-data-<novelId> 那把地图留手清掉
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, setCurrentUser } from "../database";
import {
  deleteUserData, addLocalUser, getLocalUsers, saveNovel, setNovelContentHash,
} from "../repositories";

const VICTIM = "victim-u";
const KEEPER = "keeper-u";
const HASH_V = "v".repeat(64);
const HASH_K = "k".repeat(64);

async function seedUserNovel(username: string, novelId: string, hash: string) {
  // 真库按用户分名：saveNovel 写"当前用户"的库。先 setCurrentUser 再写
  setCurrentUser(username);
  await saveNovel({
    id: novelId, title: `${username} 的书`, fileName: "x.txt", fileFormat: "txt",
    totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1,
    chapters: [{ id: `${novelId}-ch0`, novelId, index: 0, title: "第1章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  if (hash) await setNovelContentHash(novelId, hash);
}

beforeEach(async () => {
  localStorage.clear();
  // fake-indexeddb 的 indexedDB.databases() 要能列出两个用户库
  await sharedDB.ragCache.clear();
  await sharedDB.settings.clear();
});

describe("deleteUserData（删用户全部数据）", () => {
  it("全链：专属库删掉、自己独占的 RAG 缓存删、他人共享的留、账键清、云钥匙清、名单摘除", async () => {
    addLocalUser(VICTIM);
    addLocalUser(KEEPER);
    await seedUserNovel(VICTIM, "nv", HASH_V);
    await seedUserNovel(KEEPER, "nk", HASH_K);

    // RAG 缓存两条：一条属 victim（独占 ⇒ 该删）、一条属 keeper（他人共享 ⇒ 该留）
    await sharedDB.ragCache.put({ id: "rag-v", novelId: "nv", engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });
    await sharedDB.ragCache.put({ id: "rag-k", novelId: "nk", engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });

    // victim 名下那几把账键
    const victimKeys = [
      `novel-reader-positions:${VICTIM}`,
      `novel-reader-last-sync-time:${VICTIM}`,
      `novel-reader-tts-position:${VICTIM}`,
      `novel-reader-seen-on-server:${VICTIM}`,
      `novel-reader-cloud-unsent:${VICTIM}`,
    ];
    for (const k of victimKeys) localStorage.setItem(k, "账");
    // victim 的云钥匙五枚（sharedDB.settings）
    await sharedDB.settings.bulkPut([
      { key: `api-providers:${VICTIM}`, value: "secret" },
      { key: `cloud-auth:${VICTIM}`, value: "token" },
      { key: `cloud-config:${VICTIM}`, value: "url" },
    ]);
    // keeper 的同名键（不许被带掉）
    await sharedDB.settings.put({ key: `api-providers:${KEEPER}`, value: "keepers" });
    // victim 的口味键一把 + 设备级老键（不许动）
    localStorage.setItem(`novel-reader-font-size:${VICTIM}`, "30");
    localStorage.setItem("novel-reader-font-size", "22");
    // victim 书的地图留手
    localStorage.setItem("map-data-nv", "{}");

    await deleteUserData(VICTIM);

    // ① 他人共享的 RAG 缓存留、独占的删
    expect(await sharedDB.ragCache.get("rag-k")).toBeTruthy();
    expect(await sharedDB.ragCache.get("rag-v")).toBeUndefined();
    // ③ 账键清
    for (const k of victimKeys) expect(localStorage.getItem(k), `${k} 该清`).toBeNull();
    // ④ 口味按人那把清、设备级老键不动
    expect(localStorage.getItem(`novel-reader-font-size:${VICTIM}`)).toBeNull();
    expect(localStorage.getItem("novel-reader-font-size")).toBe("22");
    // ⑦ 地图留手清
    expect(localStorage.getItem("map-data-nv")).toBeNull();
    // ⑤ 云钥匙清、别人的留
    expect(await sharedDB.settings.get(`api-providers:${VICTIM}`)).toBeUndefined();
    expect(await sharedDB.settings.get(`cloud-auth:${VICTIM}`)).toBeUndefined();
    expect(await sharedDB.settings.get(`cloud-config:${VICTIM}`)).toBeUndefined();
    expect((await sharedDB.settings.get(`api-providers:${KEEPER}`))?.value).toBe("keepers");
    // ⑥ 名单摘除、别人的在
    expect(getLocalUsers()).toEqual([KEEPER]);
    // ① 专属库真删（重新打开会得到空库）
    setCurrentUser(VICTIM);
    const { getUserDB } = await import("../database");
    const novels = await getUserDB().novels.toArray();
    expect(novels).toEqual([]);
  });

  it("单用户（没有其他本地用户）删除 ⇒ 他的 RAG 缓存照样删（不依赖他人存在）", async () => {
    addLocalUser(VICTIM);
    await seedUserNovel(VICTIM, "nv2", "");
    await sharedDB.ragCache.put({ id: "rag-solo", novelId: "nv2", engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });
    await deleteUserData(VICTIM);
    expect(await sharedDB.ragCache.get("rag-solo")).toBeUndefined();
    expect(getLocalUsers()).toEqual([]);
  });

  it("用户库读不出（从没登录过就删）⇒ 不炸，账键与名单照走", async () => {
    addLocalUser("ghost-u");
    localStorage.setItem(`novel-reader-positions:ghost-u`, "账");
    await expect(deleteUserData("ghost-u")).resolves.toBeUndefined();
    expect(localStorage.getItem(`novel-reader-positions:ghost-u`)).toBeNull();
    expect(getLocalUsers()).toEqual([]);
  });

  it("同一本的小说两用户都有 ⇒ RAG 缓存留（他人共享判定按 novelId 不按行数）", async () => {
    addLocalUser(VICTIM);
    addLocalUser(KEEPER);
    await seedUserNovel(VICTIM, "shared-novel", "");
    await seedUserNovel(KEEPER, "shared-novel", "");
    await sharedDB.ragCache.put({ id: "rag-shared", novelId: "shared-novel", engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });
    await deleteUserData(VICTIM);
    expect(await sharedDB.ragCache.get("rag-shared")).toBeTruthy();
  });
});
