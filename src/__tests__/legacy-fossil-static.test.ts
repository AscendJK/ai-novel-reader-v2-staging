/**
 * 旧版那一扇门的静态判据。
 *
 * 「化石件」＝ v2.6.1 的前端按 `/legacy/` 前缀重打的一份产物，放在 `public/legacy/`，
 * 从此冻结不再维护（制作人 2026-10-11：「旧版就截止到目前 GitHub 上的那个版本」）。
 * 它不进 `src/` 的编译链，所以 tsc／eslint 都管不着它——这一档就是它的闸门。
 *
 * 为什么每一条都要钉死在字节上：这几格里有一条坏了，症状都是"旧版那扇门打不开或者
 * 打开是白屏"，而白屏在 GitHub Pages 上不会留下任何报错。
 *
 * ⚠ 本文件里的"云端出口标记"是**拆开来拼**的：`public/legacy/` 将来若被并进 `src/`
 *   那一条扫描（`cloud-no-hardcoded-address.test.ts`），自家人不能先把判据污染了。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const LEGACY_DIR = path.join(ROOT, "public", "legacy");
const viteConfig = fs.readFileSync(path.join(ROOT, "vite.config.ts"), "utf8");
const eslintConfig = fs.readFileSync(path.join(ROOT, "eslint.config.js"), "utf8");

/** 站点前缀跟着 vite 的 BASE_PATH 走，测试这边不另抄一份 */
const BASE = viteConfig.match(/const BASE_PATH = "([^"]+)"/)?.[1];
if (!BASE) throw new Error("vite.config.ts 里读不到 BASE_PATH——这条判据的锚没了");
const SITE = BASE.replace(/\/$/, "");
const PREFIX = `${BASE}legacy/`;

const indexHtmlPath = path.join(LEGACY_DIR, "index.html");
const hasFossil = fs.existsSync(indexHtmlPath);
const indexHtml = hasFossil ? fs.readFileSync(indexHtmlPath, "utf8") : "";

/** 化石件里所有以 `/` 开头的资源引用（src= 与 href=） */
function siteRefs(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
}

function fossilFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...fossilFiles(abs));
    else out.push(abs);
  }
  return out;
}

describe("旧版化石件（public/legacy）", () => {
  it("那 28 只文件真在仓库里，不是只在我本机临时目录", () => {
    expect(hasFossil, "public/legacy/index.html 不在——Pages 上那扇门后面是空的").toBe(true);
    const files = fossilFiles(LEGACY_DIR);
    expect(files.length).toBeGreaterThanOrEqual(20);
    expect(files.some((f) => f.endsWith(`${path.sep}sw.js`)), "旧版没有自己的 sw.js：它就不是一扇能独立打开的门").toBe(true);
  });

  it("首页每一处站内引用都落在 legacy 前缀下，而且那只文件真在磁盘上", () => {
    const refs = siteRefs(indexHtml);
    expect(refs.length, "首页一个引用都读不到＝我的正则没命中，不是这页干净（坑 164）").toBeGreaterThan(5);
    // 旧版必须自包含：唯一允许伸出 legacy 目录的那一处，是"回新版"那枚链接本身。
    // 伸出去的别的引用（原来那枚 apple-touch-icon 就是）都跟着新版走——新版哪天换了那份字节，
    // 冻结的旧版就跟着坏，而旧版没人再改，坏在 Pages 上只是一张缺图。
    const allowedOutside = [BASE, `${SITE}/`];
    const bad: string[] = [];
    for (const r of refs) {
      if (allowedOutside.includes(r)) continue;
      if (!r.startsWith(PREFIX)) {
        bad.push(`落在门外：${r}`);
        continue;
      }
      const onDisk = path.join(LEGACY_DIR, r.slice(PREFIX.length));
      if (!fs.existsSync(onDisk)) bad.push(`引用了却没这份字节：${r}`);
    }
    expect(bad).toEqual([]);
  });

  it("旧版那份 manifest 的 start_url／scope 都关在 legacy 里", () => {
    // scope 要是漏到站点根，旧版那只 SW 就会接管新版那一半的请求：两扇门互相抢，
    // 症状是"打开新版结果进的是旧版的缓存"。这一条是共存的地基，不是格式问题。
    const manifest = JSON.parse(fs.readFileSync(path.join(LEGACY_DIR, "manifest.webmanifest"), "utf8"));
    expect(manifest.start_url).toBe(PREFIX);
    expect(manifest.scope).toBe(PREFIX);
  });

  it("登录页那枚入口的落点从 BASE_URL 拼，组件里不许出现站点路径字面量", () => {
    // 这条钉的是"必须走 BASE_URL"这件事本身。jsdom 那一档也能抓到抄死（刀 LG3 实测：两红——
    // 静态这条 ＋ jsdom 那条落点），因为 vitest 里的 BASE_URL 是 `/` 而不是线上那个前缀；
    // 但 jsdom 的读数取决于跑测试时那套 base，字节上这一条不随它漂（坑 180）。
    const src = fs.readFileSync(path.join(ROOT, "src", "components", "login", "UsernameLogin.tsx"), "utf8");
    // 落点指到**那一个文件**（`legacy/index.html`）：目录式的 `legacy/` 会被 vite dev 的
    // SPA 兜底抢走、回新版（10-13 实测，判据 `e2e/specs/a4-legacy-entry.spec.ts`）。
    expect(src).toMatch(/href=\{`\$\{import\.meta\.env\.BASE_URL\}legacy\/index\.html`\}/);
    expect(src.includes(`"${SITE}/`), `组件里出现了抄死的站点路径 "${SITE}/"`).toBe(false);
  });

  it("旧版首页上要看得见「这是旧版」，并且有一枚回新版的链接", () => {
    // 不许静默：用户从旧版里找不到回新版的路，就等于被关在一扇不再更新的门后面。
    const backRefs = siteRefs(indexHtml).filter((r) => r === BASE || r === `${SITE}/`);
    expect(backRefs.length, "没有一枚指向站点前缀的链接：回不了新版").toBeGreaterThan(0);
    expect(indexHtml).toContain("已停止更新");
  });

  it("旧版首页里不许有内联 script（CSP 会拦，那一行会安静地什么都不做）", () => {
    const inline = [...indexHtml.matchAll(/<script\b([^>]*)>/g)].filter((m) => !/\bsrc=/.test(m[1]));
    expect(inline.map((m) => m[0])).toEqual([]);
  });

  it("化石件里零命中云端出口标记——旧版就是 v2.6.1 原样，不带云", () => {
    const marks = ["cloud" + "-config", "cloud" + "-pending", "content" + "Hash"];
    const hits: string[] = [];
    for (const abs of fossilFiles(LEGACY_DIR)) {
      if (!/\.(js|css|html|webmanifest)$/.test(abs)) continue;
      const text = fs.readFileSync(abs, "utf8");
      for (const m of marks) if (text.includes(m)) hits.push(`${path.relative(ROOT, abs)}: 含 "${m}"`);
    }
    expect(hits).toEqual([]);
  });

  it("新版 SW 不许把化石件吞进 precache（globIgnores 里有 legacy 那一条）", () => {
    // 少了这一条：新版 workbox 会把旧版 28 只文件全 precache 进新版的 cache，
    // 两版资源挤在同一只 cache 里，旧版更新与新版的 cleanupOutdatedCaches 互相踩。
    const gi = viteConfig.match(/globIgnores\s*:\s*\[([^\]]*)\]/s)?.[1];
    expect(gi, "vite.config.ts 里读不到 globIgnores").toBeTruthy();
    expect(gi).toContain('"**/legacy/**"');
  });

  it("eslint 闸门不许去扫化石件（压缩 JS 会被当成源码砸掉 verify）", () => {
    const ign = eslintConfig.match(/globalIgnores\(\[([^\]]*)\]/s)?.[1];
    expect(ign, "eslint.config.js 里读不到 globalIgnores").toBeTruthy();
    expect(ign).toContain("'public/legacy'");
  });
});
