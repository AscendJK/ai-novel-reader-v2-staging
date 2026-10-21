/**
 * 云端“登录成功”后的补账：只在**本机有待补推账**时跑，普通登录不增加任何公网请求。
 *
 * 顺序必须是先拉后补（与开机那一趟同一口径）：
 *  - 笔记/摘要：拉取按 id 合并，补推再走服务端 union；
 *  - 进度/地图/图谱：拉取本身按设备时刻 LWW，本机较新的不会被旧云值盖掉；拉完再补推赢家。
 */
import { getLiveSession, loadCloudConfig } from "./auth";
import { pullCloudProgress } from "./progress";
import { pullCloudCells } from "./cell";
import { pullCloudStacks } from "./stack";
import { flushUnsent, loadUnsent } from "./unsent";
import { CLOUD_GRAPHS_KIND, CLOUD_MAPS_KIND, CLOUD_NOTES_KIND, CLOUD_SUMMARIES_KIND } from "./client";

export async function reconcileCloudAfterSignIn(): Promise<void> {
  if (loadUnsent().length === 0) return;
  const cfg = await loadCloudConfig();
  if (cfg?.enabled !== true) return;
  const live = await getLiveSession(cfg);
  if (!live.ok) return;
  const creds = { cfg, session: live.session };
  await Promise.allSettled([
    pullCloudProgress({}, creds),
    pullCloudCells(CLOUD_NOTES_KIND, {}, creds),
    pullCloudCells(CLOUD_SUMMARIES_KIND, {}, creds),
    pullCloudStacks(CLOUD_MAPS_KIND, {}, creds),
    pullCloudStacks(CLOUD_GRAPHS_KIND, {}, creds),
  ]);
  await flushUnsent();
}
