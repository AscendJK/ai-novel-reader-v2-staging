/**
 * 第七轮 P2：settings-jobs 的 busy/owner 都是单值——两趟导入重叠时甲的收尾会把乙的
 * 「导入中」掐断、把甲的回执挂到乙脸上。修法：busy 期间 beginImport 拒开第二趟
 * （读侧的 owner 过滤只管显示，写侧必须拒绝重叠）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { useSettingsJobs, __resetSettingsJobs } from "../settings-jobs-store";

beforeEach(() => {
  localStorage.clear();
  __resetSettingsJobs();
});

describe("settings-jobs 的单飞闸（P2）", () => {
  it("busy 期间第二趟 beginImport 必须被拒；结束后恢复", () => {
    expect(useSettingsJobs.getState().beginImport()).toBe(true);
    expect(useSettingsJobs.getState().beginImport(), "在飞不许开第二趟").toBe(false);
    useSettingsJobs.getState().endImport();
    expect(useSettingsJobs.getState().beginImport()).toBe(true);
  });

  it("对照臂：beginImport 清掉上一趟的回执（旧规则保留）", () => {
    useSettingsJobs.getState().beginImport();
    useSettingsJobs.getState().setImportResult("旧回执");
    useSettingsJobs.getState().endImport();
    useSettingsJobs.getState().beginImport();
    expect(useSettingsJobs.getState().importResult).toBeNull();
  });
});
