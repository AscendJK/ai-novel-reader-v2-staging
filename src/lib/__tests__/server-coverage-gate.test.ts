/**
 * `scripts/check-server-coverage.mjs` 自己的判据。
 *
 * 这一只闸最容易出的错不是“门槛高低”，而是**它自己判错**：
 *  - 路径在 Windows 覆盖率报告里是反斜杠，按 `/server/` 找不到 ⇒ 所有文件都算“消失”；
 *  - 只判报告里有的文件 ⇒ 删掉某个文件的测试、文件从报告里消失，闸照样绿；
 *  - allowlist 写成“任意 server 文件都放过” ⇒ 等于没有闸。
 * 三条各有一支能红的臂。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// @ts-expect-error - 纯 JS 脚本没有类型声明
import * as gate from "../../../scripts/check-server-coverage.mjs";
const {
  DEFAULT_THRESHOLDS,
  HTTP_WIRING_ALLOWLIST,
  normalizeServerPath,
  metricsOf,
  buildServerReport,
  listServerCodeFiles,
  evaluateServerCoverage,
  runServerCoverageGate,
} = gate;

const entry = (statements: number[], functions: number[], branches: number[]) => ({
  s: Object.fromEntries(statements.map((v, i) => [`s${i}`, v])),
  statementMap: Object.fromEntries(statements.map((_, i) => [`s${i}`, { start: { line: i + 1 } }])),
  f: Object.fromEntries(functions.map((v, i) => [`f${i}`, v])),
  b: Object.fromEntries(branches.map((v, i) => [`b${i}`, [v]])),
});

const full = { statements: 100, lines: 100, functions: 100, branches: 100 };

describe("server-coverage 路径与指标", () => {
  it("Windows / POSIX 两种绝对路径都归一成 server/…", () => {
    expect(normalizeServerPath("E:\\ClaudeCode\\repo\\server\\rag-builder.js")).toBe("server/rag-builder.js");
    expect(normalizeServerPath("/mnt/e/repo/server/routes/rag.js")).toBe("server/routes/rag.js");
    expect(normalizeServerPath("server/lib/a.mjs")).toBe("server/lib/a.mjs");
  });

  it("四项指标按 Istanbul 形算对（行按 statementMap 的起始行）", () => {
    const m = metricsOf(entry([1, 0, 1, 0], [0, 1], [0, 1]));
    expect(m.statements).toBe(50);
    expect(m.lines).toBe(50);
    expect(m.functions).toBe(50);
    expect(m.branches).toBe(50);
  });

  it("报告只收 server/ 的条目，src 与 node_modules 不许混进来", () => {
    const report = buildServerReport({
      "E:\\repo\\server\\a.js": entry([1], [1], [1]),
      "E:\\repo\\src\\a.ts": entry([0], [0], [0]),
      "E:\\repo\\node_modules\\x\\server\\b.js": entry([0], [0], [0]),
    });
    expect([...report.keys()]).toEqual(["server/a.js"]);
  });

  it("真实服务端目录：收 js/mjs，不收 admin.html / SQL / server/data", () => {
    const files = listServerCodeFiles("server");
    expect(files).toContain("server/rag-builder.js");
    expect(files).toContain("server/routes/rag.js");
    expect(files).not.toContain("server/admin.html");
    expect(files).not.toContain("server/cloud-schema.sql");
    expect(files.some((f: string) => f.startsWith("server/data/"))).toBe(false);
  });
});

describe("server-coverage 判定", () => {
  const allowlist = new Set(["server/routes/rag.js"]);
  const base = { allowlist };

  it("核心文件从报告里消失 ⇒ 红（删测试不能把文件藏起来）", () => {
    const r = evaluateServerCoverage({
      ...base,
      files: ["server/core.js", "server/routes/rag.js"],
      report: new Map(),
    });
    expect(r.failures.map((f: { kind: string; file: string }) => `${f.kind}:${f.file}`)).toContain(
      "missing:server/core.js",
    );
    expect(r.failures.some((f: { file: string }) => f.file === "server/routes/rag.js")).toBe(false);
  });

  it.each(["statements", "lines", "functions", "branches"] as const)(
    "低于 %s 门槛 ⇒ 红，并点名是这一项（四项各有一支能红的臂）",
    (metric) => {
      const report = new Map<string, Record<string, number>>([
        ["server/core.js", { ...full, [metric]: DEFAULT_THRESHOLDS[metric] - 1 }],
      ]);
      const r = evaluateServerCoverage({
        ...base,
        files: ["server/core.js", "server/routes/rag.js"],
        report,
      });
      expect(r.failures).toHaveLength(1);
      expect(r.failures[0]).toMatchObject({ kind: "below", metric, file: "server/core.js" });
    },
  );

  it("allowlist 里的文件不在报告里 ⇒ 不红（但名单过期要红）", () => {
    const ok = evaluateServerCoverage({
      ...base,
      files: ["server/core.js", "server/routes/rag.js"],
      report: new Map([["server/core.js", full]]),
    });
    expect(ok.failures).toEqual([]);

    const stale = evaluateServerCoverage({
      ...base,
      files: ["server/core.js"],
      report: new Map([["server/core.js", full]]),
    });
    expect(stale.failures).toMatchObject([{ kind: "allowlist-stale", file: "server/routes/rag.js" }]);
  });

  it("默认名单自身在真实服务端文件里都存在（改名后这份名单必须跟着改）", () => {
    const files = new Set(listServerCodeFiles("server"));
    for (const f of HTTP_WIRING_ALLOWLIST as Set<string>) expect(files.has(f), `${f} 不在服务器文件里`).toBe(true);
  });
});

describe("server-coverage 脚本真实读盘", () => {
  it("临时 server/ + coverage-final.json：全过回 0；压到门槛下回非 0", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "anr-server-cov-"));
    try {
      const server = path.join(dir, "server");
      mkdirSync(server, { recursive: true });
      writeFileSync(path.join(server, "core.js"), "export const x = 1;\n");
      const covPath = path.join(dir, "coverage-final.json");
      const writeCov = (hit: number) =>
        writeFileSync(
          covPath,
          JSON.stringify({ [path.join(server, "core.js")]: entry([hit, hit, hit, hit], [hit], [hit]) }),
        );

      writeCov(1);
      expect(runServerCoverageGate({ coveragePath: covPath, serverRoot: server, allowlist: new Set() })).toBe(0);

      writeCov(0);
      expect(
        runServerCoverageGate({ coveragePath: covPath, serverRoot: server, allowlist: new Set() }),
      ).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("闸自己的数字与名单不许被掏空", () => {
  // 上面那几支判据全部用 `DEFAULT_THRESHOLDS[metric] - 1` 相对取数：它们只证"低于门槛会红"这条机制，
  // 把 40/40/40/25 改成 0 的话单测照绿、闸门整片失效。所以数字本身也得有人钉（含 vite.config 那两组）。
  const REPO = path.resolve(__dirname, "../../..");
  const viteText = readFileSync(path.join(REPO, "vite.config.ts"), "utf8");

  const pins = (label: string, scope: string, pairs: [string, number][]) => {
    for (const [metric, value] of pairs) {
      expect(new RegExp(`${metric}:\\s*${value}(?![0-9])`).test(scope), `${label}：${metric} 不再是 ${value}`).toBe(true);
    }
  };

  it("服务端逐文件下限就是 40/40/40/25", () => {
    expect({ ...DEFAULT_THRESHOLDS }).toEqual({ statements: 40, lines: 40, functions: 40, branches: 25 });
  });

  it("HTTP 接线层豁免名单就是那三只文件（加一只文件进来要过这里）", () => {
    expect([...HTTP_WIRING_ALLOWLIST].sort()).toEqual([
      "server/index.js",
      "server/routes/index.js",
      "server/routes/rag.js",
    ]);
  });

  it("vite.config 的全局回退闸与 src 逐文件下限与脚本同一口径", () => {
    const block = /thresholds:\s*\{([\s\S]*?)\n\s{6}\},/.exec(viteText);
    expect(block, "thresholds 那一段没找到＝这条判据自己先失效").toBeTruthy();
    // 全局那一组（外层）：取 src/** 之前的部分，免得把逐文件下限当成全局数字
    const globalPart = block![1].slice(0, block![1].indexOf('"src/**"'));
    pins("全局回退闸", globalPart, [["statements", 78], ["lines", 78], ["functions", 70], ["branches", 58]]);

    const perFile = /"src\/\*\*":\s*\{([^}]*)\}/.exec(viteText);
    expect(perFile, 'src/** 逐文件下限那一段没了').toBeTruthy();
    pins("src 逐文件下限", perFile![1], [["statements", 40], ["lines", 40], ["functions", 40], ["branches", 25]]);
  });
});
