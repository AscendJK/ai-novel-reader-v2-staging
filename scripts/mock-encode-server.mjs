/**
 * mock 编码服务器（付费服务器的合同样板＋判据台架）。
 *
 * **合同（`src/rag/encode-client.ts` 那只 HTTP 实现认的就是这个形状）**：
 *   POST /api/rag/encode   请求 `{ engine: <白名单完整 Xenova 引擎 id>, texts: string[] }`（与后端 /api/rag/encode 同形状）
 *                          回 `{ vectors: number[][] }`（维度按引擎：bge-base=768 其余=384）
 *   错误：未知引擎 400；texts 非数组 400；故意故障路径 500。
 *
 * **这只 mock 编向量用确定性伪随机**（seed=文本哈希）——判据只要"形状对、同文同向"，
 * 不需要语义。真服务器按此合同实现，前端零改动。
 *
 * 端口：E2E_ENCODE_PORT ?? 5280。启动：`node scripts/mock-encode-server.mjs`。
 */
import { createServer } from "node:http";

const PORT = Number(process.env.E2E_ENCODE_PORT ?? 5280);
const DIMS = {
  "Xenova/bge-base-zh-v1.5": 768,
  "Xenova/gte-small": 384,
  "Xenova/multilingual-e5-small": 384,
  "Xenova/all-MiniLM-L6-v2": 384,
  "Xenova/paraphrase-multilingual-MiniLM-L12-v2": 384,
};

/** 文本 → 确定性向量（同文必同向；不同文几乎必不同向） */
function fakeEmbed(text, dim) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  const v = new Array(dim);
  for (let i = 0; i < dim; i++) { h = Math.imul(h ^ (i + 1), 2654435761); v[i] = ((h >>> 0) / 4294967295) * 2 - 1; }
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

const server = createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/api/rag/encode") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let payload;
    try { payload = JSON.parse(body); } catch {
      res.writeHead(400).end(JSON.stringify({ error: "bad json" }));
      return;
    }
    const { engine, texts } = payload ?? {};
    if (!(engine in DIMS)) {
      res.writeHead(400).end(JSON.stringify({ error: `unknown engine: ${engine}` }));
      return;
    }
    // 以下三条与真后端 server/routes/rag.js /encode 同合同（桩形状必须与真服务器一致）：
    if (!Array.isArray(texts) || texts.length === 0) {
      res.writeHead(400).end(JSON.stringify({ error: "texts required" }));
      return;
    }
    if (texts.length > 20) {
      res.writeHead(400).end(JSON.stringify({ error: "单次最多编码 20 条文本" }));
      return;
    }
    if (texts.some((t) => typeof t !== "string" || t.length > 10000)) {
      res.writeHead(400).end(JSON.stringify({ error: "文本过长或格式错误" }));
      return;
    }
    // 故意故障路径：任何一块正文带「[FAIL]」→ 模拟服务器内部错误（判据量降级用）
    if (texts.some((t) => t.includes("[FAIL]"))) {
      res.writeHead(500).end(JSON.stringify({ error: "intentional failure for tests" }));
      return;
    }
    // 故意坏形状路径：正文带「[BADSHAPE]」→ 回错维度（判据量客户端校验用）
    if (texts.some((t) => t.includes("[BADSHAPE]"))) {
      res.writeHead(200).end(JSON.stringify({ vectors: texts.map((t) => fakeEmbed(t, 3)) }));
      return;
    }
    // 故意垃圾路径：正文带「[GARBAGE]」→ 回非 JSON（判据量客户端解析用）
    if (texts.some((t) => t.includes("[GARBAGE]"))) {
      res.writeHead(200, { "content-type": "application/json" }).end("<<<不是 JSON>>>");
      return;
    }
    const vectors = texts.map((t) => fakeEmbed(t, DIMS[engine]));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ vectors }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock-encode] http://127.0.0.1:${PORT}/api/rag/encode（引擎维度：${JSON.stringify(DIMS)}；故障词：[FAIL]/[BADSHAPE]/[GARBAGE]）`);
});
