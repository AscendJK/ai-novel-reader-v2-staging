/**
 * 口径 ㉓ 的静态判据：**云地址与钥匙一律由用户在界面上自己填，代码里不许出现。**
 *
 * 这一条不靠"大家记得"。它扫的是仓库里真正会进包的那些文件（`src/`＋`server/`），
 * 命中任何一种"厂商名 / 项目 ref / 令牌形状"就红。第二档扫 `dist/`（真发出去的那只包），
 * `dist/` 不在磁盘上就明说没判——不许让一条"跳过"伪装成"通过"。
 *
 * ⚠ 本文件自己也在扫描范围内，所以下面这些禁串是**拆开来拼**的：
 *   直接把禁串写在测试里，这个文件自己就得先红一次（坑账里"探针自己污染判据"同一族）。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../../..");

const VENDOR_WORDS = ["supa" + "base", "cloud" + "base"];
const KEY_SHAPES = ["sb_" + "publishable", "sb_" + "secret"];
/** JWT／令牌的形状：`eyJ` 开头再跟 20 个以上 base64url 字符（真令牌都长这样） */
const TOKEN_SHAPE = /eyJ[A-Za-z0-9_-]{20,}/;

function collect(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(abs, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(abs);
  }
  return out;
}

function findings(files: string[]): string[] {
  const bad: string[] = [];
  for (const abs of files) {
    const text = fs.readFileSync(abs, "utf8");
    const lower = text.toLowerCase();
    const words = [...VENDOR_WORDS, ...KEY_SHAPES];
    for (const w of words) {
      const at = lower.indexOf(w.toLowerCase());
      if (at >= 0) bad.push(`${path.relative(ROOT, abs)}: 含 "${w}"（…${text.slice(Math.max(0, at - 20), at + 30).replace(/\s+/g, " ")}…）`);
    }
    const token = text.match(TOKEN_SHAPE);
    if (token) bad.push(`${path.relative(ROOT, abs)}: 含令牌形状 "${token[0].slice(0, 12)}…"`);
  }
  return bad;
}

describe("㉓ 代码里不许出现云地址、项目 ref、钥匙或令牌", () => {
  it("src/ 与 server/ 全部源文件扫一遍：零命中", () => {
    // `.html` 必须在列：`server/admin.html` 由后端直接发（`server/index.js:72`）且随发布包走
    // （`scripts/lib/pack-gate.mjs:11` 那句注释就是为它加的），而它从今天起要收云地址与钥匙——
    // 不扫它，这条判据就正好在唯一会存凭证的那个文件上失效。
    const files = [...collect(path.join(ROOT, "src"), [".ts", ".tsx", ".js"]), ...collect(path.join(ROOT, "server"), [".js", ".mjs", ".html"])];
    // 扫不到文件本身就是问题（路径写错会给出"全绿"的假象）
    expect(files.length).toBeGreaterThan(100);
    expect(findings(files)).toEqual([]);
  });

  const distAssets = path.join(ROOT, "dist", "assets");
  const hasDist = fs.existsSync(distAssets);
  const distTitle = hasDist
    ? "构建产物（dist/）里同样零命中"
    : "构建产物这一档：本机没有 dist/，跑过 npm run build 之后再判（现在记为跳过，不许算通过）";
  it.skipIf(!hasDist)(distTitle, () => {
    const bundleFiles = collect(distAssets, [".js", ".css"]).concat(
      fs.existsSync(path.join(ROOT, "dist", "index.html")) ? [path.join(ROOT, "dist", "index.html")] : [],
    );
    expect(bundleFiles.length).toBeGreaterThan(0);
    expect(findings(bundleFiles)).toEqual([]);
  });
});
