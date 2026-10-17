/**
 * 抬版本号：`npm run bump -- 2.9.0`
 *
 * package.json 是唯一真源——打包（vite 注入 APP_VERSION）、后端包校验（CI 比对 tag
 * 与 zip 内 package.json）、前端界面显示，全部只读它。本脚本把 package.json 改掉，
 * 并顺手带上两只 lock 的版本字段（`npm version` 的原生行为——不改正，下次
 * `npm install` 也会被回写，先改掉免得留一条莫名的 diff）。README 里的 tag
 * 示例已改成 vX.Y.Z，不再需要跟随。
 *
 * 判据：`src/lib/__tests__/version-source.test.ts` 钉"打包链只认 package.json"
 * （构建注入读 pkg.version、CI 校验读 zip 内 package.json）——四处 helper 都
 * 不是消费者，谁把它们当真源用才会红。
 */
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const next = process.argv[2];
if (!next || !/^\d+\.\d+\.\d+$/.test(next)) {
  console.error("用法：npm run bump -- X.Y.Z（例如 2.9.0）");
  process.exit(1);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const prev = pkg.version;
if (prev === next) {
  console.error(`package.json 已经是 ${next}，无事可做`);
  process.exit(1);
}

// npm version 的原生行为：package.json ＋ 两只 lock 的顶层与 packages[""] 一次带掉
execSync(`npm version ${next} --no-git-tag-version`, { stdio: "inherit" });

// 后端锁由生成脚本重出（它的 version 字段与依赖表一起刷新）
execSync("npm run pack:lock", { stdio: "inherit" });

// 当场核验：全部重新从盘上读（npm version 改的就是 package.json——开头那个
// JSON.parse 的对象还是旧号，拿它核验就是 264 行抓到的形状：四处 OK、真源自己 MISMATCH）
const pkgAfter = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const serverLock = JSON.parse(readFileSync("package-server-lock.json", "utf8"));
const sites = [
  ["package.json", pkgAfter.version, next],
  ["package-lock.json(顶层)", lock.version, next],
  ["package-lock.json(packages\"\")", lock.packages[""].version, next],
  ["package-server-lock.json(顶层)", serverLock.version, next],
  ["package-server-lock.json(packages\"\")", serverLock.packages[""].version, next],
];
const bad = sites.filter(([, v]) => v !== next);
for (const [name, v] of sites) console.log(`  ${v === next ? "OK " : "MISMATCH"}  ${name} = ${v}`);
if (bad.length) {
  console.error(`\n抬号失败：${bad.length} 处没跟上 ${next}`);
  process.exit(1);
}
console.log(`\n版本号已抬：${prev} → ${next}（tag 记得自己打：git tag v${next} && git push origin v${next}）`);
