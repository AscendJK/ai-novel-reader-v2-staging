/**
 * 期末（偏好上云）的**挂点清单**（静态钉，同二期／三期那份的形状，文档 §58）。
 *
 * 为什么这一期格外需要它：口味那一类**没有按钮可接**——字号滑杆每动一下就是一次写，
 * 而改口味的面有三处（阅读器、设置页、全局快捷键 `t`）。`cloud-prefs.test.ts` 判的是那一只手本身，
 * 它压根不知道自己有没有被人调用。今天少挂一处的症状是"在某个面挑的口味永远上不了云"，
 * 界面上一个字都不报——所以按**文件点数**钉，并给每一处留一句"它管的是哪一形"。
 *
 * 清单：
 * - `hooks/useCloudPrefsSync.ts`＝第三只门轴（⑩／㉞ 那道闸在这扇门里）＋那份订阅；
 * - `components/layout/AppLayout.tsx`＝挂载点。**必须是这一面**：`SummaryPanel` 只在摘要那一面在场，
 *   挂在那只 hook 后面的症状就是"在设置页挑的口味不上云"；
 * - `components/layout/BookSelect.tsx`＝书架那颗「读取云端书库」顺手取回那一格；
 * - `components/settings/CloudSettings.tsx`＝甲那一记的那一行话与「换回那一份」那颗按钮。
 *
 * 另两条防自己：文案只从 `CLOUD_PREFS_LABEL` 那一处来（组件里不许另抄一份）；
 * 命中 0 处的那条判据等于没有判据（坑账那条"0 命中的刀不算刀"）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "cloud") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}
const textOf = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");
/** 某一行里出现几次某个名字（按行算，注释里提一句不算挂点） */
function countIn(rel: string, re: RegExp): number {
  return textOf(rel).split(/\r?\n/).filter((line) => {
    const code = line.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");
    return re.test(code);
  }).length;
}

const DOOR = "hooks/useCloudPrefsSync.ts";

describe("期末那一只手只有一个入口，而且挂在全程在场的那一面", () => {
  it("门轴里那一处发射手＋那道闸都在（摘掉闸＝绕过 ⑩／㉞）", () => {
    expect(countIn(DOOR, /schedulePrefsPush\(\);/)).toBe(1);
    expect(countIn(DOOR, /if \(cfg\.enabled !== true\) return;/)).toBe(1);
    expect(countIn(DOOR, /onPrefsChanged\(\(\) => \{ void schedulePrefsPushGated\(\); \}\)/)).toBe(1);
    expect(countIn(DOOR, /flushPrefsPush\(\)/)).toBe(1);
  });

  it("挂载点在 AppLayout（不是摘要面板）：全程在场，三处改口味才都排得上队", () => {
    expect(countIn("components/layout/AppLayout.tsx", /useCloudPrefsSync\(\);/)).toBe(1);
    expect(countIn("components/summary/SummaryPanel.tsx", /useCloudPrefsSync/)).toBe(0);
  });

  it("别人不许自己拿到发射手（只有那一扇门能排队列）", () => {
    const offenders = walk(SRC)
      .map((f) => path.relative(SRC, f).replace(/\\/g, "/"))
      .filter((rel) => rel !== DOOR && countIn(rel, /[^dG]schedulePrefsPush\(/) > 0);
    expect(offenders).toEqual([]);
  });

  it("书架那颗按钮取回那一格，红了也只往回执里收（不许盖掉目录那一发）", () => {
    const rel = "components/layout/BookSelect.tsx";
    expect(countIn(rel, /await pullCloudPrefs\(\{\}, \{ cfg: cloudCfg, session: live\.session \}\)/)).toBe(1);
    expect(countIn(rel, /prefs\.applied \+ prefs\.unknownShape > 0/)).toBe(1);
  });
});

describe("甲那一记在界面上看得见：那一行话、那颗按钮、那句文案只有一份", () => {
  const rel = "components/settings/CloudSettings.tsx";

  it("留手读得到、能一键换回（少一处＝甲只剩库里那半）", () => {
    expect(countIn(rel, /prefsSupersededText\(\)/)).toBeGreaterThan(0);
    expect(countIn(rel, /await restoreSupersededPrefs\(\)/)).toBe(1);
    expect(countIn(rel, /prefsRestoreText\(out\)/)).toBe(1);
    expect(countIn(rel, /data-testid="cloud-prefs-notice"/)).toBe(1);
  });

  it("那颗按钮有可访问名，而且名字跟着 `CLOUD_PREFS_LABEL` 走（图标按钮不许只靠肉眼找）", () => {
    expect(countIn(rel, /aria-label=\{`换回之前的\$\{CLOUD_PREFS_LABEL\}`\}/)).toBe(1);
  });

  it("「阅读口味」那三个字只在 `cloud/prefs.ts` 里写一次（组件另抄一份就会漂）", () => {
    const hard = walk(SRC).filter((f) => {
      const text = readFileSync(f, "utf8").split(/\r?\n/)
        .map((l) => l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, ""))
        .join("\n");
      return text.includes("阅读口味");
    }).map((f) => path.relative(SRC, f).replace(/\\/g, "/"));
    expect(hard).toEqual([]);
    expect(textOf("cloud/prefs.ts").includes('CLOUD_PREFS_LABEL = "阅读口味"'), "唯一出处那一行要在").toBe(true);
  });
});
