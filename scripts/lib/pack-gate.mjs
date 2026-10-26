/**
 * 发版包完整性核对的纯逻辑（`scripts/check-server-pack.mjs` 的底层，抽出来是为了能单测）
 *
 * 为什么要有这一只文件：`pack-backend.ps1` 逐条枚举要复制的文件，新增一只
 * `server/**` 很容易被忘记——这在开发机上完全看不出来（源目录文件都在），只有用户
 * 解压后启动才炸，而 worker 线程的 ERR_MODULE_NOT_FOUND 会被 rag-builder 报成
 * 一句"Worker 异常退出"。
 *
 * 六格各自守一件事（判据在 `src/lib/__tests__/pack-gate.test.ts`，PG1..PG18＋刀账 PK1..PK19）：
 * ① 包内源文件引用的本地文件必须也在包内——**包括非 js 的资源**（`server/index.js:72`
 *    那句 `path.join(__dirname, "admin.html")` 以前正好落在扩展名过滤的盲区里）；
 * ② 源码树里该带进包的每一只都必须进包（不靠"有没有人 import 它"，所以新增一只
 *    没人 import 的文件、或 `routes/*.mjs` 这种通配接不住的扩展名，也会当场点名）；
 * ③ 包根那几个改名后的支撑文件必须齐；
 * ④ 包内 lock 必须存在且与包内依赖表对得上（过期就点名，用户 `npm ci` 才不会装到
 *    没人验过的版本）；
 * ⑤ 包内脚本的行尾由这一层定死（`.bat`/`.cmd`/`.ps1` 全 CRLF、`.sh` 全 LF）——`Copy-Item`
 *    拷的是工作区字节，工作区行尾随构建机的 git 配置漂移，产物就跟着漂移（R3-25）；
 * ⑥ 全包那份 `dist/` 不得比 build 的输入旧——`-IncludeDist` 原本只问 dist 在不在，
 *    于是"build 之后又改源码再打包"发出的是旧前端配新后端，全链路没红点（R3-26）。
 *
 * 这一层只认"包里的字节"：不跑 npm、不连网络、不碰 `server/data/`。
 */
import fs from "node:fs";
import path from "node:path";

/** 指向另一只必须自带的文件：`from "…"`／`require("…")`／`import("…")` */
const LOCAL_SPEC = /(?:^|\s)(?:from|require\(|import\()\s*["'](\.[^"']+)["']/g;
/** `path.join(__dirname, "a", "b")` 这种运行时拼出来的资源路径 */
const PATH_JOIN = /path\.(?:join|resolve)\(\s*__dirname\s*(?:,\s*["']([^"']+)["']\s*)+/g;
/** 字面量里直接写出的相对路径（`import "./x.js"` 的无括号形式也走这一条） */
const DOT_STRING = /["'](\.[^"']+\.[A-Za-z0-9]{1,6})["']/g;

/** 该进包的源码文件扩展名（`.log`、`.json`、模型缓存都不在这条路上） */
const SHIP_EXT = new Set([".js", ".mjs", ".cjs", ".py", ".html"]);
/** 只扫这些扩展名的源码去解析引用 */
const SCAN_EXT = new Set([".js", ".mjs", ".cjs"]);
/** 引用里算"包内文件"的后缀——与 SHIP_EXT 同一套，两边走神必然漏一边 */
const ASSET_EXT = /\.(?:mjs|js|cjs|py|html)$/i;
/** 运行时才创建、或由前端构建产出：报出来只会淹掉真正的缺文件 */
const RUNTIME_PATH = /(^|[\\/])(?:data|dist)([\\/]|$)/;
/** 摊源码树时整棵跳过的目录 */
const SKIP_DIRS = new Set(["data", "dist", "node_modules", "__tests__"]);

/** 包根必须存在的支撑文件（`pack-backend.ps1` 的改名与复制清单，写死在这里好过散在脚本里） */
export const REQUIRED_PACK_FILES = [
  "package.json",
  "package-lock.json",
  "README.txt",
  "start.bat",
  "start.sh",
  "stop.bat",
  "stop.sh",
  "admin.bat",
  "admin.sh",
  "scripts/cleanup-processes.ps1",
  "scripts/cleanup-processes.sh",
  // 云端书库那两样：建库脚本与从零建云的指南。使用者手上只有这只 zip，让他去仓库找
  // 等于这一步没人能做——脚本不含地址／钥匙，进包不外泄任何东西。
  "server/cloud-schema.sql",
  "CLOUD-SETUP.md",
];

/** 源码里"指向一个包内文件"的相对路径清单 */
export function localDepSpecs(source) {
  const specs = [];
  for (const m of source.matchAll(LOCAL_SPEC)) specs.push(m[1]);
  for (const m of source.matchAll(DOT_STRING)) specs.push(m[1]);
  for (const m of source.matchAll(PATH_JOIN)) {
    const parts = m.slice(1).filter(Boolean);
    if (parts.length) specs.push("./" + path.posix.join(...parts));
  }
  return specs;
}

/**
 * ① 包内每个源文件引用的本地文件是否都在包内。
 * @param files 已复制好的包内条目：`path` 为相对包根的路径（正斜杠）
 * @param exists 判断"这条相对路径在包内是否存在"
 */
export function missingLocalDeps(files, exists) {
  const missing = [];
  for (const file of files) {
    if (!SCAN_EXT.has(path.posix.extname(file.path))) continue;
    for (const spec of new Set(localDepSpecs(file.source))) {
      if (!ASSET_EXT.test(spec) || RUNTIME_PATH.test(spec)) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), spec));
      if (!exists(target)) missing.push(`${file.path} 需要 ${spec}`);
    }
  }
  return missing;
}

/** ② 源码树里应当进包的清单：跳过运行时目录与日志 */
export function listShippable(root) {
  const out = [];
  const rec = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) rec(path.join(dir, entry.name), r);
        continue;
      }
      if (entry.name.endsWith(".log")) continue;
      if (SHIP_EXT.has(path.extname(entry.name))) out.push(r);
    }
  };
  rec(root, "");
  return out.sort();
}

/** ② 源码里有、包里没有的（两头都是相对 `server/` 根的路径） */
export function missingSourceFiles(source, pack) {
  const have = new Set(pack);
  return source.filter((f) => !have.has(f));
}

/** ③ 包根白名单里缺的 */
export function missingRequiredFiles(required, pack) {
  const have = new Set(pack);
  return required.filter((f) => !have.has(f));
}

/**
 * 后端依赖表与包内 lock 是否对得上（不一致＝lock 过期，用户会装到没人验过的版本）。
 *
 * 一次只说一层：先说"哪一对声明不一致"，声明都对了才去查"有没有解析结果"。
 * 两层混在一起报会把真原因淹掉——`npm ci` 在两种情况下都是红，但修法完全不同。
 *
 * @param pkgDeps `package.json` 里的 dependencies（name → range）
 * @param lock 解析后的 lock 对象；`null` 代表包里根本没有 lock
 */
export function lockSyncProblems(pkgDeps, lock) {
  if (!lock) return ["包里没有 package-lock.json"];
  const declared = pkgDeps ?? {};
  const root = lock?.packages?.[""]?.dependencies ?? {};
  const declaration = [];
  for (const [name, range] of Object.entries(declared)) {
    if (!(name in root)) declaration.push(`package.json 里有 ${name}，lock 里没有`);
    else if (root[name] !== range) declaration.push(`package.json 里 ${name} 是 ${range}，lock 里是 ${root[name]}`);
  }
  for (const name of Object.keys(root)) {
    if (!(name in declared)) declaration.push(`lock 里有 ${name}，package.json 里没有`);
  }
  if (declaration.length) return declaration;
  const unresolved = [];
  for (const name of Object.keys(declared)) {
    if (!lock?.packages?.[`node_modules/${name}`]?.version) unresolved.push(`lock 里没有 ${name} 的解析结果`);
  }
  return unresolved;
}

/**
 * ⑤ 包内脚本的行尾（R3-25）。
 *
 * `.gitattributes` 规定 `*.bat`/`*.ps1` 是 CRLF、`*.sh` 是 LF，可 `pack-backend.ps1` 里的
 * `Copy-Item` 拷的是**工作区当前的字节**——工作区是不是刚 checkout 过没人管。实测本机
 * `admin.bat`／`admin-backend.bat`／`start-full-backend.bat` 是 `i/lf w/lf`（违反自己的 attr），
 * 另外三只 `.bat` 是 `w/crlf` ⇒ 同一提交在本机与 CI 打出发行包的字节不一样。
 *
 * 先把代价说成实测的形状：LF-only 的 `.bat` 在 cmd.exe 里**不炸**（这台 10.0.26300 上拿
 * `if ( … ) else ( … )` + `call :LABEL` + `goto` + `for %%C` 各跑一遍，LF 与 CRLF 两份输出的
 * 行与 rc 完全相同）。所以这一条管的是**产物可复现**（用户手上那份与 CI 那份必须能逐字节比对），
 * 不是"跑不跑得起来"；`.sh` 那一支反过来才真的要命——bash 会把 `\r` 当命令的一部分。
 */
const EOL_BY_EXT = new Map([[".bat", "crlf"], [".cmd", "crlf"], [".ps1", "crlf"], [".sh", "lf"]]);

const eolRuleFor = (p) => EOL_BY_EXT.get(path.extname(p).toLowerCase()) ?? null;

/**
 * @param files `[{ path, content }]`，content 是按 latin1 读出的原文（每个字节一个字符，
 *              这样 `\r\n` 的计数不受编码影响）
 * @returns 人话的问题列表；空数组＝这一格干净
 */
export function eolProblems(files) {
  const out = [];
  for (const f of files) {
    const rule = eolRuleFor(f.path);
    if (!rule) continue;
    const lf = (f.content.match(/\n/g) ?? []).length;
    const crlf = (f.content.match(/\r\n/g) ?? []).length;
    if (rule === "crlf" && crlf !== lf) {
      out.push(`${f.path} 的行尾不是全 CRLF（${crlf}/${lf} 个换行是）——产物字节会随构建机漂移`);
    } else if (rule === "lf" && crlf !== 0) {
      out.push(`${f.path} 的行尾混进 ${crlf} 处 CRLF——bash 会把那个 \\r 当命令的一部分`);
    }
  }
  return out;
}

/** 该按哪条规则改写：返回值就是"改完之后长这样"的那一种 */
export function eolRuleForPath(p) {
  return eolRuleFor(p);
}

/**
 * 把内容归一到该扩展名要求的行尾（先全折成 LF 再按规则展开，混着放的那一形才不会被"保一半"）。
 * 只给 `eolRuleForPath` 认得的扩展名动手，别的一律返回原文，让调用方跳过写盘。
 */
export function normalizeEol(p, content) {
  const rule = eolRuleFor(p);
  if (!rule) return content;
  const lfText = content.replace(/\r\n/g, "\n");
  return rule === "crlf" ? lfText.replace(/\n/g, "\r\n") : lfText;
}

/**
 * ⑥ 全包那份 `dist/` 的新鲜度（R3-26）。
 *
 * `pack-backend.ps1` 的 `-IncludeDist` 只问 `Test-Path dist/index.html`——dist **在不在**，
 * 不在就问；而闸门按设计不看 dist（`RUNTIME_PATH` 跳它）。于是「`npm run build` 之后又改了
 * `src/**`，然后直接出全包」这条路上一个红点都没有：发出去的 zip 里前端是旧的、后端是新的，
 * 两边不是同一提交。CI 躲得过这一格纯粹靠顺序（build 完立刻出包），漏的是本地手工那一档。
 *
 * 比的是修改时间：包内 `dist/**` 里**最新**那一只，对整棵 build 输入树里最新那一只。
 * 拿最旧的 dist 当锚会把每次增量产物都判成陈旧（假红会把这一格变成噪音，然后没人看）。
 */
const BUILD_DIRS = ["src", "public"];
/** 根上这几只改了不重 build，产物就不是当前源码 */
const BUILD_ROOT_FILES = [
  "index.html",
  "vite.config.ts",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.node.json",
  "tsconfig.e2e.json",
  // R6H-3：样式管道两只配置直接决定产物 CSS——漏在这里＝改了主题不重 build 也判 fresh
  "tailwind.config.js",
  "postcss.config.js",
  // 第七轮 P2：build 链是 vite build && node scripts/inject-coi.cjs，产物 sw.js 的 COI 段
  // 来自这两只——漏掉＝改 COI 不重 build 判 fresh，发出去的包带旧注入（serve-dist 同款已在）
  "scripts/coi-sw.js",
  "scripts/inject-coi.cjs",
];
/** 摊输入树时跳过的目录：不进 bundle、或根本不是本仓库的产物 */
const BUILD_SKIP_DIRS = new Set([".git", "dist", "node_modules", "release", "__tests__"]);
/** vitest 的文件：在 `src/` 底下但不进 bundle，留在这条清单里每次出包都假红 */
const TEST_FILE_NAME = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * 摊出「会灌进 bundle 的那些只文件」及其修改时间（相对仓库根、正斜杠）。
 * @returns `[{ path, mtimeMs }]`
 */
export function listBuildInputs(repoRoot) {
  const out = [];
  const pushFile = (rel) => {
    try {
      const st = fs.statSync(path.join(repoRoot, rel));
      if (st.isFile()) out.push({ path: rel, mtimeMs: st.mtimeMs });
    } catch {
      // 这一只不存在（例如某个 tsconfig 还没建）——不算问题，也不凭空当锚
    }
  };
  const rec = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && BUILD_SKIP_DIRS.has(entry.name)) continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { rec(full, r); continue; }
      if (TEST_FILE_NAME.test(entry.name)) continue;
      pushFile(r);
    }
  };
  for (const f of BUILD_ROOT_FILES) pushFile(f);
  for (const d of BUILD_DIRS) {
    const full = path.join(repoRoot, d);
    if (fs.existsSync(full)) rec(full, d);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * @param pack  包内条目 `[{ path, mtimeMs }]`（含 `dist/` 前缀的那些才参与）
 * @param inputs `listBuildInputs` 摊出来的 build 输入
 * @returns 人话的问题列表；空数组＝包内那份 dist 不比源码旧（轻包也返回空——它没有 dist）
 */
export function staleDistProblems(pack, inputs) {
  const dists = pack.filter((f) => f.path.startsWith("dist/"));
  if (dists.length === 0) return [];
  let distNewest = -Infinity;
  for (const f of dists) distNewest = Math.max(distNewest, f.mtimeMs);
  let newest = null;
  for (const f of inputs) if (newest === null || f.mtimeMs > newest.mtimeMs) newest = f;
  if (newest === null || newest.mtimeMs <= distNewest) return [];
  const secs = Math.max(1, Math.round((newest.mtimeMs - distNewest) / 1000));
  return [
    `包内 dist 比源码旧：${newest.path} 晚 ${secs} 秒被改过`
    + `——发出去的前端与源码不是同一份（先 npm run build 再出包）`,
  ];
}
