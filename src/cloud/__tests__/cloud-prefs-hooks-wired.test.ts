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
/**
 * 切出**一整只函数**的源码（从 `export function 名字` 到下一个 `export`）。
 * 不用"往后数 N 行"那种窗：窗的大小不是语义，函数长一行就整条判据安静地没跑（坑 176）。
 * 找不到那只函数就抛——"零命中的否定判据"长得跟绿一模一样（坑 115）。
 */
function bodyOf(rel: string, name: string): string {
  const text = textOf(rel);
  const start = text.indexOf(`export function ${name}`);
  if (start < 0) throw new Error(`${rel} 里没有 export function ${name}：那只手没挂上来，这条判据是空的`);
  const next = text.indexOf("\nexport ", start + 1);
  return text.slice(start, next < 0 ? text.length : next);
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

  /**
   * 并发那一格（制作人 2026-10-11 凌晨「并发那一格可以改」＝甲）：`kept` 那一支以前三样都没有——
   * 留手 absent、这一行话没有、回执那句也没有 ⇒ 两台永久分叉且**零出口**。这一档钉它这次真的上了界面，
   * 而且那只新手**不发公网**（云上那格装的本来就是它，多发一发＝把对面顶回去）。
   */
  it("云上那套不是这台放的 ⇒ 设置页有那一行话、那颗「换成云端的阅读口味」按得动", () => {
    expect(countIn(rel, /prefsForkText\(\)/)).toBeGreaterThan(0);
    expect(countIn(rel, /takeCloudPrefsFork\(\)/)).toBe(1);
    expect(countIn(rel, /data-testid="cloud-prefs-fork-notice"/)).toBe(1);
    expect(countIn(rel, /aria-label=\{`换成云端的\$\{CLOUD_PREFS_LABEL\}`\}/)).toBe(1);
  });

  it("那只新手压根不排队推（换上来的是云上那套：再推一发＝把对面刚挑的顶回去）", () => {
    const hand = bodyOf("cloud/prefs.ts", "takeCloudPrefsFork");
    for (const name of ["upsertCloudData", "schedulePrefsPush", "pushPrefs"]) {
      expect(hand.includes(name), `那一只手不许碰发射手（${name}）：云上那一格装的本来就是这一套`).toBe(false);
    }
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
