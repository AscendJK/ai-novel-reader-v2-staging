/**
 * 换身份（登录换用户／冲突改名／被拒登录回滚）时把云端那三层的**模块级内存账**清掉
 * （2026-10-15 审查 E6）。
 *
 * `cell`／`stack`／`progress` 各自有一份 `lastSent`（"上一次推出去的是哪一叠"）与防抖
 * 计时器，只在进程内、按内容（`kind|content_hash`）记键。三只 `clear*Schedule` 一直只有测试在调
 * ⇒ 前一位用户的账会留到下一位身上（那几只发射手执行时才按当前身份解析本机库，所以后果多半落在
 * "no_hash"上；会咬人的是"下一位恰好推同一枚内容且签名完全相同"那一形）。
 *
 * 三个出口各写一遍容易漏，所以收成一只；挂点见 `hooks/useSyncOrchestration.ts`，
 * 判据 `src/cloud/__tests__/cloud-reset-schedules.test.ts` 按点数钉着那三处。
 *
 * ⚠ **口味那一层（原来的 `cloud/prefs.ts` 与它那份 `clearPrefsSchedule`）2026-10-15 已撤**
 * （制作人拍「乙」＝口味不上云）⇒ 这里跟着少一只。
 */
import { clearCellSchedule } from "./cell";
import { clearStackSchedule } from "./stack";
import { clearProgressSchedule } from "./progress";

/**
 * ⚠ E4（2026-10-15 夜）那张**待补推账**（`unsent.ts`）**刻意不在这里清**，理由要说清：
 * 它按用户名分格存在本机（`userKey`），读它的人只会读自己那一把键 ⇒ 压根不会"带到下一位身上"
 * （与这里清的那几份模块级 `lastSent` 不同：那几份按内容记键、不带身份，才会串）。
 * 而挂在这里**会真咬人**：`handleLogin` 是先写 `sync-username`（第 617 行）再调这一只（第 620 行），
 * 于是"清"的是**刚登进来的这位**自己那本账 —— 上一位欠着的那几格（掉线时改的进度／笔记／摘要／
 * 地图／图谱）在下次开机补发之前就被抹掉，正是 E4 要修的那件事。
 * 换身份要清的只有 `deleteUserData` 那一处（删用户那一趟把它带走，见那份名单）。
 */
export function resetCloudSchedules(): void {
  clearCellSchedule();
  clearStackSchedule();
  clearProgressSchedule();
}
