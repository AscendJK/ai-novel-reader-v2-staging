/**
 * 发版包闸门（`scripts/lib/pack-gate.mjs`）的判据。
 *
 * 为什么放 `src/` 下面：vitest 的 include 只收 `src` 里的 `*.test.ts` 与 `*.spec.tsx`
 * （见 `vite.config.ts` 那段 test 配置），这是唯一能被 `npm test` 跑到的位置；
 * 被测代码本身在 `scripts/`，走 `node:fs` 读磁盘——jsdom 环境下这些 API 照样可用，
 * 所以不必标 node 环境（真标了会撞 `src/test/setup.ts` 里那句 `window`，整个文件收不起来）。
 *
 * 这一层为什么必须有判据：`pack-backend.ps1` 漏复制一只文件，在开发机上完全看不出来
 * （源目录里文件都在），六只探针与 141 条浏览器也全绿——只有用户解压后启动才炸。
 * 所以"包是不是完整的"这件事必须由出包前的一次静态核对着手，而核对着自己也得有牙。
 *
 * 刀账（每刀改 `scripts/lib/pack-gate.mjs`，改完立刻还原并核 sha256）：
 * - PK1 把 `.html` 从资产扩展名里摘掉（退回只认 js/mjs/py）→ PG1 红。
 * - PK2 把相对路径解析改成"永远算存在"→ PG2 红。
 * - PK3 删掉 `RUNTIME_PATH` 那一格豁免 → PG3 红。
 * - PK4 `missingLocalDeps` 的缺文件上报改成不报 → PG4 红。
 * - PK5 `missingSourceFiles` 直接返回空 → PG5 红。
 * - PK6 取消 `data/` 与 `*.log` 的排除 → PG6 红（同时 PG7 也红）。
 * - PK7 `REQUIRED_PACK_FILES` 缺一只却照样通过 → PG6 红。
 * - PK8 `SHIP_EXT` 退回只有 js/mjs（不收 py 与 html）→ PG7 红。
 * - PK9 把 `REQUIRED_PACK_FILES` 里云端那两条摘掉 → PG11 红（出包时闸门也不再查它们）。
 * - PK10 把 `pack-backend.ps1` 里那两行 `Copy-Item` 删掉 → PG11 红（这一刀动的是脚本，
 *   还原时要连着核 sha256；脚本是 CRLF，别用会改写行尾的工具动它）。
 * - PK11 `eolProblems` 直接返回空数组 → PG12＋PG13 红（.bat 与 .sh 两支各红各的，才算分开）。
 * - PK12 CRLF 那一支的判据从 `crlf !== lf` 摘成 `crlf > lf`（整只 LF 时 0>0 为假＝放行）
 *   → PG12 红、PG13 ✓：这一刀证明"整只 LF"那一形靠的是那一处比较，不是顺带被别条抓住。
 * - PK13 只把闸门里的 `eolProblems(` 调用摘掉（函数留着）→ PG14 红；只把 `pack-backend.ps1`
 *   那行的 `--fix-eol` 摘掉 → PG14 也红。两头各一刀，"写了函数没接线"与"接了但没人跑"分得开。
 * - PK14 把 `normalizeEol` 里 CRLF 那一支摘成"原样返回"（判据只查 eolProblems 的话这一刀
 *   是绿的：函数没错，错的是"归一化"写出去的还是 LF）→ PG15 红。
 * - PK15 把 `eolRuleFor` 的 `.toLowerCase()` 摘掉 → PG15 红（`START.BAT` 这种大写名从此没牙）。
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// @ts-expect-error - 出包脚本是纯 JS，没有类型声明（与 server/lib 那些同一待遇）
const gate = await import("../../../scripts/lib/pack-gate.mjs");
const {
  REQUIRED_PACK_FILES,
  eolProblems,
  eolRuleForPath,
  listShippable,
  lockSyncProblems,
  missingLocalDeps,
  missingRequiredFiles,
  missingSourceFiles,
  normalizeEol,
} = gate as {
  REQUIRED_PACK_FILES: string[];
  eolProblems: (files: Array<{ path: string; content: string }>) => string[];
  eolRuleForPath: (p: string) => string | null;
  listShippable: (root: string) => string[];
  lockSyncProblems: (pkgDeps: Record<string, string>, lock: unknown) => string[];
  missingLocalDeps: (files: Array<{ path: string; source: string }>, exists: (p: string) => boolean) => string[];
  missingRequiredFiles: (required: string[], pack: string[]) => string[];
  missingSourceFiles: (source: string[], pack: string[]) => string[];
  normalizeEol: (p: string, content: string) => string;
};

/** 假包：给一组包内路径，`exists` 就只认这些 */
const packOf = (...paths: string[]) => {
  const set = new Set(paths);
  return { paths, exists: (p: string) => set.has(p) };
}

describe("PG 本地依赖：包内文件必须真的在包内", () => {
  it("PG1 引用了 `./admin.html` 而包里没这只 → 必须报（资源文件不是 js，以前正是这一格瞎）", () => {
    const files = [{
      path: "server/index.js",
      source: `const p = path.join(__dirname, "admin.html");\nres.sendFile(p);`,
    }];
    const pack = packOf("server/index.js");   // 没有 server/admin.html
    expect(missingLocalDeps(files, pack.exists)).toEqual(["server/index.js 需要 ./admin.html"]);
  });

  it("PG2 相对 import 的 `.mjs` 没复制 → 必须报（这是这只闸门最早的那一格，不许被后面的改动弄丢）", () => {
    const files = [{ path: "server/routes/rag.js", source: `import dp from "../lib/data-paths.mjs";` }];
    const pack = packOf("server/routes/rag.js");   // 没有 server/lib/data-paths.mjs
    expect(missingLocalDeps(files, pack.exists)).toEqual(["server/routes/rag.js 需要 ../lib/data-paths.mjs"]);
  });

  it("PG3 运行时才产生的 `data/` 与 `dist/` 路径不许报（否则真缺文件被假话淹掉）", () => {
    const files = [{
      path: "server/rag-worker.mjs",
      source: `const cfg = "./data/rag-config.json"; const shell = "./dist/index.html";`,
    }];
    const pack = packOf("server/rag-worker.mjs");
    expect(missingLocalDeps(files, pack.exists)).toEqual([]);
  });

  it("PG4 同一条源码里两处缺文件要各报一条，且指得出是谁需要谁", () => {
    const files = [{
      path: "server/index.js",
      source: `import cors from "./lib/cors-policy.mjs";\nimport "./admin.js";\nconst h = path.join(__dirname, "admin.html");`,
    }];
    const pack = packOf("server/index.js");
    const report = missingLocalDeps(files, pack.exists);
    expect(report).toHaveLength(3);
    expect(report.filter((r) => r.includes("./admin.html"))).toHaveLength(1);
    expect(report.filter((r) => r.includes("./lib/cors-policy.mjs"))).toHaveLength(1);
    expect(report.every((r) => r.startsWith("server/index.js 需要 "))).toBe(true);
  });
});

describe("PG 名字集合：仓库里的源码必须全进包", () => {
  it("PG5 源码树有、包里没有的 → 逐只点名（含 `routes/*.mjs` 这种通配接不住的扩展名）", () => {
    // 两头都给"相对 server/ 根"的路径：调用方负责把包内的 `server/…` 前缀摘掉
    const source = ["index.js", "lib/new-core.mjs", "routes/new-route.mjs", "admin.html"];
    const pack = ["index.js", "admin.html"];
    expect(missingSourceFiles(source, pack)).toEqual(["lib/new-core.mjs", "routes/new-route.mjs"]);
    // 两头都有时不许报
    expect(missingSourceFiles(source, source)).toEqual([]);
  });

  it("PG6 包根那几个支撑文件（改名后的 start/stop/admin、README、进程清理脚本）缺一只就要响", () => {
    expect(REQUIRED_PACK_FILES).toContain("start.bat");
    const pack = REQUIRED_PACK_FILES.filter((f) => f !== "scripts/cleanup-processes.sh");
    expect(missingRequiredFiles(REQUIRED_PACK_FILES, pack)).toEqual(["scripts/cleanup-processes.sh"]);
    // 两头都要取：全齐时不许报
    expect(missingRequiredFiles(REQUIRED_PACK_FILES, REQUIRED_PACK_FILES)).toEqual([]);
  });

  it("PG7 真仓库的 `server/` 摊出来：该带进包的都在名单里，运行时目录与日志不算源码", () => {
    const list = listShippable("server");
    // 这一格的基线就是 2026-09-29 核查量到的那 30 只里最承重的几只
    for (const must of ["index.js", "database.js", "admin.html", "tts-worker.py", "lib/tts-download.mjs", "routes/version.js"]) {
      expect(list, `源码清单里应当有 ${must}`).toContain(must);
    }
    expect(list.filter((f) => f.startsWith("data/"))).toEqual([]);
    expect(list.filter((f) => f.endsWith(".log"))).toEqual([]);
    expect(list.filter((f) => f.includes("__tests__"))).toEqual([]);
  });

  /**
   * PG11 云端书库那两样必须进包：建库脚本 `.sql` 与从零建云的指南。
   *
   * 两头都查，因为这两头会各自身坏：
   * - 只查 `REQUIRED_PACK_FILES` 的话，谁把 `pack-backend.ps1` 里那行 Copy-Item 删掉，
   *   判据仍然绿——真漏了要等到出包时才由闸门喊（那是运行时，不是这一档）。
   * - 只查脚本行的话，把名字从 `REQUIRED` 里摘掉就又没人看着了。
   * `.sql` 走不到 `listShippable` 那条扩展名清单（`SHIP_EXT` 不含 `.sql`），所以这一格
   * 只能靠 `REQUIRED_PACK_FILES` 那一头钉住，不是"顺手也被 ② 那条覆盖了"。
   */
  it("PG11 建库脚本与建云指南：名单里有、脚本里也真拷了，两头都在", () => {
    const CLOUD_PACK_FILES = ["server/cloud-schema.sql", "CLOUD-SETUP.md"];
    for (const f of CLOUD_PACK_FILES) {
      expect(REQUIRED_PACK_FILES, `${f} 应当列进包根清单`).toContain(f);
    }
    const packScript = readFileSync("pack-backend.ps1", "utf-8");
    expect(packScript).toContain('Copy-Item "server/cloud-schema.sql" "backend-pack-tmp/server/"');
    expect(packScript).toContain('Copy-Item "CLOUD-SETUP.md" "backend-pack-tmp/CLOUD-SETUP.md"');
    // 源文件得真的存在（缺一只的话上面两条照样绿，只有出包时才炸）
    expect(existsSync("server/cloud-schema.sql"), "仓库里得有建库脚本");
    expect(existsSync("CLOUD-SETUP.md"), "仓库里得有那份建云指南");
    // 反向那一条：包里没有它们时，闸门必须逐只点名（不是只报第一只）
    const pack = REQUIRED_PACK_FILES.filter((f) => !CLOUD_PACK_FILES.includes(f));
    expect(missingRequiredFiles(REQUIRED_PACK_FILES, pack)).toEqual(CLOUD_PACK_FILES);
  });
});

describe("PG 后端 lock：用户装到的必须是我们验过的那一版", () => {
  it("PG8 包根必须带 package-lock.json（不带 lock 时用户 `npm install` 拿到的是浮动版本）", () => {
    expect(REQUIRED_PACK_FILES).toContain("package-lock.json");
  });

  it("PG9 依赖表与 lock 对不上就要响：改过范围却没重生成 lock＝过期", () => {
    const deps = { express: "^5.2.1", cors: "^2.8.6" };
    expect(lockSyncProblems(deps, {
      lockfileVersion: 3,
      packages: { "": { dependencies: { express: "^5.2.0", cors: "^2.8.6" } } },
    })).toEqual(["package.json 里 express 是 ^5.2.1，lock 里是 ^5.2.0"]);
    // 只有一边有才是要报的两种方向
    expect(lockSyncProblems(deps, { lockfileVersion: 3, packages: { "": { dependencies: { express: "^5.2.1" } } } }))
      .toEqual(["package.json 里有 cors，lock 里没有"]);
    expect(lockSyncProblems({ express: "^5.2.1" }, {
      lockfileVersion: 3,
      packages: { "": { dependencies: { express: "^5.2.1", extra: "^1.0.0" } } },
    })).toEqual(["lock 里有 extra，package.json 里没有"]);
    // 声明对了但没解析结果：npm ci 装不出来，等于没有 lock
    expect(lockSyncProblems(deps, { lockfileVersion: 3, packages: { "": { dependencies: deps } } }))
      .toEqual(["lock 里没有 express 的解析结果", "lock 里没有 cors 的解析结果"]);
    // 全对上时不许报
    expect(lockSyncProblems(deps, {
      lockfileVersion: 3,
      packages: {
        "": { dependencies: deps },
        "node_modules/express": { version: "5.2.1" },
        "node_modules/cors": { version: "2.8.6" },
      },
    })).toEqual([]);
    // 缺 lock 是这一族里最该响的那一种
    expect(lockSyncProblems(deps, null)).toEqual(["包里没有 package-lock.json"]);
  });

  it("PG10 仓库里那份后端 lock 必须存在，且与 package-server.json 逐只对得上", () => {
    const pkg = JSON.parse(readFileSync("package-server.json", "utf-8"));
    const lock = JSON.parse(readFileSync("package-server-lock.json", "utf-8"));
    expect(lockSyncProblems(pkg.dependencies, lock)).toEqual([]);
  });
});

/**
 * PG12..PG15 行尾（R3-25）：同一提交在两台构建机上不得打出两种字节
 *
 * `.gitattributes` 写着 `*.bat eol=crlf`、`*.ps1 eol=crlf`、`*.sh eol=lf`，但 `Copy-Item`
 * 拷的是**工作区的当前字节**，而工作区是不是刚 checkout 过没人管：本机
 * `admin-backend.bat`／`start-full-backend.bat`／`admin.bat` 三只实测是 `i/lf w/lf`（违反自己的
 * attr），另外三只 .bat 是 `w/crlf`。于是同一只 `admin.bat`，本机出 LF、CI 出 CRLF。
 *
 * 先把话说成实测的形状（这一格的价值全在这条上）：LF-only 的 .bat 在 cmd.exe 里**不炸**——
 * 这台 Win11(10.0.26300) 上拿 `if ( … ) else ( … )` + `call :LABEL` + `goto` + `for %%C` 那种
 * 最容易出事的形状各跑一遍，LF 与 CRLF 两份输出的 5 行与 rc 完全相同。所以这一条修的是
 * **产物可复现性**（用户拿到的包与 CI 那份字节级不同，出问题时无从比对），不是"跑不起来"。
 */
describe("PG12 行尾：包内脚本的行尾由包这一步定死，不跟工作区走", () => {
  const lf = (n: number) => Array.from({ length: n }, (_, i) => `line${i}`).join("\n");
  const crlf = (n: number) => Array.from({ length: n }, (_, i) => `line${i}`).join("\r\n");

  it("PG12 Windows 侧脚本（.bat/.ps1）整只 LF 或混着放都要报，全 CRLF 才不报", () => {
    // 今天工作区里 admin.bat / start-full-backend.bat 就是这一形：必须点名
    expect(eolProblems([{ path: "admin.bat", content: lf(4) }])).toEqual([
      "admin.bat 的行尾不是全 CRLF（0/3 个换行是）——产物字节会随构建机漂移",
    ]);
    // 混着放更糟：一半行有 \r 一半没有，比对与调试都看不出这是哪一份
    expect(eolProblems([{ path: "start.bat", content: "a\r\nb\r\nc\nd" }])).toEqual([
      "start.bat 的行尾不是全 CRLF（2/3 个换行是）——产物字节会随构建机漂移",
    ]);
    // .ps1 同一条规则（cleanup-processes.ps1 也进包）
    expect(eolProblems([{ path: "scripts/cleanup-processes.ps1", content: lf(3) }])).toEqual([
      "scripts/cleanup-processes.ps1 的行尾不是全 CRLF（0/2 个换行是）——产物字节会随构建机漂移",
    ]);
    expect(eolProblems([{ path: "admin.bat", content: crlf(4) }])).toEqual([]);
  });

  it("PG13 Unix 侧脚本（.sh）混进 CRLF 要报，全 LF 不报（bash 会把 \\r 当命令的一部分）", () => {
    expect(eolProblems([{ path: "start.sh", content: crlf(3) }])).toEqual([
      "start.sh 的行尾混进 2 处 CRLF——bash 会把那个 \\r 当命令的一部分",
    ]);
    expect(eolProblems([{ path: "start.sh", content: lf(3) }])).toEqual([]);
  });

  it("PG14 非脚本不参与；这条闸必须真的接在出包那一步上（两头都要查）", () => {
    // 只按扩展名管脚本：js/json/md 的行尾由各自工具链决定，套上去只会长出假红
    expect(eolProblems([
      { path: "server/index.js", content: crlf(3) },
      { path: "package.json", content: lf(3) },
      { path: "README.txt", content: `${lf(2)}\r\n` },
    ])).toEqual([]);
    // 接线那头 1：闸门真的调用它，且把报出来的并进 problems（只写函数不接线＝没有牙）。
    // 锚在语句上而不是"文件里出现过这个名字"——第一版写成 `toContain("eolProblems(")`，
    // 结果刀 PK13a 把那行调用删掉、注释里还留着同一个词，判据照样绿（自己给自己发的假绿）。
    const checker = readFileSync("scripts/check-server-pack.mjs", "utf-8");
    expect(checker, "闸门必须真的调 eolProblems 并把结果并进 problems").toMatch(/^const eols = eolProblems\(pack/m);
    expect(checker, "行尾那一串必须进最终的问题列表").toMatch(/\.\.\.eols\]/);
    // 接线那头 2：pack 步骤必须带 --fix-eol 调用闸门——否则"归一化"永远轮不到跑
    const packScript = readFileSync("pack-backend.ps1", "utf-8");
    expect(packScript, "出包那一步必须以 --fix-eol 调用闸门").toMatch(
      /^node scripts\/check-server-pack\.mjs "backend-pack-tmp" "\." --fix-eol$/m,
    );
  });

  /**
   * PG15 归一化写出去的那一份必须真是规则要的那一种。
   *
   * 上面三格查的都是 `eolProblems`（"看出来不对"），这一格查的是 `normalizeEol`
   * （"把它改对"）——`--fix-eol` 那条路上真正写盘的是后者。只查前者的话，"检查说没问题、
   * 改写那一步却在写另一种字节"这一形没人喊；出包时反而过绿，因为改完是重读盘上那份再核的，
   * 归一化写成什么样就核到什么（自证循环）。所以这一格必须有。
   */
  it("PG15 归一化：写出规则要的那一种、幂等、只动行尾、非脚本不碰", () => {
    // .bat 整只 LF → 展开成全 CRLF（CLI 实测那一形：盘上 CR 从 0 变 2）
    expect(normalizeEol("start.bat", lf(3))).toBe(crlf(3));
    // .ps1 混着放 → 先折平再展开，不许"保一半"
    expect(normalizeEol("scripts/cleanup-processes.ps1", "a\r\nb\nc")).toBe("a\r\nb\r\nc");
    // .sh 混进 CRLF → 全折成 LF
    expect(normalizeEol("start.sh", crlf(3))).toBe(lf(3));
    // 幂等：第二跑不得再动一个字节（否则出包脚本每重跑一次就漂一次）
    for (const p of ["start.bat", "scripts/cleanup-processes.ps1", "start.sh"]) {
      const once = normalizeEol(p, lf(4));
      expect(normalizeEol(p, once), `${p} 第二跑必须原样`).toBe(once);
    }
    // 只动行尾：行内的孤立 \r 与 \f 不是行尾，吃掉它们就是把内容改了
    expect(normalizeEol("run.bat", "a\rb\fc")).toBe("a\rb\fc");
    // 非脚本原样返回（js/json/md 的行尾不归这一条管，动手只会长出假红）
    expect(normalizeEol("server/index.js", "a\r\nb\nc")).toBe("a\r\nb\nc");
    // 规则表：.cmd 与 .bat 同一条，大写名不豁免（Windows 的文件名不分大小写）
    expect(eolRuleForPath("run.cmd")).toBe("crlf");
    expect(eolRuleForPath("START.BAT")).toBe("crlf");
    expect(eolRuleForPath("stop.SH")).toBe("lf");
    expect(eolRuleForPath("README.txt")).toBeNull();
  });
});
