/**
 * TTS 资源下载器（lib/tts-download.mjs）
 *
 * 这里锁的是"整条下载通道会不会被永久卡住"和"半截包会不会被当成正经缓存"。
 * 两个失败都不报在当次下载上：断流时 reader.read() 永久挂起且不报错，而全服务器
 * 共享同一个下载 promise，卡住就只能重启后端；残缺文件不删，下一次 minSize 校验
 * 就可能把它放过。假上游负责把"永不 resolve""抛错""分片节奏"这些剧本演出来，
 * 另外再用真 socket 复现一次停流——假桩自补故障的话，光靠假上游是看不见的。
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// @ts-expect-error - 后端 JS 模块无类型声明
const mod = await import("../../../server/lib/tts-download.mjs");
const { createDownloader } = mod as {
  createDownloader: (o?: Record<string, unknown>) => (
    url: string, destPath: string, minSize?: number,
    onProgress?: ((pct: number) => void) | null, opts?: { signal?: AbortSignal }
  ) => Promise<void>;
};

const silent = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };

/** 假 write stream：用真 EventEmitter，才演得出"drain 什么时候来 / 等多久" */
function fakeWs(behavior: { errorOnEnd?: Error; writeResult?: boolean; neverFinishEnd?: boolean } = {}) {
  const ws = Object.assign(new EventEmitter(), {
    chunks: [] as Buffer[],
    destroyed: false,
    ended: false,
    writes: 0,
    write(b: Uint8Array) {
      ws.writes++;
      ws.chunks.push(Buffer.from(b));
      return behavior.writeResult ?? true;      // false = "我队列满了，先别发"
    },
    end() {
      ws.ended = true;
      // neverFinishEnd：盘那侧永远不承认写完（既不 finish 也不 error）。这一形里 read() 早就不
      // 再被调用了，只剩 abort 那条路还能说话——总长顶要真"到点必出"就得管到这里
      if (behavior.neverFinishEnd) return;
      setImmediate(() => {
        if (behavior.errorOnEnd) ws.emit("error", behavior.errorOnEnd);
        else ws.emit("finish");
      });
    },
    destroy() { ws.destroyed = true; },
  });
  return ws;
}

type FakeWs = ReturnType<typeof fakeWs>;

function fakeFsImpl(opts: { errorOnEnd?: Error; created?: FakeWs[]; writeResult?: boolean; neverFinishEnd?: boolean; unlinkError?: Error } = {}) {
  const created = opts.created ?? [];
  const unlinked: string[] = [];
  const paths: string[] = [];
  const fsImpl = {
    createWriteStream: (p: string) => {
      paths.push(p);
      const ws = fakeWs({ errorOnEnd: opts.errorOnEnd, writeResult: opts.writeResult, neverFinishEnd: opts.neverFinishEnd });
      created.push(ws);
      return ws;
    },
    unlinkSync: (p: string) => {
      unlinked.push(p);
      if (opts.unlinkError) throw opts.unlinkError;
    },
  };
  return { fsImpl, unlinked, created, paths };
}

type Step = { bytes?: Uint8Array; ms?: number; failWith?: Error; hang?: true };

/** 假上游：按剧本一帧帧给 body；hang 那一帧会尊重 AbortSignal（真 fetch 就是这样） */
function scriptedFetch(steps: Step[], { ok = true, status = 200, contentLength, stats }: { ok?: boolean; status?: number; contentLength?: number; stats?: { reads: number } } = {}) {
  return (_url: string, init?: { signal?: AbortSignal }) => {
    if (!ok) {
      return Promise.resolve({
        ok, status, headers: { get: () => null },
        body: { getReader: () => ({ read: () => Promise.resolve({ done: true, value: undefined }) }) },
      });
    }
    const signal = init?.signal;
    let i = 0;
    return Promise.resolve({
      ok, status,
      headers: { get: (n: string) => (n.toLowerCase() === "content-length" && contentLength != null ? String(contentLength) : null) },
      body: {
        getReader() {
          return {
            read(): Promise<{ done: boolean; value?: Uint8Array }> {
              if (stats) stats.reads++;
              const step = steps[i++];
              if (!step) return Promise.resolve({ done: true, value: undefined });
              if (step.failWith) return Promise.reject(step.failWith);
              if (step.hang) {
                return new Promise((_resolve, reject) => {
                  const onAbort = () => reject(new Error("AbortError: signal aborted"));
                  // 真 fetch 在"已经 abort 的流"上 read 会立刻 reject，不是等下一次 abort
                  if (signal?.aborted) { onAbort(); return; }
                  signal?.addEventListener("abort", onAbort);
                });
              }
              const bytes = step.bytes ?? new Uint8Array();
              if (!step.ms) return Promise.resolve({ done: false, value: bytes });
              // 延时帧也必须尊重 AbortSignal：真 fetch 在 abort 时会让在途的 read()
              // 直接 reject，桩要是只对 hang 那一帧模拟，"过早掐断"这类 bug 就看不见
              return new Promise((resolve, reject) => {
                const onAbort = () => {
                  clearTimeout(t);
                  reject(new Error("AbortError: signal aborted"));
                };
                const t = setTimeout(() => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve({ done: false, value: bytes });
                }, step.ms);
                signal?.addEventListener("abort", onAbort);
              });
            },
          };
        },
      },
    });
  };
}

const chunk = (s: string) => new Uint8Array(Buffer.from(s));
const repeat = (n: number) => new Uint8Array(n);

function downloader(overrides: Record<string, unknown> = {}) {
  return createDownloader({ logger: silent, headerTimeoutMs: 5000, stallMs: 100, ...overrides });
}

describe("正常路径", () => {
  it("内容按序落盘、进度按 content-length 递增、结束才返回", async () => {
    const { fsImpl, created, paths } = fakeFsImpl();
    const steps: Step[] = [{ bytes: chunk("AAAA") }, { bytes: chunk("BBBB") }];
    const dl = downloader({ fetchImpl: scriptedFetch(steps, { contentLength: 8 }), fsImpl });
    const pct: number[] = [];
    await dl("https://x/part1", "/tmp/part1", 1, (p) => pct.push(p));
    expect(paths).toEqual(["/tmp/part1"]);
    expect(created[0].chunks.map((c) => c.toString())).toEqual(["AAAA", "BBBB"]);
    expect(pct).toEqual([50, 100]);
    expect(created[0].ended).toBe(true);
    expect(created[0].destroyed).toBe(false);
  });

  it("没有 content-length 时不报进度（否则前端会显示 NaN%）", async () => {
    const { fsImpl } = fakeFsImpl();
    const onProgress = vi.fn();
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: chunk("xx") }]), fsImpl });
    await dl("https://x/a", "/tmp/a", 1, onProgress);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("看门狗是「空闲」超时而不是总时长：每 40ms 来一片、共 200ms，100ms 看门狗不该掐", async () => {
    const { fsImpl } = fakeFsImpl();
    const steps: Step[] = Array.from({ length: 5 }, () => ({ bytes: repeat(10), ms: 40 }));
    const dl = downloader({ fetchImpl: scriptedFetch(steps, { contentLength: 50 }), fsImpl, stallMs: 100 });
    const t0 = Date.now();
    await dl("https://x/slow", "/tmp/slow", 1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(180);
  });
});

describe("停流与失败必须掐断并清理", () => {
  it("响应体停住：到点必须 abort，而不是永久挂在 read() 上", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl();
    const steps: Step[] = [{ bytes: repeat(10) }, { hang: true }];
    const dl = downloader({ fetchImpl: scriptedFetch(steps, { contentLength: 1000 }), fsImpl, stallMs: 60 });
    const t0 = Date.now();
    await expect(dl("https://x/stalled", "/tmp/stalled", 1024)).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(2000);            // 真被看门狗掐掉
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/stalled"]);            // 半截文件必须删
  });

  it("响应头到手却一个字节都不发：第一次 read() 就得被看门狗管住", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl();
    const dl = downloader({ fetchImpl: scriptedFetch([{ hang: true }], { contentLength: 1000 }), fsImpl, stallMs: 60 });
    const t0 = Date.now();
    await expect(dl("https://x/no-first-byte", "/tmp/no-first-byte", 1024)).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/no-first-byte"]);
  });

  it("上游中途抛错：错误原样上抛，不许被换成没信息的「下载失败」", async () => {
    const { fsImpl, unlinked } = fakeFsImpl();
    const err = new Error("ECONNRESET");
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(5) }, { failWith: err }]), fsImpl });
    await expect(dl("https://x/reset", "/tmp/reset", 1024)).rejects.toThrow("ECONNRESET");
    expect(unlinked).toEqual(["/tmp/reset"]);
  });

  it("写盘失败也要删掉残缺文件并把错误抛出去", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl({ errorOnEnd: new Error("ENOSPC") });
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(2048) }]), fsImpl });
    await expect(dl("https://x/full", "/tmp/full", 1024)).rejects.toThrow("ENOSPC");
    expect(unlinked).toEqual(["/tmp/full"]);
    expect(created[0].destroyed).toBe(true);
  });

  it("HTTP 非 2xx 直接失败，连文件都不创建", async () => {
    const { fsImpl, created, unlinked } = fakeFsImpl();
    const dl = downloader({ fetchImpl: scriptedFetch([], { ok: false, status: 404 }), fsImpl });
    await expect(dl("https://x/gone", "/tmp/gone", 1024)).rejects.toThrow("下载失败: HTTP 404");
    expect(created).toHaveLength(0);
    expect(unlinked).toHaveLength(0);
  });

  it("响应头超时：拿不到头就不许再等", async () => {
    const fetchImpl = (_u: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("AbortError: headers")));
      });
    const dl = downloader({ fetchImpl, fsImpl: fakeFsImpl().fsImpl, headerTimeoutMs: 60 });
    await expect(dl("https://x/slow-headers", "/tmp/slow-headers", 1024)).rejects.toThrow(/headers/);
  });

  it("字节数不足 minSize 时报出实际字节数（半截包不能当缓存）", async () => {
    const { fsImpl, unlinked } = fakeFsImpl();
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(10) }], { contentLength: 10 }), fsImpl });
    await expect(dl("https://x/tiny", "/tmp/tiny", 1024)).rejects.toThrow("下载的文件太小 (10 字节)");
    // R3-19：这一支在 try/finally 之外，finally 里那句删除够不着它——残缺文件得自己清。
    // 不许赌上层记得清：调用点今天有两处，明天可能有三处，而这只下载器的门面话就是"不留残缺文件"。
    expect(unlinked).toEqual(["/tmp/tiny"]);
  });

  it("清理本身失败也不许顶掉「文件太小」那句真因", async () => {
    const { fsImpl, unlinked } = fakeFsImpl({ unlinkError: new Error("EBUSY: locked") });
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(10) }], { contentLength: 10 }), fsImpl });
    await expect(dl("https://x/locked", "/tmp/locked", 1024)).rejects.toThrow("下载的文件太小 (10 字节)");
    expect(unlinked).toEqual(["/tmp/locked"]);
  });
});

describe("背压：盘写不动时不许一直从网络读", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("write() 返回 false 就停下来等 drain（不理会会把整卷 80MB 堆进堆外内存）", async () => {
    const stats = { reads: 0 };
    const created: FakeWs[] = [];
    const { fsImpl } = fakeFsImpl({ created, writeResult: false });
    const steps: Step[] = [{ bytes: repeat(10) }, { bytes: repeat(10) }, { bytes: repeat(10) }];
    const dl = downloader({ fetchImpl: scriptedFetch(steps, { contentLength: 30, stats }), fsImpl, stallMs: 60000 });
    const p = dl("https://x/bp", "/tmp/bp", 1);
    await sleep(20);
    expect(stats.reads).toBe(1);            // 第一帧没落盘，就不该再要第二帧
    const ws = created[0];
    ws.emit("drain");
    await sleep(20);
    expect(stats.reads).toBe(2);
    ws.emit("drain");
    await sleep(20);
    expect(stats.reads).toBe(3);
    ws.emit("drain");
    await expect(p).resolves.toBeUndefined();
    expect(stats.reads).toBe(4);            // 第 4 次读到 done
    expect(ws.writes).toBe(3);
  });

  it("等 drain 期间流报错：必须当场失败并删掉残缺文件，绝不能挂死", async () => {
    const created: FakeWs[] = [];
    const { fsImpl, unlinked } = fakeFsImpl({ created, writeResult: false });
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(10) }, { bytes: repeat(10) }], { contentLength: 20 }), fsImpl, stallMs: 60000 });
    const p = dl("https://x/eio", "/tmp/eio", 1);
    await sleep(20);
    created[0].emit("error", new Error("EIO"));
    await expect(p).rejects.toThrow("EIO");
    expect(unlinked).toEqual(["/tmp/eio"]);   // 半截文件不能留给下次当缓存
    expect(created[0].destroyed).toBe(true);
  });

  it("盘一直写不动、网络也不再发：看门狗必须还能掐断它（等 drain 不等于脱离看门狗）", async () => {
    const created: FakeWs[] = [];
    const { fsImpl, unlinked } = fakeFsImpl({ created, writeResult: false });
    // 第一帧把 write 卡住；此后上游也没有第二帧
    const stats = { reads: 0 };
    const dl = downloader({
      fetchImpl: scriptedFetch([{ bytes: repeat(10) }, { hang: true }], { contentLength: 1000, stats }),
      fsImpl, stallMs: 60,
    });
    const t0 = Date.now();
    const p = dl("https://x/wedged", "/tmp/wedged", 1024);
    // 全程没人发 drain、也没人 abort 调用方 signal：唯一的出路是空闲看门狗
    await expect(p).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/wedged"]);
  });
});

/**
 * 总长硬顶（R3-18）：对端"慢而不停"时那两道旧闸都不会响
 *
 * `headerTimeoutMs` 一拿到响应头就被清掉，此后只剩"60 秒没有新字节"这一道空闲看门狗。
 * 对端只要每 59 秒滴一块字节，两道闸全程沉默，而 TTS 这条腿的 promise 是**全服务器共享**的
 * （`server/lib/tts-resource-gate.mjs`）——它不 settle，后来每个人都只能跟着等，
 * 界面上就是「点启用一直转圈」，而且除了重启后端没有出口。model-proxy 那条腿早就有
 * `MODEL_DOWNLOAD_MAX_MS`，这一腿当时没有。
 */
describe("总长硬顶：一滴一滴喂、空闲看门狗永不触发的那一形", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 只问"这一发在 ms 之内 settle 了没有"——红要红在断言上，不许拿 vitest 的 5 秒超时当读数 */
  function settleWithin(p: Promise<unknown>, ms: number) {
    return new Promise<{ kind: string; reason?: unknown }>((resolve) => {
      // 先给 p 挂上 handlers：不然超时那一支先返回之后，p 的拒绝就成未处理拒绝
      p.then(() => resolve({ kind: "resolved" }), (reason) => resolve({ kind: "rejected", reason }));
      setTimeout(() => resolve({ kind: "pending" }), ms);
    });
  }

  it("每 30ms 滴一点、帧间隔永远够不到空闲看门狗：总长顶到点必须掐掉并说清真因", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl();
    // 40 帧 × 30ms ≈ 1.2 秒，帧间隔 30ms < stallMs 5000ms ⇒ 空闲看门狗全程不会响；
    // 总字节 40 < minSize 1024 ⇒ 没有总长顶时这一发"只是"下完一份小包再报字节不足，不是撞顶
    const steps: Step[] = Array.from({ length: 40 }, () => ({ bytes: repeat(1), ms: 30 }));
    const dl = downloader({
      fetchImpl: scriptedFetch(steps, { contentLength: 1_000_000_000 }), fsImpl, stallMs: 5000, totalMs: 150,
    });
    const t0 = Date.now();
    await expect(dl("https://x/drip", "/tmp/drip", 1024)).rejects.toThrow(/总长硬顶/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/drip"]);
  });

  /** 保护性判据（写下来就是绿的，不算立红的成绩）：顶不能把合法的慢下载一起掐掉 */
  it("合法的慢下载（每 40ms 一片、总共 200ms、字节够 minSize）不许被总长顶掐掉", async () => {
    const { fsImpl } = fakeFsImpl();
    const steps: Step[] = Array.from({ length: 5 }, () => ({ bytes: repeat(2048), ms: 40 }));
    const dl = downloader({ fetchImpl: scriptedFetch(steps, { contentLength: 10240 }), fsImpl, stallMs: 5000, totalMs: 5000 });
    await expect(dl("https://x/legit-slow", "/tmp/legit-slow", 1024)).resolves.toBeUndefined();
  });

  it("字节收全了、写盘的 end() 永远不落地：总长顶也必须把它叫醒（那时 read() 早已不再被调用）", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl({ neverFinishEnd: true });
    const dl = downloader({
      fetchImpl: scriptedFetch([{ bytes: repeat(2048) }], { contentLength: 2048 }), fsImpl, stallMs: 5000, totalMs: 150,
    });
    const outcome = await settleWithin(dl("https://x/endless", "/tmp/endless", 1), 1500);
    expect(outcome.kind, `这一发本该被总长顶掐掉，实得 ${outcome.kind}`).toBe("rejected");
    expect(String(outcome.reason)).toMatch(/总长硬顶/);
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/endless"]);
  });

  it("调用方在 end() 那一等里取消：必须 reject，不许把没人等的半截文件当「下载完成」", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl({ neverFinishEnd: true });
    const ac = new AbortController();
    const dl = downloader({
      fetchImpl: scriptedFetch([{ bytes: repeat(2048) }], { contentLength: 2048 }), fsImpl, stallMs: 60000, totalMs: 60000,
    });
    const p = dl("https://x/cancel-end", "/tmp/cancel-end", 1, null, { signal: ac.signal });
    await sleep(30);
    expect((await settleWithin(p, 50)).kind, "还没取消，这一发本就该在 end() 上等").toBe("pending");
    ac.abort();
    const outcome = await settleWithin(p, 1500);
    expect(outcome.kind, `取消之后必须 reject（否则半截文件会被当成下完），实得 ${outcome.kind}`).toBe("rejected");
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/cancel-end"]);
  });
});

describe("调用方取消", () => {
  it("外部 signal 取消时同样掐断、清理，并把监听摘掉", async () => {
    const { fsImpl, unlinked, created } = fakeFsImpl();
    const ac = new AbortController();
    const dl = downloader({ fetchImpl: scriptedFetch([{ hang: true }], { contentLength: 1000 }), fsImpl, stallMs: 60000 });
    const p = dl("https://x/cancel", "/tmp/cancel", 1024, null, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(p).rejects.toThrow(/aborted/);
    expect(created[0].destroyed).toBe(true);
    expect(unlinked).toEqual(["/tmp/cancel"]);
  });

  it("反复复用同一个 signal 下载多次，不能每次留一个 abort 监听器", async () => {
    // 全服务器共用一个 AbortController 去下载 4 个分卷 + 反复重试：只加不减就会把
    // MaxListeners 刷爆，而且每个旧闭包都引着那次下载的 buffer
    const added = vi.fn();
    const removed = vi.fn();
    const signal = { addEventListener: added, removeEventListener: removed } as unknown as AbortSignal;
    const dl = downloader({ fetchImpl: scriptedFetch([{ bytes: repeat(10) }]), fsImpl: fakeFsImpl().fsImpl });
    for (let i = 0; i < 30; i++) await dl("https://x/loop", "/tmp/loop", 0, null, { signal });
    expect(added).toHaveBeenCalledTimes(30);
    expect(removed).toHaveBeenCalledTimes(30);
  });
});

describe("真 socket 复现一次停流（防止假上游自补故障）", () => {
  /**
   * 一只目录装这一组的所有落盘目标，收尾一起删。原来是每调一次 `mkdtempSync` 起一只新的、
   * 谁都不删——一次全量单测就在 `%TEMP%` 里留几只空 `anr-dl-*`（2026-10-22 清出 24 只）。
   */
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-dl-"));
  let tmpSeq = 0;
  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows 上偶发占用：留给系统 */ }
  });
  const tmpFile = () => path.join(tmpDir, `part-${tmpSeq++}.bin`);
  // 走 Node 真正的 fetch（setup.ts 把桩装成"没 mock 就抛"，这里要的是真实现）
  const realFetchImpl = (url: string, init?: unknown) =>
    (globalThis as unknown as { __nodeFetch: (u: string, i?: unknown) => Promise<unknown> }).__nodeFetch(url, init);

  function serve(handler: http.RequestListener) {
    const server = http.createServer(handler);
    return new Promise<{ url: (p: string) => string; close: () => void }>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as { port: number }).port;
        resolve({
          url: (p) => `http://127.0.0.1:${port}${p}`,
          close: () => { (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); server.close(); },
        });
      });
    });
  }

  it("服务端发完响应头就不吭声：真 fetch 的 read() 会被看门狗掐断并删掉半截文件", async () => {
    const srv = await serve((_req, res) => {
      // connection: close —— 被 abort 的连接若被池化复用，会把下一个用例的 fetch 一起拖死
      res.writeHead(200, { "content-length": "100000", connection: "close" });
      res.write("部分内容");
      // 故意不再 send 任何数据，也不 end
    });
    const dest = tmpFile();
    const dl = downloader({ fetchImpl: realFetchImpl, stallMs: 150, headerTimeoutMs: 5000 });
    const t0 = Date.now();
    await expect(dl(srv.url("/part"), dest, 1024)).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fs.existsSync(dest)).toBe(false);   // 真 unlink 走的是真 fs
    srv.close();
  });

  it("真 socket 只回头、不给首字节：同样必须在看门狗时间内结束", async () => {
    const srv = await serve((_req, res) => {
      res.writeHead(200, { "content-length": "100", connection: "close" });
      res.flushHeaders();                       // 头到手，body 一个字节都不发
    });
    const dest = tmpFile();
    const dl = downloader({ fetchImpl: realFetchImpl, stallMs: 150, headerTimeoutMs: 5000 });
    const t0 = Date.now();
    await expect(dl(srv.url("/empty"), dest, 1024)).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fs.existsSync(dest)).toBe(false);
    srv.close();
  });

  it("真 socket 一滴一滴喂（每 40ms 一块，空闲看门狗全程不响）：总长顶必须掐断并删掉半截文件", async () => {
    const srv = await serve((_req, res) => {
      res.writeHead(200, { "content-length": String(1024 * 1024), connection: "close" });
      const ticker = setInterval(() => res.write(Buffer.alloc(64)), 40);
      res.on("close", () => clearInterval(ticker));
    });
    const dest = tmpFile();
    const dl = downloader({ fetchImpl: realFetchImpl, stallMs: 5000, headerTimeoutMs: 5000, totalMs: 200 });
    const t0 = Date.now();
    await expect(dl(srv.url("/drip"), dest, 1024)).rejects.toThrow(/总长硬顶/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fs.existsSync(dest)).toBe(false);
    srv.close();
  });

  it("真流式下载：字节数与进度都对", async () => {
    const body = Buffer.alloc(4096, 0x41);
    const srv = await serve((_req, res) => {
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, 2048));
      setTimeout(() => { res.end(body.subarray(2048)); }, 20);
    });
    const dest = tmpFile();
    const dl = downloader({ fetchImpl: realFetchImpl, stallMs: 2000 });
    const pct: number[] = [];
    await dl(srv.url("/part"), dest, 1024, (p) => pct.push(p));
    expect(fs.readFileSync(dest).length).toBe(4096);
    expect(pct[pct.length - 1]).toBe(100);
    srv.close();
    fs.rmSync(path.dirname(dest), { recursive: true, force: true });
  });
});
