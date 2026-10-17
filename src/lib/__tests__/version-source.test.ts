/**
 * 版本号单一真源（2026-10-17，制作人拍「只改 package.json 一处」）。
 *
 * 打包与部署链的全部消费者：
 *  - 前端 APP_VERSION：vite.config.ts 构建时从 package.json 的 version 注入（`__APP_VERSION__`）
 *  - 后端包：CI 打完包比对 zip 内 package.json 的 version 与 tag（release-backend.yml:147），
 *    pack-backend.ps1 复制的就是仓库根 package.json
 *  - GitHub Pages：不打版本号，前端显示的版本同样来自构建注入
 *
 * ⇒ 两只 lock 与 README 里出现的版本号**没有任何消费者**——它们是同步性痕迹
 * （lock 的 version 是 npm install 的副产品；README 是文档示例）。本文件钉两件事：
 *  1. 打包链的读取点真的只读 package.json（vite 注入表达式的形状、CI 校验的比对对象）
 *  2. tag 示例写成 vX.Y.Z 不写死号（写死号就会重新背上"跟随义务"）
 *
 * `npm run bump -- X.Y.Z` 负责把 package.json 与两只 lock 一次带齐（scripts/bump-version.mjs）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("版本号单一真源：package.json", () => {
  it("vite 构建注入的是 package.json 的 version（前端界面那个 v 号的唯一来源）", () => {
    const cfg = read("vite.config.ts");
    // 注入表达式必须是读 pkg 的字段，不许出现写死的号
    expect(cfg).toMatch(/__APP_VERSION__:\s*JSON\.stringify\(pkg\.version\)/);
    expect(cfg).not.toMatch(/__APP_VERSION__:\s*JSON\.stringify\("[\d.]+"\)/);
  });

  it("CI 发版校验比对的是 zip 内 package.json 与 tag（而不是仓库里任何其他版本字段）", () => {
    const yml = read(".github/workflows/release-backend.yml");
    expect(yml).toContain("$zipPkg.version -ne $ExpectedVersion");
    // 校验读的是 zip 内 package.json 那一条目
    expect(yml).toContain('-eq "package.json"');
  });

  it("README 的 tag 示例不写死版本号（写死就会重新背上跟随义务）", () => {
    for (const rel of ["README.md", "README_EN.md"]) {
      const text = read(rel);
      expect(text, `${rel} 的 git tag 示例`).toMatch(/git tag vX\.Y\.Z/);
      expect(text, `${rel} 不许出现写死号的 tag 示例`).not.toMatch(/git tag v\d+\.\d+\.\d+/);
    }
  });

  it("package.json 的 version 是合法 semver（真源本身要先站得住）", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
