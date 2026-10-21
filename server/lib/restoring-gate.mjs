/**
 * 恢复窗拒写那一扇（从 `server/index.js` 抽出，好让它自己有判据）。
 *
 * 恢复整段（快照 → 换库）里落进来的写会被随后的换库吞掉，而客户端拿到的是 200——
 * 那是静默丢数据。所以这一段必须把请求挡在路由之前。挡的位置与挡的动作分两处钉：
 *  - 这里：旗子挂着 ⇒ 503 + 那句实话、旗子落下 ⇒ 放行（真 Express 臂在
 *    `src/sync/__tests__/server-restore-gate.test.ts`）；
 *  - 挂载顺序：同那份判据里还钉着"这行必须在路由之前"，否则摘掉 `app.use` 或把它挪到
 *    路由后面都不会红（`snapwindow` 那只臂只读旗值，管不到中间件本身）。
 */
export const RESTORING_MESSAGE = "服务器正在恢复备份，请稍后重试";

/** @param {() => boolean} isRestoring 通常传 `database.js` 的 `isRestoringBackup` */
export function restoringGate(isRestoring) {
  return (_req, res, next) => {
    if (isRestoring()) {
      return res.status(503).json({ error: RESTORING_MESSAGE });
    }
    next();
  };
}
