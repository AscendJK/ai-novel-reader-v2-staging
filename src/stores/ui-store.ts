import { create } from "zustand";
import { safeGetBool, safeSet } from "@/lib/storage";
import { onPrefsApplied, readPref, writePref } from "@/lib/prefs";

/**
 * 白名单里那几格读**按用户那把键**（`readPref`／`writePref`，见 `src/lib/prefs.ts` 顶上那段口径）；
 * `debugMode` 与 `offlineMode` 照旧读**整台设备那把**——它们是设备级判断，同步过去会关掉对面的云。
 */
function prefNum(base: string, fallback: number, valid?: (v: number) => boolean): number {
  const raw = readPref(base);
  if (raw === null) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && (!valid || valid(parsed)) ? parsed : fallback;
}

function getInitialTheme(): "light" | "dark" {
  const stored = readPref("novel-reader-theme");
  if (stored === "dark" || stored === "light") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function getInitialFontSize(): number {
  return prefNum("novel-reader-font-size", 18);
}

function getInitialFontWeight(): number {
  return prefNum("novel-reader-font-weight", 400);
}

function getInitialDebugMode(): boolean {
  // 设备级：整台机器那把键，不进白名单、不上云
  return safeGetBool("novel-reader-debug");
}

function getInitialLineHeight(): number {
  return prefNum("novel-reader-line-height", 1.8);
}

function getInitialParagraphSpacing(): number {
  return prefNum("novel-reader-para-spacing", 8);
}

function getInitialFontFamily(): string {
  return readPref("novel-reader-font-family") || "system-ui";
}

function getInitialOfflineMode(): boolean {
  // 设备级：这一枚决定"这台要不要连后端服务器"（云端只认它自己的开关），跟着上云等于让对面那台悄悄把后端同步关掉
  return safeGetBool("novel-reader-offline-mode");
}

function getInitialGraphCharacterLimit(): number {
  return prefNum("novel-reader-graph-char-limit", 50, (v) => v >= 10 && v <= 150);
}

function getInitialReadingMode(): "scroll" | "single" | "double" {
  const stored = readPref("novel-reader-reading-mode");
  if (stored === "single" || stored === "double") return stored;
  return "scroll";
}

function getInitialAutoSwitchPageMode(): boolean {
  // Default true unless explicitly set to "false"
  return readPref("novel-reader-auto-switch-page") !== "false";
}

function getInitialAutoReadInterval(): number {
  // 自动阅读分页模式翻页间隔（秒），持久化记住用户偏好
  return prefNum("novel-reader-auto-read-interval", 8, (v) => v >= 3 && v <= 60);
}

function getInitialAutoReadSpeed(): number {
  // 自动阅读滚动模式速度（行/秒），持久化记住用户偏好
  return prefNum("novel-reader-auto-read-speed", 2, (v) => v >= 0.5 && v <= 5);
}

interface UIState {
  theme: "light" | "dark";
  fontSize: number;
  fontWeight: number;
  debugMode: boolean;
  lineHeight: number;
  paragraphSpacing: number;
  fontFamily: string;
  offlineMode: boolean;
  graphCharacterLimit: number;
  readingMode: "scroll" | "single" | "double";
  autoSwitchPageMode: boolean;
  /** 自动阅读开关（不持久化：每次进入阅读器默认关闭，避免意外自动滚动） */
  autoReadEnabled: boolean;
  /** 自动阅读分页模式翻页间隔秒数（3-60，持久化） */
  autoReadInterval: number;
  /** 自动阅读滚动模式速度：行/秒（0.5-5，持久化） */
  autoReadSpeed: number;
  setTheme: (theme: "light" | "dark") => void;
  toggleTheme: () => void;
  setFontSize: (size: number) => void;
  setFontWeight: (weight: number) => void;
  setDebugMode: (v: boolean) => void;
  setLineHeight: (v: number) => void;
  setParagraphSpacing: (v: number) => void;
  setFontFamily: (v: string) => void;
  setOfflineMode: (v: boolean) => void;
  setGraphCharacterLimit: (v: number) => void;
  setReadingMode: (mode: "scroll" | "single" | "double") => void;
  setAutoSwitchPageMode: (auto: boolean) => void;
  setAutoReadEnabled: (v: boolean) => void;
  setAutoReadInterval: (v: number) => void;
  setAutoReadSpeed: (v: number) => void;
}

export const useUIStore = create<UIState>((set) => ({
  theme: getInitialTheme(),
  fontSize: getInitialFontSize(),
  fontWeight: getInitialFontWeight(),
  debugMode: getInitialDebugMode(),
  lineHeight: getInitialLineHeight(),
  paragraphSpacing: getInitialParagraphSpacing(),
  fontFamily: getInitialFontFamily(),
  offlineMode: getInitialOfflineMode(),
  graphCharacterLimit: getInitialGraphCharacterLimit(),
  readingMode: getInitialReadingMode(),
  autoSwitchPageMode: getInitialAutoSwitchPageMode(),
  autoReadEnabled: false,
  autoReadInterval: getInitialAutoReadInterval(),
  autoReadSpeed: getInitialAutoReadSpeed(),

  setTheme: (theme) => {
    writePref("novel-reader-theme", theme);
    set({ theme });
  },

  toggleTheme: () =>
    set((s) => {
      const next = s.theme === "light" ? "dark" : "light";
      writePref("novel-reader-theme", next);
      return { theme: next };
    }),

  setFontSize: (size) => {
    const clamped = Math.max(8, Math.min(48, size));
    writePref("novel-reader-font-size", String(clamped));
    set({ fontSize: clamped });
  },

  setFontWeight: (weight) => {
    const clamped = Math.max(100, Math.min(900, weight));
    writePref("novel-reader-font-weight", String(clamped));
    set({ fontWeight: clamped });
  },

  setDebugMode: (v) => {
    safeSet("novel-reader-debug", String(v));
    set({ debugMode: v });
  },

  setLineHeight: (v) => {
    // 修正浮点精度：先取整到 1 位小数，再限制范围
    const rounded = Math.round(v * 10) / 10;
    const clamped = Math.max(1.2, Math.min(2.4, rounded));
    writePref("novel-reader-line-height", String(clamped));
    set({ lineHeight: clamped });
  },

  setParagraphSpacing: (v) => {
    const clamped = Math.max(0, Math.min(20, v));
    writePref("novel-reader-para-spacing", String(clamped));
    set({ paragraphSpacing: clamped });
  },

  setFontFamily: (v) => {
    writePref("novel-reader-font-family", v);
    set({ fontFamily: v });
  },

  setOfflineMode: (v) => {
    safeSet("novel-reader-offline-mode", String(v));
    set({ offlineMode: v });
  },

  setGraphCharacterLimit: (v) => {
    const clamped = Math.max(10, Math.min(150, Math.round(v)));
    writePref("novel-reader-graph-char-limit", String(clamped));
    set({ graphCharacterLimit: clamped });
  },

  setReadingMode: (mode) => {
    writePref("novel-reader-reading-mode", mode);
    set({ readingMode: mode });
  },

  setAutoSwitchPageMode: (auto) => {
    writePref("novel-reader-auto-switch-page", String(auto));
    set({ autoSwitchPageMode: auto });
  },

  setAutoReadEnabled: (v) => set({ autoReadEnabled: v }),

  setAutoReadInterval: (v) => {
    const clamped = Math.max(3, Math.min(60, Math.round(v)));
    writePref("novel-reader-auto-read-interval", String(clamped));
    set({ autoReadInterval: clamped });
  },

  setAutoReadSpeed: (v) => {
    const clamped = Math.max(0.5, Math.min(5, Math.round(v * 10) / 10));
    writePref("novel-reader-auto-read-speed", String(clamped));
    set({ autoReadSpeed: clamped });
  },
}));

/**
 * 从云上／按「换回那一份」整份落进本机之后，把活着的这一份重新读出来。
 * 只搬**白名单那十二格**：`debugMode`／`offlineMode`（设备级）与 `autoReadEnabled`（本趟阅读）一个字不动。
 */
export function rehydrateUIPrefs(): void {
  useUIStore.setState({
    theme: getInitialTheme(),
    fontSize: getInitialFontSize(),
    fontWeight: getInitialFontWeight(),
    lineHeight: getInitialLineHeight(),
    paragraphSpacing: getInitialParagraphSpacing(),
    fontFamily: getInitialFontFamily(),
    graphCharacterLimit: getInitialGraphCharacterLimit(),
    readingMode: getInitialReadingMode(),
    autoSwitchPageMode: getInitialAutoSwitchPageMode(),
    autoReadInterval: getInitialAutoReadInterval(),
    autoReadSpeed: getInitialAutoReadSpeed(),
  });
}

onPrefsApplied(() => rehydrateUIPrefs());
