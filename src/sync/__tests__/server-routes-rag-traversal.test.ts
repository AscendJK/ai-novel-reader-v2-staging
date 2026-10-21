/**
 * `/api/rag` 的文件腿只接受“缓存目录里的一个文件名”。
 * 纯函数层已有 `model-paths` 判据；这里补的是**真 HTTP 解码之后**那一层。
 *
 * 用子进程跑：rag.js 是 459 条只由探针覆盖的路由，直接 import 会把全局覆盖率分母拖掉 1%+
 * （坑 314 同族；barrel 那一条也是这么来的）。子进程的读数经 JSON 回传，Vitest 进程不加载它。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, "rag-traversal-child.mjs");
let workdir = "";

beforeAll(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-rag-traversal-"));
});
afterAll(() => {
  try { fs.rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function run(): Record<string, unknown> {
  const outFile = path.join(workdir, "out.json");
  const r = spawnSync(process.execPath, [CHILD], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, BENCH_DATA_DIR: workdir, BENCH_OUT: outFile },
  });
  let out: Record<string, unknown> = {};
  try { out = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch { /* 子进程没写 */ }
  return { ...out, exitCode: r.status, stderr: r.stderr };
}

describe("rag 文件腿的路径穿越（真 HTTP，子进程）", () => {
  it("编码反斜杠穿越一律 400；model-proxy 也 400；没登录先 401；一个文件内容都不回", () => {
    const out = run();
    expect(out.error).toBeUndefined();
    expect(out.exitCode).toBe(0);

    const tts = out.tts as Array<{ p: string; status: number; body: string }>;
    expect(tts).toHaveLength(4);
    for (const r of tts) {
      expect(r.status, r.p).toBe(400);
      expect(r.body, r.p).toContain("无效的文件名");
    }
    expect(out.proxy).toMatchObject({ status: 400 });
    expect((out.proxy as { body: string }).body.toLowerCase()).toMatch(/invalid|path/);
    expect(out.anon).toMatchObject({ status: 401 });
    expect((out.anon as { body: string }).body).toContain("需要登录");
    expect(out.leaked, "任何一条穿越都不许把 package.json 的正文带回来").toBe(false);
  }, 45_000);
});
