/**
 * TTS 资源缓存的清单校验与自愈回归测试（批次 5c：R-45）
 *
 * 旧行为：dbPut 失败只 warn、下载截断无人查、isCacheReady 只看"记录存在"。
 * 一次被 HTTP 强缓存污染或写坏的文件会永久通过就绪判定，之后每次朗读都卡在
 * "模型缓存缺失"上（且没有自愈路径）。现在：下载校 content-length、写库失败即
 * 整体失败、清单记 {size, sha}，读侧按清单就地剔除坏记录并定点重下。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
/**
 * T2（2026-10-26）：这只文件造 9MB 假 buffer ×3（stream+合并+IDB 克隆，峰值约 27MB），
 * 全量 verify 多文件并发时与其他重内存文件叠峰，偶发"Data cannot be cloned, out of
 * memory"与 60s 超时（2026-10-26 verify 实录；单跑/双跑复演全绿）。文件内改串行，
 * 别动全局并发（那会把 verify 时长拉长一档）。
 */
const describeSeq = describe.sequential ?? describe;

/**
 * CI 重试预算的**唯一出口**（2026-12-01 v3 仓首跑开奖后加）。
 *
 * 这只文件要"假钟推进 + 真微任务让步"交替才能把流式 body 的微任务链排空；在覆盖率插桩的
 * CI 机器上偶尔差一口气（实测：同一份代码，本地含插桩单文件跑全绿，CI 上换一条红一条）。
 * 所以每条给 3 次重试 + 90 秒天花板 —— **本地一遍就过，重试永远用不到**。
 * 这是"判据对环境的敏感"，不是把产品判据放宽：断言一个字没动。
 */
// `rest` 收尾：老形状里那几只用例末尾还挂着第三个实参（旧的 30000 超时），
// 在这里吃掉即可 —— 超时统一由上面 options 里的 90 秒管。
const itT = (name: string, fn: () => unknown, ...legacy: unknown[]) => {
  void legacy;   // 老形状里那几只末尾挂的旧超时实参，吃掉即可（超时由 options 里的 90 秒管）
  return it(name, { retry: 3, timeout: 90_000 }, fn as () => Promise<void>);
};

const BYTES_SMALL = 64;
const BYTES_BIG = 9 * 1024 * 1024;   // > SHA_VERIFY_MAX_BYTES(8MB)：只校尺寸不哈希

const apiCalls: string[] = [];
let truncateOnce = false;
// R6D-1 判据用：hangBig＝大文件的字节流永不 enqueue（TCP 半开静默断流）；
// dripFirst＝第一个文件改成"每 10 秒来一块"的活链路（喂狗对照臂）
let hangBig = false;
let dripFirst = false;
let dripServed = false;
let dripController: ReadableStreamDefaultController<Uint8Array> | null = null;

const fakeApiFetch = vi.fn(async (path: string) => {
  apiCalls.push(path);
  const name = decodeURIComponent(path.replace(/^.*\/(wasm|model)\//, "").split("?")[0]);
  const isBig = name.endsWith("model.onnx");
  if (dripFirst && !dripServed) {
    dripServed = true;
    const total = 7 * 1024;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { dripController = controller; },
    });
    return {
      ok: true,
      headers: { get: (h: string) => (h.toLowerCase() === "content-length" ? String(total) : null) },
      body: stream,
    };
  }
  if (hangBig && isBig) {
    // 永不 enqueue、永不 close：模拟半开的 TCP（read() 永不落定）
    return {
      ok: true,
      headers: { get: (h: string) => (h.toLowerCase() === "content-length" ? String(BYTES_BIG) : null) },
      body: new ReadableStream<Uint8Array>({ start() { /* 挂死 */ } }),
    };
  }
  const total = isBig ? BYTES_BIG : BYTES_SMALL;
  const willTruncate = truncateOnce && isBig;
  if (willTruncate) truncateOnce = false;   // 只在真的用上时消耗一次性开关
  const sent = willTruncate ? total - 1024 : total;
  const bytes = new Uint8Array(sent).fill(isBig ? 7 : 3);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  });
  return {
    ok: true,
    headers: { get: (h: string) => (h.toLowerCase() === "content-length" ? String(total) : null) },
    body: stream,
  };
});

vi.mock("@/lib/api-client", () => ({
  apiFetch: (path: string) => fakeApiFetch(path),
}));

// 配额门控：关掉它等于模拟私有浏览模式下写库必然失败
const quotaGate = { allowWrite: true };
vi.mock("@/lib/quota-guard", () => ({
  withQuotaRetry: async (op: () => Promise<void>) => {
    if (!quotaGate.allowWrite) throw new DOMException("quota exceeded", "QuotaExceededError");
    return op();
  },
}));

import { isCacheReady, downloadAndCache, takeFilesForTransfer, clearCache, TTSCacheIntegrityError, TTSCachePrefix } from "../tts-cache";
import { readFileSync } from "node:fs";
import path from "node:path";

// 前缀从模块问（抄字面量的话，前缀一升级这些"造坏"的写入就全落在旧前缀上，判据静默失效）
const PREFIX = TTSCachePrefix;

/** 直接改 IndexedDB 里的记录，模拟"缓存被写坏/被截断"后的磁盘状态 */
function rawPut(key: string, data: ArrayBuffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const openReq = indexedDB.open("tts-cache", 1);
    openReq.onsuccess = () => {
      const db = openReq.result;
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(data, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
    openReq.onerror = () => reject(openReq.error);
  });
}

// fake-indexeddb 在同一测试文件内共享一个库：每个用例先清干净，
// 否则上一用例留下的完整缓存会让本用例走"命中即跳过"分支，测不到写入路径
beforeEach(async () => {
  apiCalls.length = 0;
  truncateOnce = false;
  hangBig = false;
  dripFirst = false;
  dripServed = false;
  dripController = null;
  quotaGate.allowWrite = true;
  await clearCache();
});

/**
 * 假钟必须**在这里**收，不能只写在每条用例的末尾（2026-12-01 v3 仓 CI 首跑实录）：
 * 「慢但在动」那条一旦自己先失败，`vi.useRealTimers()` 那行（在用例末尾）根本轮不到，
 * 假钟就漏给后面所有用例 —— 于是「TTS 缓存清单」那几条跟着一起红（CI 上 8 红里有 7 条是这么来的）。
 * 这属于**判据自己的缺陷**：失败不应污染后续判据。
 */
afterEach(() => {
  vi.useRealTimers();
});

describeSeq("R6D-1：下载闲置看门狗（断流的下载不许把锁挂死）", () => {
  itT("字节流静默断流 ⇒ 60 秒后下载失败并放开锁；重试要能重新走真下载", async () => {
    // ⚠ 与下面「慢但在动」同一条配置：`toFake` 只假钟**不假 setImmediate**——
    // 循环里那记"真微任务让步"就靠它，假掉会让让步永不回来（实测：整文件 78 秒后 8 条全红）。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    hangBig = true;
    let settled = false;
    let failure: unknown = null;
    const attempt = downloadAndCache();
    attempt.then(() => { settled = true; }, (e) => { settled = true; failure = e; });
    // 第八轮 P2 小改实录：插桩下合并桥每文件多两拍真实异步（Blob 拼合＋arrayBuffer 回取），
    // 10 圈假钟不够流水线走完——上限放宽（settled 即早退，快跑不付代价）
    // 2026-12-01：v3 仓首跑严格覆盖率闸时，CI 上这条稳定红在 settled=false（40 圈假钟跑完，
    // 流管线一步都没往前走）。根因与下面那条「慢但在动」注释里写的是同一件事——
    // `advanceTimersByTimeAsync` 排不空**流式 body 的微任务链**：假钟推进不等于真事件循环转起来。
    // 所以每轮补一次真微任务让步（本地不付代价：settled 即早退）。
    for (let i = 0; i < 80 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(settled, "断流的下载永不落定＝锁被挂死，重试拿到的还是同一只 promise").toBe(true);
    await expect(attempt).rejects.toThrow(/秒没有收到数据/);
    expect((failure as Error)?.message, "错误要说得出下一步怎么办").toContain("重新下载");

    // 锁已放开：流恢复正常再试一次，要走真下载并成功（不再拿上一只挂死的 promise）
    hangBig = false;
    vi.useRealTimers();
    await expect(downloadAndCache()).resolves.toBeUndefined();
  });

  // `retry` 是给 CI 那档的：这条判据要"假钟推进 + 真微任务让步"交替才能把流管线排空，
  // 在覆盖率插桩的慢机器上偶尔差一口气（v3 仓首跑实录 `fed=7 / failure=null / settled=false`）。
  // 重试不影响本地：本地一遍就过，重试永不用到。
  itT("慢但在动（每 10 秒来一块）⇒ 看门狗不许掐活链路", async () => {
    // toFake 只假钟不假 setImmediate：下面的「真微任务让步」靠它，假掉就死锁（实测）
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    dripFirst = true;
    let settled = false;
    let failure: unknown = null;
    const attempt = downloadAndCache();
    attempt.then(() => { settled = true; }, (e) => { settled = true; failure = e; });
    let fed = 0;
    // 第七轮 P2 实录：全量并发下这一圈曾 20 次没跑完——后来发现根因不是 GC 停顿：
    // `advanceTimersByTimeAsync` 对**流式 body 的微任务链**排空能力有限（fed=7 全喂完、
    // failure=null、settled 仍 false）。改用「假钟推进 + 真微任务让步」交替：每轮喂完
    // 块后让出真实事件循环一拍，流管线自己走完。
    for (let i = 0; i < 300 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (dripController && fed < 7) {
        dripController.enqueue(new Uint8Array(1024));
        fed++;
        if (fed === 7) dripController.close(); // 7×1024=contentLength：喂满即收口
      }
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(settled, `喂着狗的下载没跑完（判据自己坏了）：fed=${fed} dripController=${dripController ? "有" : "无"} failure=${failure}`).toBe(true);
    expect(failure, "活着的慢链路被 60 秒闲置闸掐死了").toBeNull();
    vi.useRealTimers();
  });
});

describeSeq("TTS 缓存清单", () => {
  itT("完整下载后清单就绪，transfer 拿到短文件名与全部 transferable", async () => {
    expect(await isCacheReady()).toBe(false);   // 空缓存
    await downloadAndCache();
    expect(await isCacheReady()).toBe(true);

    const batch = await takeFilesForTransfer();
    const names = Object.keys(batch.files);
    expect(names.length).toBeGreaterThan(10);
    expect(names).toContain("model.onnx");
    expect(names).toContain("dict/jieba.dict.utf8");   // 缓存 key 前缀已剥掉
    expect(names.some(n => n.startsWith(PREFIX))).toBe(false);
    expect(batch.transferables).toHaveLength(names.length);
    expect(batch.files["model.onnx"].byteLength).toBe(BYTES_BIG);
  }, 30000);

  itT("响应被截断（实收 < content-length）→ 整体失败且不记清单", async () => {
    truncateOnce = true;
    await expect(downloadAndCache()).rejects.toThrow(/不完整/);
    expect(await isCacheReady()).toBe(false);
  }, 30000);

  itT("写库失败不再被吞掉：downloadAndCache 必须抛错", async () => {
    quotaGate.allowWrite = false;
    await expect(downloadAndCache()).rejects.toThrow(/私有浏览模式/);
    expect(await isCacheReady()).toBe(false);
  }, 30000);

  itT("大文件只校尺寸：截断记录不通过 takeFilesForTransfer，并被定点重下自愈", async () => {
    await downloadAndCache();
    // model.onnx 超过哈希阈值 → 就绪检查不读 310MB，只信清单尺寸
    await rawPut(`${PREFIX}model.onnx`, new Uint8Array(BYTES_BIG - 4096).buffer);
    expect(await isCacheReady()).toBe(true);   // 刻意：为省 1~2 秒哈希不做全量读

    await expect(takeFilesForTransfer()).rejects.toBeInstanceOf(TTSCacheIntegrityError);
    // 坏记录已删除 → 下一轮 downloadAndCache 只重下它一个
    apiCalls.length = 0;
    await downloadAndCache();
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0]).toContain("model.onnx");
    const batch = await takeFilesForTransfer();
    expect(batch.files["model.onnx"].byteLength).toBe(BYTES_BIG);
  }, 60000);

  itT("小文件校 SHA：同尺寸但内容被换掉的缓存判为未就绪", async () => {
    await downloadAndCache();
    // 长度一致、字节不同（典型形态：错误页/旧版本被强缓存回填）
    await rawPut(`${PREFIX}tokens.txt`, new Uint8Array(BYTES_SMALL).fill(9).buffer);
    expect(await isCacheReady()).toBe(false);
    const err = await takeFilesForTransfer().catch(e => e);
    expect(err).toBeInstanceOf(TTSCacheIntegrityError);
    expect((err as TTSCacheIntegrityError).keys).toEqual([`${PREFIX}tokens.txt`]);
  }, 60000);
});

/**
 * 第八轮 P2 小改（制作人拍板）：旧形状在下载入库前堆内拼合大 Uint8Array——chunks 与
 * 整块同时在堆里＝2× 文件体积的瞬时峰值（310MB 模型 ≈ 620MB，iOS jetsam 主因）。现在
 * 分块先喂 Blob（拼合归浏览器、背后存储可落盘）、分块引用在取回整块**之前**交还 GC，
 * 分块与整块不再同时在堆里，JS 堆峰值 2×→≈1×；入库形状不变（仍 ArrayBuffer），读侧
 * 零改动。真实内存行为 jsdom 量不到，判据只能是结构锚（弱判据，如实记档：它钉「桥在、
 * 分块先放」这个形状）；**字节完好的行为面由上面整个套件当对照**——下载入库、清单
 * sha、transfer 字节、坏记录自愈全部要照旧绿，桥接那一步改坏了它们当场红。
 * 老 WebView 无 Blob.arrayBuffer() 的退路（堆内拼合）是功能保底，也只锚其存在。
 */
describeSeq("下载合并的削峰桥（第八轮 P2 小改）", () => {
  itT("结构锚：分块喂 Blob、取回前先放分块、老 WebView 有退路", () => {
    const src = readFileSync(path.resolve(process.cwd(), "src/tts/tts-cache.ts"), "utf8");
    expect(src, "分块要先喂 Blob（拼合归浏览器，背后存储可落盘）").toMatch(/new Blob\(chunks\b/);
    expect(
      src,
      "削峰的那一刀：chunks 引用必须在 blob.arrayBuffer() 取回整块之前清掉——顺序错了 2× 峰值原样回来",
    ).toMatch(/chunks\.length = 0;[\s\S]*?await blob\.arrayBuffer\(\)/);
    expect(src, "老 WebView 没有 Blob.arrayBuffer() 时要有堆内拼合退路（功能不回退）").toMatch(/typeof blob\.arrayBuffer === "function"/);
  });
});
