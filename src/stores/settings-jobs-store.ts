import { create } from "zustand";
import { getCurrentUsername } from "@/lib/user-utils";

/**
 * 设置页里"点下去就交给浏览器库、切页也不停"的两件事（导入备份、存储清理）的状态。
 *
 * 为什么放在组件外面：`SettingsScreen` 切分类页时把当前页整块卸载（`SettingsScreen.tsx:81-84`），
 * 但这两件事是异步的，卸载不会让它们停下。状态留在组件里，切回来就是一张新面孔——
 * 转圈没了、回执没了，按钮还亮着，同一件事能被点第二遍。
 *
 * 只存**本次会话**：刷新页面后任务本身也没了，不该再报"导入中"。
 *
 * **owner 那一格（只给导入用）**：导入写的是**按下那一刻那个人**的库，回执说的也是他的事。
 * 中途换身份（登录／被拒回滚／被踢下线）时甲的备份还在往甲的库里写，可屏上已经是乙的脸——
 * 不认 owner 的话乙会看到一句"导入成功：N 本"（那是给甲导的），还会被一个自己没点过的
 * "导入中"挡住键。清理不一样：删的是**这台设备**的缓存与模型，两个账号并发清同一堆文件
 * 才是坏事，所以那一格的闸与回执照旧全局，不分人。
 */

export interface SettingsJobResult {
  type: "ok" | "err";
  text: string;
}

interface SettingsJobsState {
  /** 导入备份：在飞的那一趟 */
  importBusy: boolean;
  /** 最后一次导入的回执（跑完切回来还看得见） */
  importResult: string | null;
  /** 这一趟导入属于谁（换身份之后不许挂到别人脸上） */
  importOwner: string | null;
  /** 存储清理：正在跑的那条腿（`null`＝空闲） */
  cleanupBusy: string | null;
  /** 最后一次清理的回执 */
  cleanupMessage: SettingsJobResult | null;

  beginImport: () => boolean;
  setImportResult: (result: string) => void;
  endImport: () => void;
  beginCleanup: (id: string) => void;
  setCleanupMessage: (message: SettingsJobResult) => void;
  endCleanup: () => void;
}

export const useSettingsJobs = create<SettingsJobsState>((set) => ({
  importBusy: false,
  importResult: null,
  importOwner: null,
  cleanupBusy: null,
  cleanupMessage: null,

  // 新一趟开始就摘掉上一趟的回执：在飞的那一发不许顶着旧数字
  // 第七轮 P2：busy 是单值、owner 是单值——两趟重叠时甲的收尾会把乙的「导入中」掐断、
  // 把甲的回执挂到乙脸上。busy 期间一律拒开第二趟（读侧的 owner 过滤只管显示）。
  beginImport: () => {
    if (useSettingsJobs.getState().importBusy) return false;
    set({ importBusy: true, importResult: null, importOwner: getCurrentUsername() });
    return true;
  },
  setImportResult: (result) => set({ importResult: result }),
  endImport: () => set({ importBusy: false }),

  beginCleanup: (id) => set({ cleanupBusy: id, cleanupMessage: null }),
  setCleanupMessage: (message) => set({ cleanupMessage: message }),
  endCleanup: () => set({ cleanupBusy: null }),
}));

/** 这一格此刻归不归当前这位（没登录时两边都是 `null`，算归他——单机用户不该被挡） */
function importIsMine(owner: string | null): boolean {
  return owner === getCurrentUsername();
}

/** 导入那一块的读数：不是这一位的，就当没有 */
export const selectImportBusy = (s: SettingsJobsState): boolean => s.importBusy && importIsMine(s.importOwner);
export const selectImportResult = (s: SettingsJobsState): string | null =>
  (importIsMine(s.importOwner) ? s.importResult : null);

/** 测试用：模块级状态在一个测试文件里跨用例活着，不清就会串（同 `__resetTTSSettingsCache`） */
export function __resetSettingsJobs(): void {
  useSettingsJobs.setState({
    importBusy: false,
    importResult: null,
    importOwner: null,
    cleanupBusy: null,
    cleanupMessage: null,
  });
}
