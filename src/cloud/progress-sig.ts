/**
 * 进度幂等签名（推送账 `lastSent` 的钥匙）——**独立成模块**是为了让 sync-bridge（后端腿）
 * 也能记账而不起循环依赖：`progress.ts` import 库层（repositories），库层又会被 sync-bridge 引。
 *
 * 背景（对抗复审 A4 实锤）：后端送来的进度经 `applySyncData` 写进 store 后，
 * `useCloudProgressSync` 盯着 `updatedAt` 变化会把它当"本机改动"8 秒后推上云——
 * 内容相同时纯白打一发；竞态窗内还可能让后端旧值抢先盖掉云上更新的进度。
 * 后端腿落地时按**同一公式**记一笔 `lastSent`，签名相同 ⇒ 推手判 `unchanged` 直接销账。
 * 两处不许各改一半——判据 `sync-bridge-progress-echo.test.ts` 钉着同一枚公式。
 */

/** 推送上云的那几格拼出来的签名（undefined 与 0 分开）；key＝那本书的字节指纹 */
export function progressSentSig(key: string, chapterIndex: number, scrollTop: number | undefined, chapterOffset: number | undefined, deviceMs: number): string {
  const n = (v: number | undefined) => (v === undefined ? "x" : String(v));
  const iso = new Date(deviceMs).toISOString();
  return `${key}|${n(chapterIndex)}|${n(scrollTop)}|${n(chapterOffset)}|${iso}`;
}
