/**
 * 二期（笔记／摘要整叠上云）的挂点（文档 §34 分期那一节／§43.5 拍的那句"一格装这本书的这一类整叠"）。
 *
 * 两只手各管一头：
 *
 * - `scheduleCellPushGated`：产品代码里**唯一**通往 `cell.ts` 发射手的那一扇门。两道闸（⑩／㉞）在这里过
 *   一次，而不是在七个调用点各抄一遍——抄七遍的结局是漏一处，而静态那条判据（`cloud-enable-gate.test.ts`）
 *   按"调用点上 40 行内有没有闸"扫，扇面收成一处它才扫得准。
 * - `useCloudCellSync`：切书那一下不等满防抖，上一本那一叠立刻发出去（读者很可能再也不回到那一本，
 *   等满 8 秒等于那一叠没上云）。与一期的 `useCloudProgressSync` 同一根理由。
 *
 * 写腿为什么挂在**每一处**保存／删除上而不做定时轮询：笔记一次编辑改的是"这本书的这一类"整叠的签名，
 * `cell.ts` 里那一格 `lastSent` 会让内容没变的第二次点空转，所以多点几下不多花一发公网。
 */
import { useEffect, useRef } from "react";
import { useNovelStore } from "@/stores/novel-store";
import { loadCloudConfig } from "@/cloud/auth";
import { flushCellPush, scheduleCellPush, type CloudCellKind } from "@/cloud/cell";

/** 总开关关着时，这一扇门后压根不会排上队（⑩／㉞） */
export async function scheduleCellPushGated(novelId: string, kind: CloudCellKind): Promise<void> {
  if (!novelId) return;
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return;
  scheduleCellPush(novelId, kind);
}

/**
 * 挂在笔记／摘要那一面上：离开这一面或换到另一本书，把上一本欠着的那两叠立刻补发出去。
 * `flushCellPush` 只发已经排上队的（闸关着时手里压根没有计时器），所以不再判它一道闸。
 */
export function useCloudCellSync(): void {
  const novelId = useNovelStore((s) => s.currentNovel?.id ?? "");
  const prevId = useRef<string>("");

  useEffect(() => {
    if (prevId.current && prevId.current !== novelId) {
      flushCellPush(prevId.current, "notes");
      flushCellPush(prevId.current, "summaries");
    }
    prevId.current = novelId;
  }, [novelId]);

  useEffect(() => () => {
    if (!prevId.current) return;
    flushCellPush(prevId.current, "notes");
    flushCellPush(prevId.current, "summaries");
  }, []);
}
