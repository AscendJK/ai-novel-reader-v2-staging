/**
 * TTS 资源的下载器（从 routes/rag.js 抽出）
 *
 * 这条路径上最贵的两个失败都不体现在"这次下载失败"上：
 *  - 跨境链路中途断流时 `reader.read()` 会永久挂起且不报错，没有空闲看门狗，
 *    整条下载通道（全服务器共享同一个 promise）就卡死到进程重启；
 *  - 失败后不删残缺文件，下一次 `minSize` 校验会把半截包当成有效缓存放行。
 * 所以要能"观察到掐断与清理"，fetch / fs / 两段超时都可注入。默认值与抽出前一致。
 *
 * 09-27 抽出时只有 TTS 一个调用点；现在嵌入模型的镜像回源（`/api/rag/model-proxy`）也走这一只
 * （#354 乙：那条腿上原来挂的是 120 秒**绝对**超时＋整只进内存，慢网下一发都落不了地）。
 * 日志前缀因此跟着调用点走（`tag`），两腿的现场不能在日志里混成一格。
 *
 * 第三道闸（`totalMs`，R3-18）是后补的：响应头一到手 `headerTimeoutMs` 就被清，此后只剩"多久没
 * 新字节"这一道**相对**计时——对端一滴一滴喂就永远不触发它，共享的那只 promise 于是永不 settle。
 * 顶必须管到写盘收尾（`end()` 那一等）：那时 `read()` 早就不在被调用了，空闲看门狗没有着力点。
 */
import defaultFs from "node:fs";

export function createDownloader(options = {}) {
  const {
    fetchImpl = (url, init) => fetch(url, init),
    fsImpl = defaultFs,
    headerTimeoutMs = 300000,   // 响应头超时：5 分钟
    stallMs = 60000,            // 响应体空闲看门狗：60 秒没有新字节就掐
    // 单发总长硬顶：15 分钟——最大那一卷约 80MB，按这台实测到的跨境裸速 182KB/s 算要 7.4 分钟，
    // 留一倍余量；再慢的连接就不是"等它"能救的了（固有代价：合法但更慢的一发会被掐掉重下）。
    // 必须比 `headerTimeoutMs` 大：撞在等响应头那一段时，说的还是 fetch 那句 AbortError。
    totalMs = 900000,
    logger = console,
    tag = "[tts-proxy]",
  } = options;

  /**
   * 从 URL 下载文件（流式写入磁盘，带超时、大小校验、进度回调）
   */
  return async function downloadFile(url, destPath, minSize = 1024, onProgress, { signal } = {}) {
    logger.log(`${tag} 下载: ${url}`);
    const controller = new AbortController();
    // 响应头超时；拿到响应头后清除，改用响应体"空闲看门狗"
    const timeout = setTimeout(() => controller.abort(), headerTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    // 总长硬顶从"开始等响应头"那一刻起算，覆盖整发（含写盘收尾）。abort 时带上这句话：
    // 真 fetch 会把 reason 原样抛出来，假上游那些自己 new AbortError 的桩则由下面的转换接住——
    // 两处都要说清真因，别让 SSE 上只剩 "This operation was aborted" 那种没人看得懂的现场。
    let totalTripped = false;
    const capError = new Error(`下载撞上总长硬顶（${Math.round(totalMs / 1000)} 秒还没下完），已掐掉并删掉半截文件`);
    const totalTimer = setTimeout(() => {
      totalTripped = true;
      logger.error(`${tag} 下载超过总长上限 ${Math.round(totalMs / 1000)}s，中断: ${url}`);
      controller.abort(capError);
    }, totalMs);
    let bodyWatchdog = null;
    // 函数作用域声明：下载完成后 minSize 校验在 try/finally 之外引用它
    let received = 0;
    try {
      const response = await fetchImpl(url, { redirect: "follow", signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok) throw new Error(`下载失败: HTTP ${response.status}`);

      const contentLength = parseInt(response.headers.get("content-length") || "0");
      const reader = response.body.getReader();
      const ws = fsImpl.createWriteStream(destPath);
      // 写失败当场记住：只等最后 end() 的 error 事件的话，中途坏掉的流还会继续被
      // 喂数据，最后那个 error 也未必还发得出来
      let wsError = null;
      ws.on("error", (e) => { wsError = e; });
      // 背压：write() 返回 false 是流在说"内部队列满了"。不理会就是边收网络边把没
      // 落盘的字节全堆在堆外（实测一卷 80MB，--max-old-space-size 拦不住）。
      // 等 drain 必须同时等 error/close/abort——流报错之后 drain 永远不会来，只等
      // drain 就等于把"涨内存"换成"永久挂死"。abort 那一路尤其要紧：卡在 write 上
      // 时循环不再调用 reader.read()，空闲看门狗没有着力点，除非它能把这次等待叫醒。
      const waitDrain = () => new Promise((resolve) => {
        const onInternalAbort = () => resolve();
        const done = () => {
          ws.removeListener("drain", done);
          ws.removeListener("error", done);
          ws.removeListener("close", done);
          controller.signal.removeEventListener("abort", onInternalAbort);
          resolve();
        };
        ws.on("drain", done);
        ws.on("error", done);
        ws.on("close", done);
        controller.signal.addEventListener("abort", onInternalAbort, { once: true });
      });
      const armBodyWatchdog = () => {
        if (bodyWatchdog) clearTimeout(bodyWatchdog);
        bodyWatchdog = setTimeout(() => {
          logger.error(`${tag} 下载停滞超过 ${stallMs / 1000}s，中断: ${url}`);
          controller.abort();
        }, stallMs);
      };

      try {
        armBodyWatchdog();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          armBodyWatchdog(); // 收到数据即重置
          if (!ws.write(Buffer.from(value))) await waitDrain();
          if (wsError) throw wsError;   // 走下面的 catch：destroy + 删掉残缺文件
          received += value.length;
          if (onProgress && contentLength > 0) {
            onProgress(Math.round((received / contentLength) * 100));
          }
        }
        ws.end();
        if (!wsError) {
          // 这一等也必须听 abort：字节收全之后 read() 再也不被调用，空闲看门狗与总长顶都只能在
          // signal 上说话，只等 finish/error 的话盘那侧一旦不认账就又是一次永不 settle
          await new Promise((resolve, reject) => {
            ws.on("finish", resolve);
            ws.on("error", reject);
            controller.signal.addEventListener("abort", () => {
              reject(controller.signal.reason ?? new Error("AbortError: signal aborted"));
            }, { once: true });
          });
        }
        if (wsError) throw wsError;
      } catch (e) {
        ws.destroy();
        // 下载中断/失败时删除残缺文件，避免后续 size 校验误判为有效缓存
        try { fsImpl.unlinkSync(destPath); } catch { /* 还没建出来 */ }
        // 假上游自己 new 的 AbortError 不带 reason，撞顶那一眼的真因由这里换上（别的错误原样上抛）
        if (totalTripped && /abort/i.test(`${e?.name ?? ""} ${e?.message ?? ""}`)) throw capError;
        throw e;
      } finally {
        if (bodyWatchdog) clearTimeout(bodyWatchdog);
      }
    } finally {
      clearTimeout(timeout);
      clearTimeout(totalTimer);
      // 调用方的 signal 是全服务器共用的那个 controller：监听不移除就会一次连接
      // 挂一个，反复重试后把 MaxListeners 刷爆并且旧闭包一直引着 buffer
      signal?.removeEventListener("abort", onAbort);
    }

    if (received < minSize) {
      // 这一支在 try/finally 之外：上面那句删除够不着它，残缺文件得自己清掉。
      // 不交给上层——调用点有两处不等于永远是两处，而这只下载器的门面话是"失败不留残缺文件"。
      try { fsImpl.unlinkSync(destPath); } catch { /* 还没建出来 */ }
      throw new Error(`下载的文件太小 (${received} 字节)，可能不是有效文件`);
    }
    logger.log(`${tag} 已下载: ${(received / 1024 / 1024).toFixed(1)} MB`);
  };
}
