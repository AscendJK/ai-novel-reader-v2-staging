/**
 * 真 HTTP 穿越臂的子进程台架：不把 `server/routes/rag.js`（459 条只由探针覆盖的路由）
 * import 进 Vitest 进程，否则全局覆盖率分母被它一个人拖掉 1%+（坑 314 同族）。
 */
const fs = await import("node:fs");
const path = await import("node:path");
const os = await import("node:os");
const express = (await import("express")).default;
const OUT = process.env.BENCH_OUT;

const dataDir = process.env.BENCH_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "anr-rag-traversal-"));
// 父用例总会传 BENCH_DATA_DIR（它自己 afterAll 清）；只有单独手跑这一只脚本时才自己起目录，
// 那就要自己收尾，否则每手跑一次在 %TEMP% 里多一只。
const ownsDataDir = !process.env.BENCH_DATA_DIR;
process.env.NOVEL_READER_DATA_DIR = dataDir;
process.env.NOVEL_READER_DB_PATH = path.join(dataDir, "novels.db");
process.env.NOVEL_READER_ADMIN_TOKEN_FILE = path.join(dataDir, ".admin_token");

const out = {};
try {
  const handler = await import("../../../server/sync-handler.js");
  const ragRouter = (await import("../../../server/routes/rag.js")).default;
  const dbmod = await import("../../../server/database.js");

  const app = express();
  app.use(express.json());
  app.use("/api/rag", ragRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => { server.once("listening", () => resolve()); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const user = `rag-traversal-${Date.now()}`;
  const token = handler.createSession(user);

  const hit = async (p, tok = token) => {
    const headers = tok ? { Authorization: `Bearer ${tok}` } : {};
    const res = await fetch(`${base}${p}`, { headers });
    const text = await res.text();
    return { status: res.status, text };
  };

  const paths = [
    "/api/rag/tts/wasm/..%5C..%5Cpackage.json",
    "/api/rag/tts/model/..%5C..%5Cpackage.json",
    "/api/rag/tts/model/dict/..%5C..%5Cpackage.json",
    "/api/rag/tts/model/dict/pos_dict/..%5C..%5Cpackage.json",
  ];
  out.tts = [];
  for (const p of paths) {
    const r = await hit(p);
    out.tts.push({ p, status: r.status, body: r.text.slice(0, 120) });
  }
  const proxy = await hit("/api/rag/model-proxy/..%2F..%2Fpackage.json");
  out.proxy = { status: proxy.status, body: proxy.text.slice(0, 120) };
  const anon = await hit("/api/rag/tts/model/dict/..%5C..%5Cpackage.json", null);
  out.anon = { status: anon.status, body: anon.text.slice(0, 80) };
  out.leaked = [...out.tts.map((x) => x.body), proxy.text, anon.text].some((t) => t.includes('"dependencies"'));

  await new Promise((resolve) => { server.close(() => resolve()); });
  try { dbmod.db.close(); } catch { /* 已关 */ }
} catch (e) {
  out.error = String(e?.stack ?? e);
}
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
if (ownsDataDir) {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 偶发占用：留给系统 */ }
}
process.exit(out.error ? 1 : 0);
