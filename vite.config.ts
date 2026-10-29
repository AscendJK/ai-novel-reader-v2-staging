import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";
import fs from "fs";
import { execSync } from "child_process";

// GitHub Pages 部署路径（根据仓库名调整）
const BASE_PATH = "/ai-novel-reader-v2/";
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf-8"));

// 构建时注入当前 git commit hash（用于线上版本排查；非 git 环境时回退）
let gitHash = "unknown";
try {
  gitHash = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
} catch { /* 非 git 环境忽略 */ }

export default defineConfig({
  base: BASE_PATH,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __GIT_HASH__: JSON.stringify(gitHash),
  },
  plugins: [
    // sherpa-onnx 需要正确的 MIME 类型和 CORP header
    {
      name: "sherpa-mime",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          // dev 下页面挂在 base 子路径上，请求是 /ai-novel-reader-v2/sherpa-tts/...
          // 旧实现只匹配 "/sherpa-tts/" → 浏览器推理的 wasm 拿不到
          // application/wasm 与 CORP 头（dev 里加载失败，build 后才正常，极易误判）
          const raw = req.url?.split("?")[0] ?? "";
          const rel = raw.startsWith(BASE_PATH) ? raw.slice(BASE_PATH.length - 1) : raw;
          if (rel.startsWith("/sherpa-tts/")) {
            const filePath = path.join(__dirname, "public", rel);
            // 防路径穿越：确保解析后的路径在 public 目录内
            const publicDir = path.join(__dirname, "public");
            if (!filePath.startsWith(publicDir)) return next();
            if (!fs.existsSync(filePath)) return next();
            const ext = path.extname(filePath);
            const mimes: Record<string, string> = { ".wasm": "application/wasm", ".data": "application/octet-stream", ".mjs": "application/javascript", ".js": "application/javascript", ".txt": "text/plain" };
            res.setHeader("Content-Type", mimes[ext] || "application/octet-stream");
            res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
            const stream = fs.createReadStream(filePath);
            stream.on("error", () => { res.statusCode = 500; res.end("Internal error"); });
            stream.pipe(res);
            return;
          }
          next();
        });
      },
    },
    react(),
    VitePWA({
      registerType: "prompt",
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,woff2}"],
        // TTS worker 不走 precache：precache 用 Cache Storage 响应加载 worker
        // 脚本，在 COEP: credentialless 下可能被拒绝（缓存响应无 CORP 头），
        // 导致 Worker 加载失败。走网络由 GitHub Pages 直出（200）更可靠。
        // 删掉这一行会被 e2e 的 H4 打红（判据：precache 里没有 /sherpa-tts/，而 assets 有）。
        globIgnores: ["**/sherpa-tts/**"],
        // 禁用 workbox 的导航 fallback：否则 NavigationRoute 会抢先对导航
        // 响应 respondWith(precache index.html)，COI 注入的 fetch listener
        // 无法再添加 COOP/COEP 头，页面永远无法 crossOriginIsolated。
        // 导航请求由 COI 代码处理（网络 + 加头），PWA 离线导航不适用。
        navigateFallback: null,
        runtimeCaching: [
          // Model files are downloaded through backend proxy, not from GitHub Pages
          // Don't cache /models/ paths to avoid interfering with the fetch interceptor
        ],
        cleanupOutdatedCaches: true,
      },
      manifest: {
        name: "AI 小说精读助手",
        short_name: "小说精读",
        theme_color: "#0a0a0a",
        background_color: "#0a0a0a",
        display: "standalone",
        start_url: BASE_PATH,
        scope: BASE_PATH,
        icons: [
          { src: `${BASE_PATH}icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
          { src: `${BASE_PATH}icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
          { src: `${BASE_PATH}icon-512-maskable.png`, sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
        screenshots: [
          { src: `${BASE_PATH}screenshot-desktop.png`, sizes: "1280x720", type: "image/png" },
          { src: `${BASE_PATH}screenshot-mobile.png`, sizes: "720x1280", type: "image/png" },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@xenova/transformers") || id.includes("onnxruntime-web")) {
            return "transformers";
          }
          if (id.includes("d3-force") || id.includes("d3-selection")) {
            return "d3";
          }
          if (id.includes("react-markdown") || id.includes("remark-gfm") || id.includes("rehype-raw")) {
            return "markdown";
          }
          if (id.includes("jszip")) {
            return "epub";
          }
        },
      },
    },
  },
  server: {
    host: "0.0.0.0",
    port: 5174,
    proxy: {
      "/api": "http://localhost:5173",
      "/admin": "http://localhost:5173",
    },
    hmr: {
      overlay: false,
    },
    watch: {
      usePolling: false,
    },
    headers: {
      // 当前 WASM 为单线程构建（numThreads=1，无 pthread 符号），不需要 SharedArrayBuffer。
      // 以下头为早期 pthread 构建遗留，保留以便本地调试多线程版本；
      // 生产环境（GitHub Pages）无这些头也能正常运行（单线程推理）。
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  // @ts-expect-error — Vitest test config is not part of Vite's UserConfigExport type
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      // 第七轮 P2 想要「all 报告」的效果——从未被 import 的全新文件不进覆盖率报告，
      // 逐文件下限抓不到「完全没判据的新文件」。第八轮实测：Vitest 4 已没有 `all` 键，
      // 而 `include` 一旦只写 `src/**`，服务端文件就从报告里消失，`test:coverage` 尾部的
      // `check-server-coverage`（CI pages 用）判 27 个核心文件 MISSING 整道闸红（P1#16）。
      // 所以 include 必须同时盖 src 与 server 的 JS——注意不能裸写 `server/**`：
      // 那会把 admin.html / tts-worker.py / data 下的二进制一并喂给未覆盖文件转换器
      // （实测 rolldown PARSE_ERROR＋3.9GB 分配直接崩）。全局均值实测 87.7→约 85，仍在 78 之上。
      include: ["src/**", "server/**/*.js", "server/**/*.mjs"],
      // HTTP 接线层三只与 check-server-coverage 的 allowlist 同名单，从插桩里排除：
      // 它们由探针/e2e 覆盖，单测层没有也不该有；不排的话 rag.js/index.js 的 0% 会把
      // server 聚合闸砸穿（第八轮实测 40 的线掉到 21）。
      exclude: [
        "node_modules/", "src/test/", "src/**/__tests__/**", "src/**/*.{test,spec}.*",
        "server/index.js", "server/routes/index.js", "server/routes/rag.js",
      ],
      /**
       * 服务端不在这组 `thresholds` 的 src glob 里：服务端逐文件下限由
       * `scripts/check-server-coverage.mjs` 在 `test:coverage` 尾部单独卡
       * （核心文件 40/40/40/25，HTTP 接线层有显式 allowlist）。
       *
       * 回退闸：`npm run test:coverage` 低于这些线就红。数字取 2026-10-20 实测
       * （语句 ≈81.4%／行 ≈81%／函数 ≈74%／分支 ≈62%）下浮一档——守的是"有人删判据"
       * 这一形，不是逼每一笔都涨。只在这一条命令里生效（`npm test` 不插桩）。
       */
      /**
       * 阈值按 glob 分档（第八轮）：include 盖到 server 后，裸全局阈值被没单测的
       * 服务端大文件稀释（实测 78 的线被摊到 73.66）。所以：
       * - `src/**` 聚合沿用 2026-10-20 的口径（src-only 实测 87.71/78.78/86.83/90.62，
       *   下浮一档取整——守的是"有人删判据"，不是逼每一笔都涨。只在这一条命令里生效）；
       * - server **不设聚合闸**：服务端的既定覆盖方式是探针/e2e，单测聚合实测只有 24%
       *   （第四轮口径），聚合闸只会逼出假数字；守门全部交给
       *   `scripts/check-server-coverage.mjs` 的逐文件 40/40/40/25（核心文件，接线层
       *   allowlist 豁免），那只已随 include 修复重新生效。
       */
      thresholds: {
        "src/**": { statements: 78, lines: 78, functions: 70, branches: 58 },
      },
    },
  },
});
