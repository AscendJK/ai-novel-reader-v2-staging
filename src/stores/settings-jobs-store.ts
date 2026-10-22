import { create } from "zustand";

/**
 * 设置页里"点下去就交给浏览器库、切页也不停"的两件事（导入备份、存储清理）的状态。
 *
 * 为什么放在组件外面：`SettingsScreen` 切分类页时把当前页整块卸载（`SettingsScreen.tsx:81-84`），
 * 但这两件事是异步的，卸载不会让它们停下。状态留在组件里，切回来就是一张新面孔——
 * 转圈没了、回执没了，按钮还亮着，同一件事能被点第二遍。
 *
 * 只存**本次会话**：刷新页面后任务本身也没了，不该再报"导入中"。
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
  /** 存储清理：正在跑的那条腿（`null`＝空闲） */
  cleanupBusy: string | null;
  /** 最后一次清理的回执 */
  cleanupMessage: SettingsJobResult | null;

  beginImport: () => void;
  setImportResult: (result: string) => void;
  endImport: () => void;
  beginCleanup: (id: string) => void;
  setCleanupMessage: (message: SettingsJobResult) => void;
  endCleanup: () => void;
}

export const useSettingsJobs = create<SettingsJobsState>((set) => ({
  importBusy: false,
  importResult: null,
  cleanupBusy: null,
  cleanupMessage: null,

  // 新一趟开始就摘掉上一趟的回执：在飞的那一发不许顶着旧数字
  beginImport: () => set({ importBusy: true, importResult: null }),
  setImportResult: (result) => set({ importResult: result }),
  endImport: () => set({ importBusy: false }),

  beginCleanup: (id) => set({ cleanupBusy: id, cleanupMessage: null }),
  setCleanupMessage: (message) => set({ cleanupMessage: message }),
  endCleanup: () => set({ cleanupBusy: null }),
}));

/** 测试用：模块级状态在一个测试文件里跨用例活着，不清就会串（同 `__resetTTSSettingsCache`） */
export function __resetSettingsJobs(): void {
  useSettingsJobs.setState({
    importBusy: false,
    importResult: null,
    cleanupBusy: null,
    cleanupMessage: null,
  });
}
