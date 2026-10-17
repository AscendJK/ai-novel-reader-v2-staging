/**
 * Realtime 合并完那一声铃（页面内通知，形状照 `pending.ts` 那一对）。
 *
 * 合并落库之后，挂着的界面（书架计数、阅读位置那几样）读的是本机库——它们自己不知道
 * 刚才被后台合过。这里喊一句「数据到了」，订阅方去重读**本机**那一份：
 * **不许因此多发一发公网请求**（口径 ⑩；要新鲜的全量有「读取云端书库」那颗按钮）。
 */

type CloudDataArrivedListener = () => void;
const listeners = new Set<CloudDataArrivedListener>();

export function onCloudDataArrived(listener: CloudDataArrivedListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyCloudDataArrived(): void {
  for (const listener of [...listeners]) listener();
}
