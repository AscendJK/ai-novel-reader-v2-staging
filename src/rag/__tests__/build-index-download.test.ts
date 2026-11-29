/**
 * 服务端索引下载：协议解析的坏包防线 + 「已就绪才下」那只便捷手。
 *
 * 正常包已经被 `build-index-cancel` 间接跑过三次；这里补的是**坏包**——
 * 服务端版本不齐、构建中断、代理截断时都会回到这几格，旧代码里每一格都是一句
 * 「不写库、抛给人看」。判据不只看抛什么，还要看 `ragCache.put` 一发都没发：
 * 半截索引一旦落库，下一次检索会拿它当完整缓存用，而且不会自己重下。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  put: vi.fn(),
  addCachedKey: vi.fn(),
  enforceQuota: vi.fn(),
  noAutoDownload: vi.fn(() => false),
}));

vi.mock("@/lib/api-client", () => ({ apiFetch: m.apiFetch }));
vi.mock("@/db/database", () => ({
  sharedDB: { ragCache: { put: m.put } },
}));
vi.mock("@/rag/rag-cache-utils", () => ({ enforceIndexedDBQuota: m.enforceQuota }));
vi.mock("@/lib/quota-guard", () => ({
  withQuotaRetry: (op: () => Promise<unknown>) => op(),
  isQuotaError: () => false,
}));
vi.mock("@/stores/rag-store", () => ({
  useRAGStore: { getState: () => ({ addCachedKey: m.addCachedKey }) },
}));
vi.mock("@/rag/rag-no-auto-download", () => ({ isNoAutoDownload: m.noAutoDownload }));

import { downloadAndCacheIndex, checkAndDownloadIfReady } from "../build-index";

const NOVEL = "dl-novel";
const ENGINE = "Xenova/bge-small-zh-v1.5";
const CHUNKS = [
  { id: "c0", content: "第一段", chapterIndex: 0 },
  { id: "c1", content: "第二段", chapterIndex: 1 },
];

interface BinaryOpts {
  dim?: number;
  chunkCount?: number;
  chunksJsonLen?: number;
  vectorBytes?: number;
  headerSize?: number;
  /** 实际包长（不传＝按声明值拼一个完整的包） */
  bufferSize?: number;
}

/** 按后端协议拼包：12 字节头 + chunks JSON + Float32 向量区 */
function indexBinary(opts: BinaryOpts = {}): ArrayBuffer {
  const {
    dim = 4,
    chunkCount = CHUNKS.length,
    chunksJsonLen,
    vectorBytes = chunkCount * dim * 4,
    headerSize = 12,
    bufferSize,
  } = opts;
  if (headerSize < 12) return new ArrayBuffer(headerSize);
  const json = new TextEncoder().encode(JSON.stringify(CHUNKS));
  const jsonLen = chunksJsonLen ?? json.length;
  const buf = new ArrayBuffer(bufferSize ?? 12 + jsonLen + vectorBytes);
  const dv = new DataView(buf);
  dv.setUint32(0, jsonLen, true);
  dv.setUint32(4, dim, true);
  dv.setUint32(8, chunkCount, true);
  new Uint8Array(buf, 12, Math.max(0, Math.min(json.length, buf.byteLength - 12))).set(
    json.subarray(0, Math.max(0, Math.min(json.length, buf.byteLength - 12)))
  );
  return buf;
}

function respond(buffer: ArrayBuffer, ok = true, status = 200) {
  m.apiFetch.mockResolvedValue({ ok, status, arrayBuffer: async () => buffer });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.noAutoDownload.mockReturnValue(false); // 默认是未记名；记名臂自己改成 true
  m.put.mockResolvedValue(undefined);
  m.enforceQuota.mockResolvedValue(undefined);
  respond(indexBinary());
});

describe("downloadAndCacheIndex 的坏包防线", () => {
  it("HTTP 失败 ⇒ 抛状态码，且不写库", async () => {
    respond(new ArrayBuffer(0), false, 503);

    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("索引下载失败 (503)");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("连 12 字节头都不够 ⇒ 抛「过小」，且不写库", async () => {
    respond(indexBinary({ headerSize: 8 }));

    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("索引数据过小");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("维度为 0 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ dim: 0 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("向量维度异常: 0");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("维度超过 4096 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ dim: 4097 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("向量维度异常: 4097");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("chunk 数为 0 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ chunkCount: 0 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("chunk 数量异常: 0");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("chunk 数超过一百万 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ chunkCount: 1_000_001, vectorBytes: 4 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("chunk 数量异常: 1000001");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("chunksJsonLen 声明得比包还长 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ chunksJsonLen: 999_999, bufferSize: 64 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("超出数据范围");
    expect(m.put).not.toHaveBeenCalled();
  });

  it("向量区不够 chunkCount×dim×4 ⇒ 拒绝，不写库", async () => {
    respond(indexBinary({ vectorBytes: 12 }));
    await expect(downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE }))
      .rejects.toThrow("向量数据不完整");
    expect(m.put).not.toHaveBeenCalled();
  });
});

describe("downloadAndCacheIndex 的成功那一格", () => {
  it("按协议写库：dim/chunkCount/规范化 chunks 都对齐，登记 store 并保护刚下的这本", async () => {
    const out = await downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE });

    expect(out).toEqual({ cacheKey: `${NOVEL}-${ENGINE}`, chunkCount: 2, dim: 4 });
    expect(m.put).toHaveBeenCalledTimes(1);
    const row = m.put.mock.calls[0][0];
    expect(row).toMatchObject({ id: `${NOVEL}-${ENGINE}`, novelId: NOVEL, engine: ENGINE, dim: 4, chunkCount: 2 });
    expect(row.chunks).toHaveLength(2);
    expect(row.vectorsBuffer.byteLength).toBe(2 * 4 * 4);
    expect(m.addCachedKey).toHaveBeenCalledWith(`${NOVEL}-${ENGINE}`);
    expect(m.enforceQuota, "刚下载的这本必须进保护名单，否则会被自己触发的淘汰清掉").toHaveBeenCalledWith([NOVEL]);
  });

  it("updateStore=false（检索器内部用）⇒ 不重复登记 store，但配额保护照走", async () => {
    await downloadAndCacheIndex({ novelId: NOVEL, engine: ENGINE, updateStore: false });

    expect(m.addCachedKey).not.toHaveBeenCalled();
    expect(m.enforceQuota).toHaveBeenCalledWith([NOVEL]);
  });
});

describe("checkAndDownloadIfReady（只检查、不触发构建）", () => {
  it("第九轮 P2-1：清缓存记名后，搜索/总结的回退腿也不许把索引偷下回来", async () => {
    m.noAutoDownload.mockReturnValue(true);
    m.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("/status")) return { ok: true, status: 200, json: async () => ({ status: "ready" }) };
      return { ok: true, status: 200, arrayBuffer: async () => indexBinary() };
    });

    await expect(checkAndDownloadIfReady(NOVEL, ENGINE)).resolves.toBeNull();
    expect(m.noAutoDownload, "门必须在状态查询之前就拦下").toHaveBeenCalledWith(NOVEL);
    expect(m.apiFetch, "记名的书连状态都不该问，更别说下载").not.toHaveBeenCalled();
    expect(m.put).not.toHaveBeenCalled();
  });

  it("未记名 ⇒ 照旧 ready 就下载（门不许变成什么都不下）", async () => {
    m.noAutoDownload.mockReturnValue(false);
    m.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("/status")) return { ok: true, status: 200, json: async () => ({ status: "ready" }) };
      return { ok: true, status: 200, arrayBuffer: async () => indexBinary() };
    });

    const out = await checkAndDownloadIfReady(NOVEL, ENGINE);
    expect(out?.chunkCount).toBe(2);
    expect(m.put).toHaveBeenCalledTimes(1);
  });

  it("状态 ready ⇒ 下载并回下载结果", async () => {
    m.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("/status")) {
        return { ok: true, status: 200, json: async () => ({ status: "ready" }) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => indexBinary() };
    });

    const out = await checkAndDownloadIfReady(NOVEL, ENGINE);
    expect(out).toEqual({ cacheKey: `${NOVEL}-${ENGINE}`, chunkCount: 2, dim: 4 });
    expect(m.put).toHaveBeenCalledTimes(1);
  });

  it("状态没就绪 ⇒ 回 null，索引接口一发都不打", async () => {
    m.apiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "building" }) });

    await expect(checkAndDownloadIfReady(NOVEL, ENGINE)).resolves.toBeNull();
    expect(m.apiFetch).toHaveBeenCalledTimes(1);
    expect(m.put).not.toHaveBeenCalled();
  });

  it("状态查询抛错 ⇒ 回 null，不把异常抛给调用方", async () => {
    m.apiFetch.mockRejectedValue(new Error("offline"));

    await expect(checkAndDownloadIfReady(NOVEL, ENGINE)).resolves.toBeNull();
    expect(m.put).not.toHaveBeenCalled();
  });
});
