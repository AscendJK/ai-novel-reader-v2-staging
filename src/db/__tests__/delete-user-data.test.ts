/**
 * deleteUserData 专属判据（全应用破坏性最强的函数——"删这个用户的全部数据"，
 * 出 bug 的两向都致命：删漏一格＝下一个同名登录的人继承上一台的账，多删一格＝把别人的东西带走了）。
 *
 * 既有触达：credential-containment 只顺带调一次、只核云钥匙那五枚。这里逐格核：
 * ① 用户专属库真删 ② RAG 缓存：无他人共享→删、有他人共享→留 ③ 逐枚 localStorage 账键清掉
 * ④ 口味键清（老那把设备级的不动）⑤ 云钥匙五枚清 ⑥ 本地名单摘除、别人的名单不动
 * ⑦ map-data-<novelId> 那把地图留手清掉
 *
 * **2026-10-22 他拍丙：钥匙优先、失败全不动**——清云钥匙挪到删用户库之前；钥匙删不掉就按快照
 * 放回去并抛，用户库/名单/进度/地图留手一个都不动。RAG 缓存是纯空间，失败仍不拦路。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { describe, it, expect, beforeEach, vi } from "vitest";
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

  it("R6E-6：旧版图谱行（character-graph:<用户>）也一并物理删除", async () => {
    addLocalUser(VICTIM);
    await sharedDB.settings.put({ key: `character-graph:${VICTIM}`, value: { graph: "旧的图谱" } });
    await deleteUserData(VICTIM);
    expect(await sharedDB.settings.get(`character-graph:${VICTIM}`), "死残留违反「当场物理消失」契约").toBeUndefined();
  });

  it("用户库读不出（从没登录过就删）⇒ 不炸，账键与名单照走", async () => {
    addLocalUser("ghost-u");
    localStorage.setItem(`novel-reader-positions:ghost-u`, "账");
    await expect(deleteUserData("ghost-u")).resolves.toBeUndefined();
    expect(localStorage.getItem(`novel-reader-positions:ghost-u`)).toBeNull();
    expect(getLocalUsers()).toEqual([]);
  });

  // 第七轮 P2：登出态写 API 配置落在 `_anonymous` 兜底格（api-store 的 userKeys 兜底）——
  // 旧形状里这几行带着 API key 而任何清理路径都够不着（userSecretKeys 只删五枚按人精确键），
  // 谁删用户都带不走＝钥匙永驻本机。删账顺手扫掉无主钥匙：它们不属于任何现存用户。
  it("无主 _anonymous 钥匙格一并扫掉（登出态写入的残留，旧形状永驻本机）", async () => {
    addLocalUser(VICTIM);
    await sharedDB.settings.bulkPut([
      { key: `api-providers:_anonymous`, value: [{ id: "x", apiKey: "sk-live" }] },
      { key: `api-active-provider:_anonymous`, value: "x" },
      { key: `cloud-config:_anonymous`, value: { baseUrl: "https://c.example.test" } },
    ]);
    setCurrentUser(VICTIM);
    await deleteUserData(VICTIM);
    for (const k of ["api-providers:_anonymous", "api-active-provider:_anonymous", "cloud-config:_anonymous"]) {
      expect(await sharedDB.settings.get(k), `${k} 带着钥匙却无人认领`).toBeUndefined();
    }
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

  /**
   * 丙（2026-10-22 他拍）：钥匙优先。
   * 病：清钥匙那一腿失败只 `console.warn`，正文库已经删了、名字也被摘掉 ⇒ 云令牌/API Key
   * 留给下一个同名登录的人，而用户再没有重试的入口。
   * 判据：钥匙删不掉 ⇒ 整趟 reject，且**正文库、名单、进度键、地图留手、RAG 缓存一个都没动**；
   * 失败前已经删掉的那几把要按快照放回。
   */
  it("钥匙删不掉 ⇒ 整趟停下、一个字节都不动，已删的钥匙按快照放回", async () => {
    addLocalUser(VICTIM);
    addLocalUser(KEEPER);
    await seedUserNovel(VICTIM, "nv-fail", HASH_V);
    await sharedDB.settings.bulkPut([
      { key: `api-providers:${VICTIM}`, value: "secret" },
      { key: `cloud-auth:${VICTIM}`, value: "token" },
      { key: `cloud-config:${VICTIM}`, value: "url" },
    ]);
    localStorage.setItem(`novel-reader-positions:${VICTIM}`, "账");
    localStorage.setItem("map-data-nv-fail", "{}");
    await sharedDB.ragCache.put({ id: "rag-fail", novelId: "nv-fail", engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });

    const realDelete = sharedDB.settings.delete.bind(sharedDB.settings);
    const spy = vi.spyOn(sharedDB.settings, "delete").mockImplementation(((key: string) => {
      if (String(key).startsWith("cloud-auth:")) return Promise.reject(new Error("钥匙库被锁"));
      return realDelete(key);
    }) as never);
    try {
      await expect(deleteUserData(VICTIM), "钥匙没清掉还说删完了＝令牌留给下一个人")
        .rejects.toThrow("云钥匙没清掉");
    } finally {
      spy.mockRestore();
    }

    // 正文库还在（钥匙失败时删库就是半截状态）
    setCurrentUser(VICTIM);
    const { getUserDB } = await import("../database");
    expect(await getUserDB().novels.count(), "钥匙没清掉却把正文库删了＝半截状态").toBe(1);
    // 名单还在（用户能再点一次）
    expect(getLocalUsers()).toContain(VICTIM);
    // 失败前已删掉的那几把必须按快照放回
    expect((await sharedDB.settings.get(`api-providers:${VICTIM}`))?.value,
      "先删掉的钥匙没放回去＝失败也留下了半截").toBe("secret");
    expect((await sharedDB.settings.get(`cloud-auth:${VICTIM}`))?.value).toBe("token");
    expect((await sharedDB.settings.get(`cloud-config:${VICTIM}`))?.value).toBe("url");
    // 其他一律不动
    expect(localStorage.getItem(`novel-reader-positions:${VICTIM}`)).toBe("账");
    expect(localStorage.getItem("map-data-nv-fail")).toBe("{}");
    expect(await sharedDB.ragCache.get("rag-fail")).toBeTruthy();
  });

  /**
   * 反向一刀的护栏：钥匙清完、用户库却删不掉（例如被别的连接占着）。
   * 这时把钥匙按快照放回去——不留"数据还在、钥匙没了"的半截状态。
   */
  it("钥匙清完但用户库删不掉 ⇒ 钥匙按快照放回、名单留着", async () => {
    addLocalUser(VICTIM);
    await seedUserNovel(VICTIM, "nv-dbfail", HASH_V);
    await sharedDB.settings.bulkPut([
      { key: `api-providers:${VICTIM}`, value: "secret" },
      { key: `cloud-auth:${VICTIM}`, value: "token" },
    ]);

    const spy = vi.spyOn(Dexie.prototype, "delete").mockRejectedValueOnce(new Error("库被占着"));
    try {
      await expect(deleteUserData(VICTIM)).rejects.toThrow("库被占着");
    } finally {
      spy.mockRestore();
    }

    expect((await sharedDB.settings.get(`api-providers:${VICTIM}`))?.value,
      "库还在、钥匙没了＝半截状态").toBe("secret");
    expect((await sharedDB.settings.get(`cloud-auth:${VICTIM}`))?.value).toBe("token");
    expect(getLocalUsers()).toContain(VICTIM);
  });
});
