/**
 * 共享库 v1 → v2 的真升级（B5 的另一半）。
 *
 * v2 只是给 ragCache 加了 lastAccessed/accessCount 两枚索引；最怕的是升级时
 * 把设置或缓存行弄丢。这里先按 v1 schema 建库写行，再让产品自己的 SharedDB 打开。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { describe, it, expect, afterAll } from "vitest";

const DB_NAME = "ai-novel-reader-shared";
const legacy = new Dexie(DB_NAME);
legacy.version(1).stores({
  settings: "key",
  ragCache: "id, novelId, engine, createdAt",
});
await legacy.open();
await legacy.table("settings").put({ key: "theme:global", value: "dark" });
await legacy.table("ragCache").put({
  id: "legacy-cache", novelId: "n1", engine: "Xenova/bge-small-zh-v1.5",
  vectorsBuffer: new Uint8Array([9, 8, 7]).buffer,
  chunks: [{ id: "c1", content: "旧缓存" }], dim: 3, chunkCount: 1, createdAt: 100,
});
legacy.close();

const { sharedDB } = await import("../database");
await sharedDB.open();

afterAll(async () => {
  sharedDB.close();
  await Dexie.delete(DB_NAME);
});

describe("B5｜共享库 v1 升级到 v2", () => {
  it("设置与旧缓存行都还在", async () => {
    expect(sharedDB.verno).toBe(2);
    expect((await sharedDB.settings.get("theme:global"))?.value).toBe("dark");
    const cache = await sharedDB.ragCache.get("legacy-cache");
    expect(cache?.chunkCount).toBe(1);
    expect(new Uint8Array(cache!.vectorsBuffer)).toEqual(new Uint8Array([9, 8, 7]));
  });

  it("v2 新索引可用：按 lastAccessed/accessCount 查得到新写入的行", async () => {
    await sharedDB.ragCache.put({
      id: "new-cache", novelId: "n2", engine: "Xenova/bge-small-zh-v1.5",
      vectorsBuffer: new ArrayBuffer(4), chunks: [], dim: 1, chunkCount: 0,
      createdAt: 200, lastAccessed: 12345, accessCount: 2,
    });
    expect(await sharedDB.ragCache.where("lastAccessed").equals(12345).count()).toBe(1);
    expect(await sharedDB.ragCache.where("accessCount").equals(2).count()).toBe(1);
  });
});
