/**
 * 「口味不上云」这条口径的**静态尺**（2026-10-15 制作人拍「乙」）。
 *
 * 撤一层代码最容易的失败是**撤一半**：产品里不再推了，可建库脚本的 CHECK 还写着那一枚 kind、
 * 管理页那只下拉还在、或者哪天有人"顺手把它加回来"。那几格都没有交互判据抓得住（不推不报错、
 * 界面不显示、SQL 与代码各说各话），所以钉在源码与脚本上——与 `cloud-reset-schedules.test.ts`
 * 同一条思路（静态钉那类"沉默地漂"的格）。
 *
 * ⚠ 扫的是**标识符与脚本里的字面量**，不是"这几个字在注释里出现过"：撤的时候留了几处注释专门
 * 说明撤了什么（`CloudSettings.tsx`／`reset-schedules.ts`／`client.ts` 各有），那些是给人读的。
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { CLOUD_DATA_KINDS } from "@/cloud/client";
import { PREFS_SCOPED_KEYS } from "../prefs";
import { isSensitiveSettingKey } from "../user-utils";

const SRC = path.resolve(__dirname, "../..");          // src
const REPO = path.resolve(SRC, "..");

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js|html)$/.test(name)) out.push(p);
  }
  return out;
}

/** 产品代码那一侧：src ＋ 后端 ＋ 浏览器档 ＋ 脚本（docs 不在内：那边写的是沿革） */
const CODE = [...walk(SRC), ...walk(path.join(REPO, "server")), ...walk(path.join(REPO, "e2e")), ...walk(path.join(REPO, "scripts"))];
/**
 * 自己这只文件要跳过去：下面那几条判据的**正则源码本身就是那几个名字**，
 * 不排除它＝这条判据永远红在自己身上（还红 4 条，看不出真问题）。
 */
const SELF = path.resolve(__dirname, "prefs-no-cloud.test.ts");

describe("乙｜口味那一层撤干净了", () => {
  it("云端那两类 kind 只剩五枚，且不含 preferences（读真模块，不是读字符串）", () => {
    expect([...CLOUD_DATA_KINDS]).toEqual(["progress", "notes", "summaries", "maps", "graphs"]);
  });

  it("那两只文件不许再存在（`cloud/prefs.ts`／`useCloudPrefsSync.ts`）", () => {
    expect(existsSync(path.join(SRC, "cloud/prefs.ts")), "`src/cloud/prefs.ts` 又长回来了").toBe(false);
    expect(existsSync(path.join(SRC, "hooks/useCloudPrefsSync.ts")), "`useCloudPrefsSync.ts` 又长回来了").toBe(false);
  });

  it("全仓代码里不许再 import 那一层、不许再调那只挂点、不许再用那两枚常量", () => {
    const bad: string[] = [];
    for (const file of CODE) {
      if (file === SELF) continue;
      const text = readFileSync(file, "utf8");
      const rel = path.relative(REPO, file).replace(/\\/g, "/");
      if (/from\s+"@\/cloud\/prefs"/.test(text)) bad.push(`${rel}: import @/cloud/prefs`);
      if (/useCloudPrefsSync\s*\(/.test(text)) bad.push(`${rel}: 调 useCloudPrefsSync()`);
      if (/\bCLOUD_PREFERENCES_KIND\b/.test(text)) bad.push(`${rel}: CLOUD_PREFERENCES_KIND`);
      if (/\bCLOUD_PREFS_KEY\b/.test(text)) bad.push(`${rel}: CLOUD_PREFS_KEY`);
      if (/schedulePrefsPush\s*\(|pullCloudPrefs\s*\(/.test(text)) bad.push(`${rel}: 又出现口味那两只发射手`);
    }
    expect(bad).toEqual([]);
  });

  it("建库脚本的 CHECK 收成五类，而且给老库留了幂等的『先删再收紧』", () => {
    const sql = readFileSync(path.join(REPO, "server/cloud-schema.sql"), "utf8");
    const check = /check\s*\(\s*kind\s+in\s*\(([^)]*)\)/.exec(sql);
    expect(check, "CHECK 那一句没找到＝脚本被改过形状，这条判据自己先失效").toBeTruthy();
    expect(check![1].includes("preferences"), "CHECK 里又收着 preferences 了").toBe(false);
    expect(check![1], "正向对照臂：五类得在那句里（不然上面那一条恒真）").toContain("progress");
    // 老库里可能还存着 preferences 那一行：不先删掉，ALTER 会因为旧行违反新约束而失败
    expect(sql, "少了『先删那一类』那一句：老库上收紧 CHECK 会直接失败").toMatch(/delete\s+from\s+public\.cloud_data\s+where\s+kind\s*=\s*'preferences'/i);
  });

  it("管理页那份名单与下拉也跟着收了", () => {
    const html = readFileSync(path.join(REPO, "server/admin.html"), "utf8");
    expect(html.includes('"preferences"'), "管理页还留着那一枚 kind").toBe(false);
  });

  it("口味那几把键不许是凭证键、也不许撞上设备级那两枚", () => {
    expect(PREFS_SCOPED_KEYS.length, "名单空了＝下面那条是假的").toBeGreaterThan(0);
    for (const key of PREFS_SCOPED_KEYS) {
      expect(isSensitiveSettingKey(key), `${key} 属于凭证那一族，绝不该在口味里`).toBe(false);
      expect(key.startsWith("novel-reader-offline-mode") || key.startsWith("novel-reader-debug"), `${key} 是设备级判断`).toBe(false);
    }
  });
});
