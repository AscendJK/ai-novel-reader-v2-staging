/**
 * TTS 模型缓存的“算体积 / 清孤儿 / 清空”三只手。
 *
 * `cleanupOrphanFiles` 是**删除动作**：保留清单 `CACHE_FILES` 之外一律删。清单少一项
 * 就等于删用户已经下好的模型；把旧前缀当必需项则永远清不掉 20MB+ 的残留。
 * StorageManager 的组件测试把这一整只模块桩掉了，所以真实实现此前 0 次执行。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { computeTTSCacheSize, cleanupOrphanFiles, clearCache, TTSCachePrefix as PFX } from "../tts-cache";

const DB = "tts-cache";
const STORE = "files";
// ⚠ 前缀**从模块问**，不许抄字面量：抄了的话"前缀换代"会在这条判据里表现成
// 「必需文件被当孤儿删掉」——红得对、但红在抄写而不是行为。当前是 kokoro-v4/（v1.1 模型）。
const REQUIRED = PFX + "model.onnx";
const MANIFEST = PFX + "__manifest__";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function put(key: string, value: unknown): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function keys(): Promise<string[]> {
  const db = await open();
  const all = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return all.map(String);
}

beforeEach(async () => {
  await clearCache();
});

describe("cleanupOrphanFiles", () => {
  it("必需文件与清单全留，旧前缀/半截文件删掉，返回真实删除数", async () => {
    await put(REQUIRED, new ArrayBuffer(8));
    await put(MANIFEST, { files: {} });
    await put("kokoro-v2/model.onnx", new ArrayBuffer(4));
    await put("kokoro-v3/half-downloaded.bin", new ArrayBuffer(2));

    const removed = await cleanupOrphanFiles();

    expect(removed).toBe(2);
    expect(new Set(await keys())).toEqual(new Set([REQUIRED, MANIFEST]));
  });

  it("缓存本来就是干净的 ⇒ 返回 0，一个必需文件都不许少", async () => {
    await put(REQUIRED, new ArrayBuffer(8));
    await put(PFX + "voices.bin", new ArrayBuffer(4));
    await put(MANIFEST, { files: {} });

    expect(await cleanupOrphanFiles()).toBe(0);
    expect(new Set(await keys())).toEqual(new Set([REQUIRED, PFX + "voices.bin", MANIFEST]));
  });

  /**
   * 这条腿以前把"事务起不来 / 读不到键"一律 `resolve(0)`，面板再把 0 念成
   * 「没有发现残留文件」——浏览器拒绝删除时，用户看到的是"干净"和原封不动的占用。
   * 失败必须 reject，让面板说「清理失败：…」。
   */
  it("事务起不来：必须 reject，不许 resolve(0) 报成「没有发现残留文件」", async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce((() => {
      throw new Error("库被别的标签页锁住");
    }) as never);
    await expect(cleanupOrphanFiles()).rejects.toThrow("库被别的标签页锁住");
    spy.mockRestore();
  });

  it("事务被中止（读键那发被掐掉）：也必须 reject", async () => {
    const real = IDBObjectStore.prototype.getAllKeys;
    const spy = vi.spyOn(IDBObjectStore.prototype, "getAllKeys").mockImplementationOnce(function (this: IDBObjectStore) {
      // 真请求 + 当场 abort：模拟"读键失败/事务被中止"的真实形状。
      // （上一版用假 request 才假绿：真事务因为没有请求，oncomplete 先落地把 reject 盖掉了）
      const req = real.call(this);
      this.transaction.abort();
      return req;
    });
    await expect(cleanupOrphanFiles()).rejects.toBeTruthy();
    spy.mockRestore();
  });
});

describe("computeTTSCacheSize / clearCache", () => {
  it("只累加 ArrayBuffer 的 byteLength（清单对象与脏值不算）", async () => {
    await put(REQUIRED, new ArrayBuffer(8));
    await put(PFX + "voices.bin", new ArrayBuffer(16));
    await put(MANIFEST, { files: { [REQUIRED]: { size: 8, sha: null } } });
    await put(PFX + "legacy", "not-an-array-buffer");

    expect(await computeTTSCacheSize()).toBe(24);
  });

  it("clearCache 清空全部（不是只清清单）", async () => {
    await put(REQUIRED, new ArrayBuffer(8));
    await put(MANIFEST, { files: {} });

    await clearCache();

    expect(await keys()).toEqual([]);
    expect(await computeTTSCacheSize()).toBe(0);
  });
});
