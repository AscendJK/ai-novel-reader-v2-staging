/**
 * 期末（偏好上云）的挂点（制作人 2026-10-11 拂晓拍「甲甲甲」，文档 §58）。
 *
 * 为什么单独一只文件、并且挂在 `AppLayout` 而不是摘要面板：这一类**没有按钮可接**——拖一下字号滑杆
 * 就是一次写，而字号／主题／朗读参数在阅读器、设置页、全局快捷键（`t` 切主题）三处都会改。
 * 挂在 `SummaryPanel` 那一只 hook 后面的症状是"在设置页挑的口味永远上不了云"，界面上一个字都不报。
 *
 * 两只手：
 * - `schedulePrefsPushGated`：产品代码里**唯一**通往 `cloud/prefs.ts` 发射手的那一扇门，⑩／㉞ 那道闸过一次。
 *   与 `scheduleCellPushGated`／`scheduleStackPushGated` **分开写**是同一条理由：静态判据
 *   （`cloud-enable-gate.test.ts`）按"每一处云端出口的上半段得有闸"扫，共用一只等于让新出口绕过判据。
 * - `useCloudPrefsSync`：订阅本机那一份的变化 ⇒ 排一次防抖推；卸载时不等满 8 秒，立刻补发。
 *
 * 从云上整份落回来的那一趟走不到这里（`lib/prefs.ts` 里 `applying` 那道闩）——否则"取回一次"会立刻
 * 变成"推回去一次"，对面那台刚挑的那套被这台原样顶回去。
 */
import { useEffect } from "react";
import { loadCloudConfig } from "@/cloud/auth";
import { flushPrefsPush, schedulePrefsPush } from "@/cloud/prefs";
import { onPrefsChanged } from "@/lib/prefs";

/** 总开关关着时，这一扇门后压根不会排上队（⑩／㉞） */
export async function schedulePrefsPushGated(): Promise<void> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return;
  schedulePrefsPush();
}

export function useCloudPrefsSync(): void {
  useEffect(() => onPrefsChanged(() => { void schedulePrefsPushGated(); }), []);
  // 离开这一面不等满防抖：读者很可能再也不动口味，等满 8 秒等于那一套没上云
  useEffect(() => () => flushPrefsPush(), []);
}
