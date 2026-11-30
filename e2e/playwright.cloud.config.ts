import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * 真云 UI 档（**手动跑，不进 CI**）：两个真实浏览器 context 登同一个云端账号，
 * 各自从本地种子书出发存一条笔记，验证真页面 → 真 RPC → 真云读回，以及 Realtime 门铃。
 *
 * 凭据只从 `ANR_CLOUD_KEY_FILE`（默认 `~/.anr-key-supabase.txt`）或 `ANR_CLOUD_*` 环境变量读；
 * 没有就 skip。它不碰仓库的 server/data，也不碰书库池子——本地书是直接种进 IndexedDB 的。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const PORT = Number(process.env.E2E_CLOUD_PORT ?? 5277);
const BASE_URL = `http://127.0.0.1:${PORT}/ai-novel-reader-v3/`;

// 第七轮 P1#10 同款闸：这一档的云端设置屏填的是用户自己的 Supabase 地址与密钥，
// 失败快照（error-context.md）同样照收输入框现值——与真机档同一刀（那边还有
// preflight 硬检查，这边手动跑，靠这行本身）。
process.env.PLAYWRIGHT_NO_COPY_PROMPT = process.env.PLAYWRIGHT_NO_COPY_PROMPT ?? "1";

// 第八轮 P1（制作人拍板 2026-10-29）：失败 trace 原样记请求头，Supabase key 会进
// test-results/。与真机档同一刀：默认不落产物，`ANR_REAL_ARTIFACTS=on` 显式打开。
const artifactsOff = process.env.ANR_REAL_ARTIFACTS !== "on";
if (!artifactsOff) console.warn("[cloud-e2e] ANR_REAL_ARTIFACTS=on：失败 trace/截图将记录请求头（含 Supabase key），跑完请立即清理 test-results/");

export default defineConfig({
  testDir: "./specs-cloud",
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: artifactsOff ? "off" : "retain-on-failure",
    screenshot: artifactsOff ? "off" : "only-on-failure",
    video: artifactsOff ? "off" : undefined,
    actionTimeout: 60_000,
  },
  webServer: [
    {
      command: `node "${path.join(repoRoot, "node_modules/vite/bin/vite.js")}" --host 127.0.0.1 --port ${PORT} --strictPort`,
      cwd: repoRoot,
      url: BASE_URL,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
