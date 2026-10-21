#!/usr/bin/env node
/**
 * 服务端逐文件覆盖率闸（2026-10-21）。
 *
 * 为什么不塞进 `vite.config.ts` 的 thresholds：
 * `coverage.include` 一旦写成 `server/**`，Vitest 会把**没被任何单测碰过**的服务端文件也按 0% 算进来
 * （最刺眼的是 961 行的 `routes/rag.js` 与 `server/index.js`）。那些文件由 `verify` 的探针与 e2e 覆盖，
 * 不是单测层能便宜补上的；硬塞进全局分母会把 78% 的回退闸直接砸穿，最后只能靠删门槛收场。
 *
 * 这一只脚本只做三件事：
 *  1. 核心服务端文件逐个卡下限（默认 40/40/40/25，与 `src/**` 同一档）；
 *  2. HTTP 接线层留在显式 allowlist 里（注释写明为什么），不假装它有单测；
 *  3. **不在 allowlist 的服务端代码文件，必须在覆盖率报告里出现**——删掉某个文件的测试让它
 *     “从报告里消失”，这一条会红；新加一个没有单测的服务端文件，也会红。
 *
 * 它读的是 `vitest --coverage` 刚生成的 `coverage/coverage-final.json`，所以必须紧跟在
 * `test:coverage` 同一条命令链里跑（`package.json` 已串好）。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_THRESHOLDS = Object.freeze({
  statements: 40,
  lines: 40,
  functions: 40,
  branches: 25,
});

/**
 * 只由探针／e2e 覆盖的 HTTP 接线层：
 *  - `server/index.js` 是进程入口（启动顺序、信号、静态挂载），由 `probe:boot` 与真后端 e2e 覆盖；
 *  - `server/routes/rag.js` 是 961 行的模型/TTS 路由，由 `probe:rag`、`probe:model` 与真后端 e2e 打；
 *  - `server/routes/index.js` 只是 re-export 的 barrel；单测一旦 import 它，就会把 rag.js 的 459 条
 *    语句以 0% 拖进全局分母（实测全局 87.15→85.34），所以这只 barrel 继续豁免。
 * novels／sync／version／`middleware/index.js` 已在 `src/sync/__tests__/server-routes-*.test.ts`
 * 里用真 Express 补了单测，所以不再豁免。名单仍是显式的：新服务端文件不会自动享受豁免。
 */
export const HTTP_WIRING_ALLOWLIST = Object.freeze(
  new Set(["server/index.js", "server/routes/index.js", "server/routes/rag.js"]),
);

const METRIC_LABEL = {
  statements: "语句",
  lines: "行",
  functions: "函数",
  branches: "分支",
};

/** 统一成仓库相对路径（`server/...`），Windows 与 WSL 的覆盖率报告都能读 */
export function normalizeServerPath(file) {
  const p = String(file ?? "").replace(/\\/g, "/");
  // 依赖目录里也可能有叫 server/ 的子目录；覆盖率不该把它们当自家服务端代码
  if (p.includes("/node_modules/")) return p;
  const at = p.lastIndexOf("/server/");
  if (at >= 0) return p.slice(at + 1);
  return p;
}

function percent(values) {
  if (!values.length) return 100;
  return (100 * values.filter((v) => v > 0).length) / values.length;
}

/** 从 Istanbul 形（v8 provider 的 coverage-final.json）算四个百分比 */
export function metricsOf(entry) {
  const s = Object.values(entry?.s ?? {});
  const f = Object.values(entry?.f ?? {});
  const b = Object.values(entry?.b ?? {}).flat();
  const allLines = new Set();
  const hitLines = new Set();
  for (const [id, meta] of Object.entries(entry?.statementMap ?? {})) {
    const line = meta?.start?.line;
    if (!Number.isInteger(line)) continue;
    allLines.add(line);
    if ((entry?.s?.[id] ?? 0) > 0) hitLines.add(line);
  }
  return {
    statements: percent(s),
    lines: allLines.size ? (100 * hitLines.size) / allLines.size : 100,
    functions: percent(f),
    branches: percent(b),
  };
}

/** 把一份 coverage-final.json 里属于 server/ 的条目收成 path → metrics */
export function buildServerReport(coverage) {
  const report = new Map();
  for (const [file, entry] of Object.entries(coverage ?? {})) {
    const normalized = normalizeServerPath(file);
    if (!normalized.startsWith("server/")) continue;
    report.set(normalized, metricsOf(entry));
  }
  return report;
}

/** 枚举服务端所有代码文件（不含 server/data、admin.html、SQL、Python、日志） */
export function listServerCodeFiles(serverRoot = "server") {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "data") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(js|mjs)$/.test(ent.name)) continue;
      out.push(normalizeServerPath(full));
    }
  };
  walk(serverRoot);
  return out.sort();
}

/**
 * 纯判定（方便单测）：返回失败项；空数组才是绿。
 * @param {{report: Map<string, Record<string, number>>, files: string[], allowlist?: Set<string>, thresholds?: Record<string, number>}} input
 */
export function evaluateServerCoverage({
  report,
  files,
  allowlist = HTTP_WIRING_ALLOWLIST,
  thresholds = DEFAULT_THRESHOLDS,
}) {
  const failures = [];
  const core = files.filter((f) => !allowlist.has(f));
  const seen = new Set(files);

  for (const file of allowlist) {
    if (!seen.has(file)) {
      failures.push({
        kind: "allowlist-stale",
        file,
        message: `allowlist 里的文件不存在了（改名/删除后忘了收名单）`,
      });
    }
  }

  for (const file of core) {
    const got = report.get(file);
    if (!got) {
      failures.push({
        kind: "missing",
        file,
        message: "没出现在覆盖率报告里（这个文件没有任何单测碰到）",
      });
      continue;
    }
    for (const metric of Object.keys(DEFAULT_THRESHOLDS)) {
      const actual = got[metric] ?? 0;
      const required = thresholds[metric];
      if (actual + 1e-9 < required) {
        failures.push({
          kind: "below",
          file,
          metric,
          actual,
          required,
          message: `${METRIC_LABEL[metric]} ${actual.toFixed(1)}% < ${required}%`,
        });
      }
    }
  }

  return { failures, core, allowlisted: [...allowlist], checked: core.length };
}

/** 真实跑一趟；返回失败数量（0＝绿） */
export function runServerCoverageGate({
  coveragePath = path.join("coverage", "coverage-final.json"),
  serverRoot = "server",
  allowlist = HTTP_WIRING_ALLOWLIST,
} = {}) {
  if (!fs.existsSync(coveragePath)) {
    throw new Error(`找不到 ${coveragePath}：先跑 npm run test:coverage（脚本必须跟在覆盖命令后面）`);
  }
  const coverage = JSON.parse(fs.readFileSync(coveragePath, "utf8"));
  const report = buildServerReport(coverage);
  const files = listServerCodeFiles(serverRoot);
  const { failures, core, allowlisted, checked } = evaluateServerCoverage({ report, files, allowlist });

  console.log(`[server-coverage] 核心 ${checked} 个 / 接线层 allowlist ${allowlisted.length} 个`);
  for (const file of core) {
    const m = report.get(file);
    if (!m) {
      console.log(`  MISSING ${file}`);
      continue;
    }
    console.log(
      `  ${file}  语句 ${m.statements.toFixed(1)}% / 行 ${m.lines.toFixed(1)}% / 函数 ${m.functions.toFixed(1)}% / 分支 ${m.branches.toFixed(1)}%`,
    );
  }
  if (failures.length) {
    console.error(`[server-coverage] FAILED（${failures.length} 项）`);
    for (const f of failures) console.error(`  - ${f.file}: ${f.message}`);
  } else {
    console.log("[server-coverage] 通过");
  }
  return failures.length;
}

const isCli =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  try {
    process.exitCode = runServerCoverageGate() ? 1 : 0;
  } catch (e) {
    console.error("[server-coverage]", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
