import { useEffect, useRef } from "react";
import { useNovelStore } from "@/stores/novel-store";
import { loadCloudConfig } from "@/cloud/auth";
import { flushProgressPush, scheduleProgressPush } from "@/cloud/progress";

/**
 * 阅读进度上云的挂点（一期，文档 §34 分期那一节）。
 *
 * 盯的是**那一条进度的设备戳**（`readingPositions[novelId].updatedAt`），不是滚动位置：
 * `saveScrollTop` 每 3 秒动一次而**从不刷新 `updatedAt`**（`novel-store.ts:203-217` 的注释就是那条口径），
 * 所以翻页／跳章会出来一发，滚一下屏幕不会。同一枚戳第二次见到也不重发（`seenAt` 那本账）。
 *
 * 两道闸在这一层**再设一次**（⑩／㉞）：`scheduleProgressPush` 里还有同一道，
 * 但那一道在 `src/cloud/` 里面，静态那条判据（`cloud-enable-gate.test.ts`）只扫得到产品代码这一侧。
 *
 * 切书那一下不等满防抖：上一本立刻发出去（读者很可能再也不回到那一本，等满 8 秒等于丢）。
 */
export function useCloudProgressSync(): void {
  const novelId = useNovelStore((s) => s.currentNovel?.id ?? null);
  const updatedAt = useNovelStore((s) => (novelId ? s.readingPositions[novelId]?.updatedAt : undefined));
  const prevIdRef = useRef<string | null>(null);
  const seenAt = useRef(new Map<string, number>());

  useEffect(() => {
    const prevId = prevIdRef.current;
    if (prevId && prevId !== novelId) flushProgressPush(prevId);
    prevIdRef.current = novelId;
    if (!novelId || !updatedAt) return;
    if (seenAt.current.get(novelId) === updatedAt) return;
    seenAt.current.set(novelId, updatedAt);

    void (async () => {
      const cfg = await loadCloudConfig();
      if (cfg.enabled !== true) return;
      scheduleProgressPush(novelId);
    })();
  }, [novelId, updatedAt]);
}
