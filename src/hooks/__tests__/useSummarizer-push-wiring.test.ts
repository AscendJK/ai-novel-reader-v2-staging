import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * 静态接线锚（第八轮 P2）：runTask 的 `finally { onDone(); onPush(); }` 落在
 * 「任务仍在册」的窗口里（队列 settleWith→removeTask 在 body resolve 之后），
 * onPush 直发 pushNow 必被 sync-client 的 isAiRunning 闸吃掉——所以接线必须经
 * `runWhenAiIdle` 挂到排空那一刻。
 *
 * 行为核心在 `src/lib/__tests__/ai-state.test.ts` 的 runWhenAiIdle 四臂（真队列）；
 * 这里钉 useSummarizer 的接线没被摘掉。锚的已知弱点（静态可绕）如实记档：
 * 它保证"调用了"，不保证"调用得对"——后者由行为臂与 main-flows 的
 * 「批量跑完要补一次同步」共同看着。
 */
describe("useSummarizer 的补推接线经 runWhenAiIdle（第八轮 P2）", () => {
  it("onPush 不许直发 pushNow，必须挂起闸", () => {
    const src = readFileSync(path.resolve(__dirname, "../useSummarizer.ts"), "utf8");
    const onPushLine = src.split(/\r?\n/).find((l) => l.includes("onPush:"));
    expect(onPushLine, "onPush 接线行必须存在").toBeTruthy();
    expect(onPushLine, "onPush 必须经 runWhenAiIdle 挂起闸").toContain("runWhenAiIdle");
  });
});
