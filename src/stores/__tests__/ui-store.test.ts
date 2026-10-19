/**
 * ui-store 口味那一簇补测（62.3% → 补）：每只 setter 的夹取边界＋持久化键落没落、
 * toggleTheme、rehydrateUIPrefs 只搬口味不动设备级三格。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { useUIStore, rehydrateUIPrefs } from "../ui-store";

beforeEach(() => {
  localStorage.clear();
});

describe("setter 夹取与持久化", () => {
  it("setFontSize：8–48 夹取并落键", () => {
    useUIStore.getState().setFontSize(200);
    expect(useUIStore.getState().fontSize).toBe(48);
    expect(localStorage.getItem("novel-reader-font-size")).toBe("48");
    useUIStore.getState().setFontSize(1);
    expect(useUIStore.getState().fontSize).toBe(8);
  });

  it("setFontWeight：100–900 夹取", () => {
    useUIStore.getState().setFontWeight(2000);
    expect(useUIStore.getState().fontWeight).toBe(900);
    useUIStore.getState().setFontWeight(10);
    expect(useUIStore.getState().fontWeight).toBe(100);
  });

  it("setLineHeight：浮点取整 1 位小数再夹 1.2–2.4", () => {
    useUIStore.getState().setLineHeight(1.777);
    expect(useUIStore.getState().lineHeight).toBe(1.8);
    useUIStore.getState().setLineHeight(9);
    expect(useUIStore.getState().lineHeight).toBe(2.4);
    useUIStore.getState().setLineHeight(0.1);
    expect(useUIStore.getState().lineHeight).toBe(1.2);
  });

  it("setParagraphSpacing：0–20 夹取", () => {
    useUIStore.getState().setParagraphSpacing(99);
    expect(useUIStore.getState().paragraphSpacing).toBe(20);
    useUIStore.getState().setParagraphSpacing(-5);
    expect(useUIStore.getState().paragraphSpacing).toBe(0);
  });

  it("setGraphCharacterLimit：10–150 取整夹取", () => {
    useUIStore.getState().setGraphCharacterLimit(7.6);
    expect(useUIStore.getState().graphCharacterLimit).toBe(10);
    useUIStore.getState().setGraphCharacterLimit(500);
    expect(useUIStore.getState().graphCharacterLimit).toBe(150);
  });

  it("setAutoReadInterval：3–60 取整夹取；setAutoReadSpeed：0.5–5 一位小数夹取", () => {
    useUIStore.getState().setAutoReadInterval(1);
    expect(useUIStore.getState().autoReadInterval).toBe(3);
    useUIStore.getState().setAutoReadInterval(120);
    expect(useUIStore.getState().autoReadInterval).toBe(60);
    useUIStore.getState().setAutoReadSpeed(9);
    expect(useUIStore.getState().autoReadSpeed).toBe(5);
    useUIStore.getState().setAutoReadSpeed(0.1);
    expect(useUIStore.getState().autoReadSpeed).toBe(0.5);
    useUIStore.getState().setAutoReadSpeed(1.234);
    expect(useUIStore.getState().autoReadSpeed).toBe(1.2);
  });

  it("setTheme/toggleTheme：来回切且都落键", () => {
    useUIStore.getState().setTheme("dark");
    expect(useUIStore.getState().theme).toBe("dark");
    expect(localStorage.getItem("novel-reader-theme")).toBe("dark");
    useUIStore.getState().toggleTheme();
    expect(useUIStore.getState().theme).toBe("light");
    useUIStore.getState().toggleTheme();
    expect(useUIStore.getState().theme).toBe("dark");
  });

  it("setReadingMode/setAutoSwitchPageMode/setOfflineMode/setFontFamily 各落各的键", () => {
    useUIStore.getState().setReadingMode("single");
    useUIStore.getState().setAutoSwitchPageMode(true);
    useUIStore.getState().setOfflineMode(true);
    useUIStore.getState().setFontFamily("serif");
    expect(useUIStore.getState().readingMode).toBe("single");
    expect(useUIStore.getState().autoSwitchPageMode).toBe(true);
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(useUIStore.getState().fontFamily).toBe("serif");
    expect(localStorage.getItem("novel-reader-reading-mode")).toBe("single");
    expect(localStorage.getItem("novel-reader-offline-mode")).toBe("true");
  });

  it("setDebugMode 落设备级键", () => {
    useUIStore.getState().setDebugMode(true);
    expect(useUIStore.getState().debugMode).toBe(true);
    expect(localStorage.getItem("novel-reader-debug")).toBe("true");
  });
});

describe("rehydrateUIPrefs（换身份重读）", () => {
  it("口味按 localStorage 重读；debugMode/offlineMode/autoReadEnabled 不动", () => {
    useUIStore.getState().setTheme("light");
    useUIStore.getState().setFontSize(20);
    useUIStore.getState().setDebugMode(true);
    useUIStore.getState().setOfflineMode(true);
    useUIStore.getState().setAutoReadEnabled(true);
    // 模拟"另一名用户的口味"已在盘上
    localStorage.setItem("novel-reader-theme", "dark");
    localStorage.setItem("novel-reader-font-size", "30");
    rehydrateUIPrefs();
    const s = useUIStore.getState();
    expect(s.theme).toBe("dark");
    expect(s.fontSize).toBe(30);
    expect(s.debugMode).toBe(true);   // 设备级不动
    expect(s.offlineMode).toBe(true); // 设备级不动
    expect(s.autoReadEnabled).toBe(true); // 本趟阅读不动
  });
});
