#!/usr/bin/env node
/**
 * 后端包完整性检查（出包闸门）：把已复制好的目录（默认 `backend-pack-tmp`）核对六件事，
 * 任何一条不成立就中止打包。纯逻辑在 `scripts/lib/pack-gate.mjs`，判据在
 * `src/lib/__tests__/pack-gate.test.ts`（PG1..PG18＋刀账 PK1..PK19）。
 *
 * 为什么是出包前跑而不是打包后：漏复制的文件在开发机上看不见（源目录里都在），
 * 六只探针与 141 条浏览器也都跑源目录，只有用户解压启动后才炸——而且 worker 线程的
 * ERR_MODULE_NOT_FOUND 会被报成一句"Worker 异常退出"，谁都猜不到是少复制了一只文件。
 *
 * 用法：`node scripts/check-server-pack.mjs [包目录] [仓库根] [--fix-eol]`
 *   `--fix-eol`＝先把包内脚本的行尾按 `.gitattributes` 那套规则改写再核（`pack-backend.ps1`
 *   带这个旗号调用，这样"产物字节随构建机漂移"那一格在出包这一步就被定死，R3-25）。
 *   不带＝只核不改，别处（单测、手工排查）拿它当证人用。
 *   第⑥格（全包 dist 的新鲜度，R3-26）不用旗号：包里有没有 `dist/` 本身就说明是不是全包。
 */
import fs from "node:fs";
import path from "node:path";
import {
  REQUIRED_PACK_FILES,
  eolProblems,
  eolRuleForPath,
  listBuildInputs,
  listShippable,
  lockSyncProblems,
  missingLocalDeps,
  missingRequiredFiles,
  missingSourceFiles,
  normalizeEol,
  staleDistProblems,
} from "./lib/pack-gate.mjs";

const args = process.argv.slice(2);
const fixEol = args.includes("--fix-eol");
const positional = args.filter((a) => !a.startsWith("--"));
const packDir = path.resolve(positional[0] || "backend-pack-tmp");
const repoRoot = path.resolve(positional[1] || ".");

if (!fs.existsSync(packDir)) {
  console.error(`[pack-check] 目录不存在: ${packDir}（请先运行 pack-backend.ps1 的复制步骤）`);
  process.exit(2);
}

/** 包内摊平：相对包根的路径 + 源文件内容（只读文本类，其它扩展名不需要解析引用）+ 脚本的行尾原文 */
function readPack(dir, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...readPack(full, r)); continue; }
    out.push({
      path: r,
      source: /\.(?:js|mjs|cjs)$/.test(entry.name) ? fs.readFileSync(full, "utf-8") : "",
      // latin1：每个字节一个字符，`\r\n` 的计数不受文件编码影响
      script: eolRuleForPath(entry.name) ? fs.readFileSync(full, "latin1") : null,
    });
  }
  return out;
}

let pack = readPack(packDir);
let eolFixed = 0;
if (fixEol) {
  // 只改行尾，不碰别的字节（内容按 latin1 读、按 latin1 写回，round-trip 是无损的）
  for (const f of pack) {
    if (f.script === null) continue;
    const want = normalizeEol(f.path, f.script);
    if (want === f.script) continue;
    fs.writeFileSync(path.join(packDir, f.path), want, "latin1");
    eolFixed++;
  }
  if (eolFixed > 0) {
    console.log(`[pack-check] 行尾已归一 ${eolFixed} 只（.bat/.ps1 → CRLF，.sh → LF）`);
    pack = readPack(packDir);   // 改完重读一次：下面报的必须是盘上真躺着的那份
  }
}
const packPaths = pack.map((f) => f.path);
const packServer = packPaths.filter((p) => p.startsWith("server/")).map((p) => p.slice("server/".length));
const sourceServer = listShippable(path.join(repoRoot, "server"));

// 只核 `server/` 里的源文件：全包还带 dist/，那是压缩产物，里面的字符串不是复制清单，
// 拿正则去扫它只会长出一堆假"缺文件"
const deps = missingLocalDeps(pack.filter((f) => f.path.startsWith("server/")), (p) => packPaths.includes(p));
const absentSources = missingSourceFiles(sourceServer, packServer);
const absentRoot = missingRequiredFiles(REQUIRED_PACK_FILES, packPaths);
// ⑤ 行尾：`.bat`/`.ps1` 必须全 CRLF、`.sh` 必须全 LF（不带 --fix-eol 时这一条就是唯一的牙）
const eols = eolProblems(pack.filter((f) => f.script !== null).map((f) => ({ path: f.path, content: f.script })));
const scriptsChecked = pack.filter((f) => f.script !== null).length;

// ⑥ 全包新鲜度：拷进包的 dist/ 不得比 build 的输入旧（`-IncludeDist` 原本只问 dist 在不在）
const distMtimes = pack.filter((f) => f.path.startsWith("dist/")).map((f) => ({
  path: f.path,
  mtimeMs: fs.statSync(path.join(packDir, f.path)).mtimeMs,
}));
const buildInputs = listBuildInputs(repoRoot);
const distProblems = staleDistProblems(distMtimes, buildInputs);

// ④ 包内 lock 必须存在且与包内依赖表对得上——否则用户 `npm ci` 装到的是没人验过的版本
let lockProblems = [];
if (packPaths.includes("package.json")) {
  const pkg = JSON.parse(fs.readFileSync(path.join(packDir, "package.json"), "utf8"));
  let lock = null;
  if (packPaths.includes("package-lock.json")) {
    lock = JSON.parse(fs.readFileSync(path.join(packDir, "package-lock.json"), "utf8"));
  }
  lockProblems = lockSyncProblems(pkg.dependencies ?? {}, lock);
}

const problems = [...deps, ...absentSources, ...absentRoot, ...lockProblems, ...eols, ...distProblems];

if (problems.length) {
  console.error(`[pack-check] 后端包有问题 ${problems.length} 条：`);
  for (const p of deps) console.error(`  - 引用缺文件：${p}`);
  for (const p of absentSources) console.error(`  - 源码树里的 ${p} 没进包（加进 pack-backend.ps1 的复制清单）`);
  for (const p of absentRoot) console.error(`  - 包根缺 ${p}`);
  for (const p of lockProblems) console.error(`  - 依赖锁：${p}（重跑 npm run pack:lock）`);
  for (const p of eols) console.error(`  - 行尾：${p}${fixEol ? "" : "（带 --fix-eol 调用会当场改写）"}`);
  for (const p of distProblems) console.error(`  - 产物新鲜度：${p}`);
  process.exit(1);
}

// 取证：数量本身要说话——"通过"但核对了 0 只是另一种瞎
console.log(
  `[pack-check] 通过：包内 ${packPaths.length} 条（server/ ${packServer.length} 只，源码树 ${sourceServer.length} 只逐只对得上）、`
  + `支撑文件 ${REQUIRED_PACK_FILES.length} 条齐、本地依赖引用 ${deps.length} 条缺、依赖锁已核对、`
  + `脚本行尾 ${scriptsChecked} 只已核${fixEol ? `（本轮归一 ${eolFixed} 只）` : ""}、`
  + (distMtimes.length
    ? `产物新鲜度 ${distMtimes.length} 只 dist 对 build 输入 ${buildInputs.length} 只已核`
    : `轻包无 dist（新鲜度这一格轮不到）`),
);
