/**
 * 换身份（登录换用户／冲突改名／被拒登录回滚）时把云端那四层的**模块级内存账**清掉
 * （2026-10-15 审查 E6）。
 *
 * `cell`／`stack`／`prefs`／`progress` 各自有一份 `lastSent`（"上一次推出去的是哪一叠"）与防抖
 * 计时器，只在进程内、按内容（`kind|content_hash`）记键。四只 `clear*Schedule` 一直只有测试在调
 * ⇒ 前一位用户的账会留到下一位身上（那几只发射手执行时才按当前身份解析本机库，所以后果多半落在
 * "no_hash"上；会咬人的是"下一位恰好推同一枚内容且签名完全相同"那一形）。
 *
 * 四个出口各写一遍容易漏，所以收成一只；挂点见 `hooks/useSyncOrchestration.ts`，
 * 判据 `src/cloud/__tests__/cloud-reset-schedules.test.ts` 按点数钉着那三处。
 */
import { clearCellSchedule } from "./cell";
import { clearStackSchedule } from "./stack";
import { clearPrefsSchedule } from "./prefs";
import { clearProgressSchedule } from "./progress";

export function resetCloudSchedules(): void {
  clearCellSchedule();
  clearStackSchedule();
  clearPrefsSchedule();
  clearProgressSchedule();
}
