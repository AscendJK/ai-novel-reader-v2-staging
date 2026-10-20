/**
 * TTS 模型缓存的“算体积 / 清孤儿 / 清空”三只手。
 *
 * `cleanupOrphanFiles` 是**删除动作**：保留清单 `CACHE_FILES` 之外一律删。清单少一项
 * 就等于删用户已经下好的模型；把旧前缀当必需项则永远清不掉 20MB+ 的残留。
 * StorageManager 的组件测试把这一整只模块桩掉了，所以真实实现此前 0 次执行。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { computeTTSCacheSize, cleanupOrphanFiles, clearCache } from "../tts-cache";

const DB = "tts-cache";
const STORE = "files";
const REQUIRED = "kokoro-v3/model.onnx";
const MANIFEST = "kokoro-v3/__manifest__";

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
    await put("kokoro-v3/voices.bin", new ArrayBuffer(4));
    await put(MANIFEST, { files: {} });

    expect(await cleanupOrphanFiles()).toBe(0);
    expect(new Set(await keys())).toEqual(new Set([REQUIRED, "kokoro-v3/voices.bin", MANIFEST]));
  });
});

describe("computeTTSCacheSize / clearCache", () => {
  it("只累加 ArrayBuffer 的 byteLength（清单对象与脏值不算）", async () => {
    await put(REQUIRED, new ArrayBuffer(8));
    await put("kokoro-v3/voices.bin", new ArrayBuffer(16));
    await put(MANIFEST, { files: { [REQUIRED]: { size: 8, sha: null } } });
    await put("kokoro-v3/legacy", "not-an-array-buffer");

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
