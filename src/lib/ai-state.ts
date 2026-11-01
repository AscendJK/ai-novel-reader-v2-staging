/**
 * 「有没有 AI 活儿」这一位的唯一读口。
 *
 * 它原先是一个谁都能 `setAiRunning(true/false)` 的模块级布尔，而写它的地方在
 * `useSummarizer` 里 —— 面板双挂载（桌面 + 移动抽屉）时是两个实例在写同一个布尔，
 * 没有引用计数；任何一条 `finally` 漏跑（round 3 R-73 就是这种）它就永久粘在 true。
 * 症状不止是转圈：同步链 `sync-client.ts` 拿它当门控，粘住之后界面显示"已同步"
 * 却再也不上传。
 *
 * 现在它是任务队列的派生值，没人能直接写它，所以粘不住。
 */
import { useAiTaskStore, hasAiWork } from "@/stores/ai-task-store";

/** 排队中的任务也算"有活儿"：它迟早要发请求、要落库 */
export function getAiRunning(): boolean {
  return hasAiWork(useAiTaskStore.getState().tasks);
}

/**
 * 订阅运行态变化（只在真的翻转时回调）。当前没有生产代码订阅它，
 * 留着是因为它是这只布尔唯一的"外部想知道"的口子——同步进度条一类要用时从这里接。
 */
export function onAiRunningChange(fn: (running: boolean) => void): () => void {
  let last = getAiRunning();
  return useAiTaskStore.subscribe(() => {
    const next = getAiRunning();
    if (next !== last) {
      last = next;
      fn(next);
    }
  });
}

/**
 * 「等 AI 排空再办」（第八轮 P2）：空闲就立刻办；有活儿就挂到**全部排空**那一刻办。
 *
 * 为什么存在：runTask 的 `finally { onPush(); }` 落在「任务仍在册」的窗口里
 * （队列 settleWith→removeTask 在 body resolve 之后），此刻直发 pushNow 必被
 * sync-client 的 isAiRunning 闸吃掉——任务写完的那次立即同步就这样永远丢失，
 * 只剩 30 秒的周期同步兜底。挂到这里，排空的翻转回调里任务已经除名，闸自然放行；
 * 别的书还有活儿时继续等（与闸的语义一致：任何 AI 在写都不推）。
 *
 * 等待期间的多次挂起**合并成一发**：挂上来的都是同一件事（任务完成后的补推），
 * 批量 N 章的 N 次 onPush 排空后补一发就够。排空之后再起的新活儿不归这一发管
 * （订阅已摘）。
 */
let idleRunnerScheduled = false;
export function runWhenAiIdle(run: () => void): void {
  if (!getAiRunning()) {
    run();
    return;
  }
  if (idleRunnerScheduled) return;
  idleRunnerScheduled = true;
  const off = onAiRunningChange((running) => {
    if (!running) {
      off();
      idleRunnerScheduled = false;
      try {
        run();
      } catch {
        // 补发那一下自己抛错不许把闸挂死（flag 已在上面复位，这里只兜同步异常）
      }
    }
  });
}
