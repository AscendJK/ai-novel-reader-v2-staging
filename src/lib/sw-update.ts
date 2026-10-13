/**
 * Service Worker 更新回调（非组件 store 部分）
 * 组件见 @/components/common/UpdateBanner
 */

let _updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null;

export function setUpdateSW(fn: (reloadPage?: boolean) => Promise<void>) {
  _updateSW = fn;
}

export function getUpdateSW(): ((reloadPage?: boolean) => Promise<void>) | null {
  return _updateSW;
}

/**
 * 「等 SW 接管」那一次自刷的记账：`main.tsx` 写、真机自检面板读。
 * 两边必须同一个键名——手机上开不了 devtools，"还在刷"和"刷到上限放弃了"
 * 只能在面板那一行里分开看。
 */
export const COI_RELOAD_KEY = "coi-reload-count";
export const MAX_COI_RELOADS = 3;

/** 默认每 30 分钟问一次新版（阅读过程中也能检测到） */
export const SW_UPDATE_POLL_MS = 30 * 60 * 1000;

/**
 * 定时问 SW 有没有新版（原先这一枪直接写在 `main.tsx` 里）。
 *
 * 抽出来是为了**能判**（第二轮代码审查 R2-11）：`registration.update()` 在拿不到新脚本时
 * 会拒绝（离线／网络抖），而原来那句 `setInterval(() => registration.update(), …)` **没有
 * `.catch`** ⇒ 未处理的拒绝。这台应用的常态就是"断网也能读"，而 console 被抓进应用内
 * DebugPanel（`main.tsx:11`）——真拒绝的话，用户会在自己那一屏里看到一条红。
 *
 * @returns `tick()` 立刻问一次（判据直接调它，不用等定时器）；`stop()` 停表。
 */
export function startUpdatePolling(
  registration: Pick<ServiceWorkerRegistration, "update">,
  intervalMs: number = SW_UPDATE_POLL_MS,
): { tick: () => Promise<boolean>; stop: () => void } {
  const tick = async (): Promise<boolean> => {
    try {
      await registration.update();
      return true;
    } catch {
      // 离线和"拿不到脚本"都是常态：收住这一发，别把未处理拒绝甩进控制台
      return false;
    }
  };
  const timer = setInterval(() => { void tick(); }, intervalMs);
  return { tick, stop: () => clearInterval(timer) };
}
