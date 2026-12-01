/**
 * RAG 相关路由
 */

import { Router } from "express";
import path from "node:path";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { authNovel, requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { buildIndex, getProgress, getIndexData, getStatuses, getAllStatuses } from "../rag-builder.js";
import { resolveModelKey, isAllowedEngine, allowedEngineList } from "../lib/engine-config.js";
import { cleanTtsText } from "../lib/tts-text-cleaner.mjs";
import { resolveMirrorHosts } from "../lib/model-mirrors.mjs";
import { isAllowedModelPath, resolveModelCachePath, toCachePath } from "../lib/model-paths.mjs";
import { dataPath } from "../lib/data-paths.mjs";
import { createTtsPyWorker } from "../lib/tts-py-worker.mjs";
import {
  isValid7z, isValidBz2, readHeadSync, checkExtractedFiles, checkDiskSpace, assertPartsInOrder, dirsComplete,
} from "../lib/tts-archive-checks.mjs";
import { createDownloader } from "../lib/tts-download.mjs";
import { createGiteeAssembler, createGitHubTarExtractor } from "../lib/tts-assemble.mjs";
import { createResourceGate } from "../lib/tts-resource-gate.mjs";
import { createTtsPrepareHandler } from "../lib/tts-prepare-sse.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const router = Router();

// ── RAG: Cached pipeline for test/encode endpoints ────────

const _cachedPipes = new Map(); // modelKey → pipeline
const _pipeLoading = new Map(); // modelKey → 加载中的 promise（单飞锁）
const MAX_CACHED_PIPES = 3;

async function getEncodePipeline(engine) {
  const modelKey = resolveModelKey(engine);
  if (_cachedPipes.has(modelKey)) {
    // 移到末尾（最近使用）
    const val = _cachedPipes.get(modelKey);
    _cachedPipes.delete(modelKey);
    _cachedPipes.set(modelKey, val);
    return val;
  }
  // 单飞锁：并发未命中（多设备同时首次查询/客户端重试）共享同一次模型加载。
  // 无锁时每个请求各自实例化完整 ONNX pipeline（26-120MB/个），一波冷启动
  // 就能把内存推到 GB 级甚至 OOM 崩进程。
  const loading = _pipeLoading.get(modelKey);
  if (loading) return loading;
  const p = (async () => {
    const { pipeline, env } = await import("@huggingface/transformers");
    env.allowRemoteModels = true;
    env.cacheDir = dataPath("models-cache");
    // 依次尝试镜像源：磁盘缓存（cacheDir）未命中时 → 配置/环境变量 → hf-mirror → HuggingFace
    let lastErr = null;
    for (const host of getMirrorHosts()) {
      env.remoteHost = host;
      try {
        const pipe = await pipeline("feature-extraction", modelKey, { dtype: "q8" });
        _cachedPipes.set(modelKey, pipe);
        // LRU 淘汰：超过上限时移除最久未使用的
        while (_cachedPipes.size > MAX_CACHED_PIPES) {
          const oldest = _cachedPipes.keys().next().value;
          if (oldest) _cachedPipes.delete(oldest);
        }
        return pipe;
      } catch (e) {
        lastErr = e;
        console.warn(`[rag] 从 ${host} 加载模型失败，尝试下一镜像: ${e.message}`);
      }
    }
    throw lastErr || new Error("模型加载失败：所有镜像均不可用");
  })();
  _pipeLoading.set(modelKey, p);
  try {
    return await p;
  } finally {
    _pipeLoading.delete(modelKey);
  }
}

// ── RAG: Quick test endpoint ──────────────────────────────

router.get("/test", rateLimit(5), async (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const engine = req.query.engine || "Xenova/bge-small-zh-v1.5";
    const t0 = Date.now();
    const pipe = await getEncodePipeline(engine);
    const result = await pipe(["测试文本"], { pooling: "mean", normalize: true });
    const arr = await result.tolist();
    res.json({ ok: true, dim: arr[0]?.length, time: Date.now() - t0, engine });
  } catch (e) {
    console.error("[rag] test error:", e);
    res.status(500).json({ error: "测试失败" });
  }
});

// ── RAG Index API ──────────────────────────────────────────

// GET /api/rag/tts/status — 检查 TTS 资源是否就绪
// ⚠️ 必须声明在 /:novelId/status 通配路由之前：
// 否则 /api/rag/tts/status 会被 /:novelId/status（novelId="tts"）匹配，
// 触发 authNovel 校验返回 401，导致前端预加载永远拿不到状态。
// （实际定义在下方 tts 资源区，含服务端推理可用性）

// POST /api/rag/encode — encode query text (single small batch, max 20 texts)
router.post("/encode", rateLimit(30), async (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const { texts, engine } = req.body;
    if (!texts?.length) return res.status(400).json({ error: "texts required" });
    if (texts.length > 20) return res.status(400).json({ error: "单次最多编码 20 条文本" });
    if (texts.some((t) => typeof t !== "string" || t.length > 10000)) {
      return res.status(400).json({ error: "文本过长或格式错误" });
    }
    // 同 /build：白名单外引擎不能静默换成默认模型编码，否则查询向量与库内
    // 向量来自两个模型空间，相似度结果看似正常实则全错（round 2 R-29）
    const requestedEngine = engine || "Xenova/bge-small-zh-v1.5";
    if (!isAllowedEngine(requestedEngine)) {
      return res.status(400).json({ error: "不支持的嵌入引擎", engine: requestedEngine, allowed: allowedEngineList() });
    }
    const pipe = await getEncodePipeline(requestedEngine);
    const result = await pipe(texts, { pooling: "mean", normalize: true });
    const vectors = await result.tolist();
    res.json({ vectors, engine: requestedEngine, modelKey: resolveModelKey(requestedEngine) });
  } catch (e) {
    console.error("[rag] encode error:", e);
    res.status(500).json({ error: "编码失败" });
  }
});

// GET /api/rag/statuses?ids=a,b,c&engine=bge-small-zh
router.get("/statuses", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const ids = (req.query.ids || "").split(",").filter(Boolean).slice(0, 100);
    const engine = req.query.engine || "Xenova/bge-small-zh-v1.5";
    res.json(getStatuses(ids, engine));
  } catch (e) {
    console.error("[rag] statuses error:", e);
    res.status(500).json({ error: "查询失败" });
  }
});

// GET /api/rag/statuses/all?ids=a,b,c — all engines' statuses
router.get("/statuses/all", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const ids = (req.query.ids || "").split(",").filter(Boolean).slice(0, 100);
    res.json(getAllStatuses(ids));
  } catch (e) {
    console.error("[rag] all statuses error:", e);
    res.status(500).json({ error: "查询失败" });
  }
});

// ⚠️ TTS 路由必须声明在 /:novelId/status 通配路由之前：
// 否则 /api/rag/tts/status 会被 /:novelId/status（novelId="tts"）匹配，
// 触发 authNovel 校验返回 401，导致前端拿不到状态。

// GET /api/rag/tts/status — 检查 TTS 资源是否就绪（含服务端推理可用性）
router.get("/tts/status", async (req, res) => {
  const wasmExists = fs.existsSync(path.join(TTS_WASM_CACHE, "sherpa-onnx-wasm-main-tts.wasm"));
  // R6G-03：modelReady 同样按**齐套**说（只摸 model.onnx 的旧形状会把" voices/lexicon/dict
  // 缺一个"的残缺缓存说成 ready——与 serverInference 的齐套判定同源）
  // 2026-12-01 起还要求**版本标记**对得上（v1.0 与 v1.1 文件名全同，光看齐套会把旧缓存当新的）
  const modelReady = modelCacheComplete();
  // 服务端推理可用性（不触发下载，仅探测）；探测失败按"不支持"上报
  const serverInference = await checkServerInferenceReady()
    .catch((e) => ({ supported: false, ready: false, reason: e.message }));
  res.json({
    wasmReady: wasmExists,
    modelReady,
    vocoderReady: true,
    serverInference,
  });
});

// POST /api/rag/tts/synthesize — 服务端推理生成音频（WAV）
router.post("/tts/synthesize", requireAuth, rateLimit(60), async (req, res) => {
  try {
    const { sid, speed } = req.body || {};
    const rawText = (req.body && typeof req.body.text === "string") ? req.body.text : "";
    const text = cleanTtsText(rawText);
    if (!text || text.length === 0) {
      return res.status(400).json({ error: "text required" });
    }
    // R6G-06（2026-10-26 实测定案）：本机 RTF≈0.87（283.5s 跑 327.2s 音频），180s 预算
    // 最坏情况 ≈ 200s 音频 ≈ 870 字；旧上限（两倍于 900）全量实测 412s，必超时且独占串行队列
    // 把后面的请求连环拖死。callback 中断实测不可用（tts-worker.py 顶部注释），压上限
    // 是唯一稳妥腿：900 字给最坏情况留出余量。客户端分发本来就是按句/段，切细即可。
    if (text.length > 900) return res.status(400).json({ error: "单次最多 900 字（过长会占死推理队列），请分句朗读" });
    // 队列上限：防止大量前端同时朗读导致排队无限堆积
    if (pyWorker.isQueueFull()) {
      return res.status(503).json({ error: "服务器推理繁忙，请稍后再试" });
    }
    const s = Math.max(0.4, Math.min(3.5, Number(speed) || 1.0));
    // R6G-05：只夹下界、不再夹 102 上界——本模型 numSpeakers=53，旧夹取把 53~102
    // 的越界请求原样放进推理进程（行为未实测）。上界由 Node 侧 numSpeakers 闸与
    // Python 端校验按模型自报值收口，这里夹了反而把真错误伪装成"换了个音色"。
    const sidRaw = Number(sid);
    const voiceId = Number.isInteger(sidRaw) && sidRaw >= 0 ? sidRaw : 45;

    // 客户端断开（关页面/停止朗读/网络断）就把这条请求出队：否则 Python 仍会
    // 跑满最长 180s，把音频交给一个已经不存在的响应，还占着队列位。
    // ⚠️ 监听 res 而不是 req——Node 在"请求体读完"时就会 emit req 的 close，
    // 用 req 会把每一个正常请求刚进来就判定为断开、立刻出队。
    const pyRef = {};
    const onClientGone = () => {
      if (res.writableEnded) return;
      pyWorker.abortQueued(pyRef.id);
    };
    res.on("close", onClientGone);
    try {
      const result = await pyWorker.generate(text, voiceId, s, req.username, pyRef, req.body?.role === "warm" ? "warm" : "play");
      const wavBuf = Buffer.from(result.wavBase64, "base64");
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Length", wavBuf.length);
      res.setHeader("Cache-Control", "no-cache");
      res.send(wavBuf);
    } finally {
      res.removeListener("close", onClientGone);
    }
  } catch (e) {
    console.error("[tts-py] synthesize error:", e.message);
    if (!res.writableEnded) res.status(500).json({ error: "服务端推理失败: " + e.message });
  }
});

// POST /api/rag/tts/debug — 回显服务端实际收到的文本（验收/定位编码问题）
// 若客户端发的是正常中文，但此处 repr 显示 \uFFFD 或错位汉字（如 GBK 解码
// 的 UTF-8 字节），即可确认编码链路损坏（乱读根因）；否则问题在前端发送方。
router.post("/tts/debug", requireAuth, (req, res) => {
  try {
    const rawText = (req.body && typeof req.body.text === "string") ? req.body.text : "";
    const cleaned = cleanTtsText(rawText);
    // 逐字符码点序列（\uXXXX），肉眼可辨乱码来源
    const codePoints = Array.from(rawText).map((ch) => {
      const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      return `U+${cp}`;
    });
    res.json({
      ok: true,
      received: rawText,
      receivedRepr: JSON.stringify(rawText),
      codePoints,
      afterClean: cleaned,
      afterCleanRepr: JSON.stringify(cleaned),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/rag/tts/cancel — 取消当前用户所有排队中的服务端推理请求
// 前端停止朗读时调用，立即释放队列位置（其他用户无需等待作废请求生成完）。
router.post("/tts/cancel", requireAuth, (req, res) => {
  try {
    const cancelled = pyWorker.cancelForUser(req.username, req.body?.role === "play" ? "play" : "all");
    res.json({ cancelled });
  } catch (e) {
    res.status(500).json({ error: "取消失败: " + e.message });
  }
});

// GET /api/rag/:novelId/status?engine=bge-small-zh
router.get("/:novelId/status", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const engine = req.query.engine || "Xenova/bge-small-zh-v1.5";
    const progress = getProgress(req.params.novelId, engine);
    res.json(progress);
  } catch (e) {
    console.error("[rag] status error:", e);
    res.status(500).json({ error: "查询失败" });
  }
});

// POST /api/rag/:novelId/build — trigger async build
router.post("/:novelId/build", rateLimit(5), (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const engine = req.body?.engine || "Xenova/bge-small-zh-v1.5";
    // 白名单外的引擎过去会被 resolveModelKey 静默换成默认模型建库，而客户端仍按
    // 自己那个引擎编码查询——两个模型空间的向量混算，只要维度相同就"看起来正常"
    // 而相似度彻底失真（round 2 R-29）。现在直接拒绝，让客户端走本地编码降级。
    if (!isAllowedEngine(engine)) {
      return res.status(400).json({ error: "不支持的嵌入引擎", engine, allowed: allowedEngineList() });
    }
    const result = buildIndex(req.params.novelId, engine);
    res.json({ ...result, engine, modelKey: resolveModelKey(engine) });
  } catch (e) {
    console.error("[rag] build error:", e);
    res.status(500).json({ error: "构建失败" });
  }
});

// GET /api/rag/:novelId/index?engine=bge-small-zh — download built index (binary)
router.get("/:novelId/index", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const engine = req.query.engine || "Xenova/bge-small-zh-v1.5";
    const data = getIndexData(req.params.novelId, engine);
    if (!data) return res.status(404).json({ error: "索引未构建" });

    // 返回二进制格式：chunks JSON + vectors ArrayBuffer
    const chunksBuf = Buffer.from(data.chunks_json, "utf-8");
    const headerBuf = Buffer.alloc(12);
    headerBuf.writeUInt32LE(chunksBuf.length, 0);   // chunks JSON 长度
    headerBuf.writeUInt32LE(data.dim, 4);            // 向量维度
    headerBuf.writeUInt32LE(data.chunk_count, 8);    // chunk 数量

    // 合并为单个二进制响应
    const binary = Buffer.concat([headerBuf, chunksBuf, data.vectors_blob]);

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", binary.length);
    res.send(binary);
  } catch (e) {
    console.error("[rag] get index error:", e);
    res.status(500).json({ error: "获取索引失败" });
  }
});

// ── Model Proxy ────────────────────────────────────────────
// Proxies model file requests to HuggingFace mirror (bypasses browser CORS)

const MODEL_CACHE_DIR = dataPath("models-cache");

/**
 * 获取按优先级排列的镜像源列表（磁盘缓存命中后按此顺序回源下载）：
 * 1. 管理界面配置的 mirrorHost（rag-config.json，用户显式选择，最高优先）
 * 2. 环境变量 HF_MIRROR
 * 3. 默认国内镜像 hf-mirror.com
 * 4. HuggingFace 官方（最后兜底）
 */
function getMirrorHosts() {
  return resolveMirrorHosts({
    configPath: dataPath("rag-config.json"),
    envHost: process.env.HF_MIRROR,
  });
}

/**
 * 模型回源的两道时间闸（#354 乙）：看的是**「多久没收到字节」**，不是「总共跑了多久」。
 *
 * 旧形状是每只镜像各挂 `AbortSignal.timeout(120_000)`，响应头等＋正文整段都算在这 2 分钟里，
 * 而拿回来的字节还整只堆进内存（`Buffer.from(await response.arrayBuffer())`，没有 Range、没有续传）。
 * 10-12 深夜在这台实测：v4 裸速 ≈182KB/s ⇒ 那只 22.9MB 的 onnx 单下要 **128.5 秒**，
 * **已经越过那道闸**——于是每次都是产品在最后一秒自己掐死自己，换下一只镜像又从零开始，
 * 症状就是「点构建 → 一直转不到 BGE 就绪」，换网络之前重试没有用（R-C1 那两回 2.6m／4.3m 才绿，
 * 说明这条判据一直贴着上限在抖）。
 *
 * 现在的形状：空闲 30 秒才掐（收到一块就重置；等不到响应头那一形也算空闲），外加 **10 分钟总长硬顶**
 * （挡"对端一滴一滴喂、永远不触发空闲"那种，**全局**——不是每只镜像各一份；#363 审查把这条从
 * "每镜像各一份"改成全局，502 那句才与事实相符）。两个数都能用 env 改小，`probe:model` 就靠这一格
 * 把台架跑在几秒内，而不是真等 120 秒。
 * 固有代价（两条都在 README 那条限制里写满）：一只死透的镜像现在要让位 30 秒（旧的是 120 秒，
 * 那一头其实更糟）；一趟彻底不下东西的连接最长占 10 分钟才回 502（旧的是 2 分钟 × 镜像数）。
 * 客户端中途走了（关页面／换书）会当场掐掉这一发（`res.on("close")`），不把连接留到撞顶。
 */
const MODEL_DOWNLOAD_IDLE_MS = Number(process.env.ANR_MODEL_DOWNLOAD_IDLE_MS) || 30_000;
const MODEL_DOWNLOAD_MAX_MS = Number(process.env.ANR_MODEL_DOWNLOAD_MAX_MS) || 600_000;
// 与 TTS 那两只大资源共用同一只手（背压、空闲看门狗、失败即删残缺文件都在那边量过）；
// 这只下载器**不带**旧代码那句 `User-Agent: ai-novel-reader`——10-13 凌晨实测那两个站在没有 UA 时
// 照样回 200（`hf-mirror.com/.../config.json` 2.1 秒），所以不再为它另开一条下载腿。
const modelDownloader = createDownloader({
  tag: "[model-proxy]",
  headerTimeoutMs: MODEL_DOWNLOAD_IDLE_MS,
  stallMs: MODEL_DOWNLOAD_IDLE_MS,
  // 单发的总长顶（下载器自己那道）套同一个数：外面 `deadline` 管的是**整趟跨镜像**的预算，
  // 每一发只用它的剩余（`remainMs`），所以这一道在正常情况下不会先响——它管的是"外部那把闸
  // 被人摘掉时，这一发仍然有个顶"。
  totalMs: MODEL_DOWNLOAD_MAX_MS,
});

/** 交给浏览器的 Content-Type：磁盘命中与刚下完那两腿共用同一张表（以前两腿各一套，同一只文件两次响应头不一样） */
function modelContentType(subPath) {
  const ext = path.extname(subPath);
  return ext === ".json" ? "application/json"
    : ext === ".onnx" ? "application/octet-stream"
    : ext === ".txt" || ext === ".proto" ? "text/plain"
    : "application/octet-stream";
}

/** 502 那句里的时间数：不足一分钟就说秒（拿分钟除 3 秒的 env 会拼出「最长等 0 分钟」那种梦话） */
function gateMs(ms) {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`;
}

// GET /api/rag/model-proxy/{*path} — proxy model file from mirror
// 白名单与缓存路径判据在 server/lib/model-paths.mjs（有用例钉着，见那边注释）

// ⚠ 限流阈值 60/分钟（原 10）：2026-12-01 升 transformers.js v4 后实测——
//   v4 加载一只模型要探测的文件比 v2 多（config / tokenizer / tokenizer_config /
//   special_tokens_map / onnx…），R-C2 那一分钟里浏览器发了 14 发到本路由
//   （bge-base 7 + bge-small 7），旧阈值 10 让第 11 发起全回 429 ⇒
//   downloadModel() 抛错 ⇒ 模型门打不开 ⇒ 一发 POST /build 都发不出去。
//   这些请求几乎全是本地 cache hit，且白名单 + 路径越界校验在 model-paths.mjs 钉着，
//   局域网自用场景下抬阈值风险可控。判据：src/lib/__tests__/model-proxy-rate-limit.test.ts
router.get("/model-proxy/{*path}", rateLimit(60), async (req, res) => {
  console.log(`[model-proxy] 请求: ${req.originalUrl}`);
  try {
    // Express 5 + path-to-regexp v8: {*path} returns an array of segments
    const subPath = Array.isArray(req.params.path) ? req.params.path.join("/") : req.params.path;
    if (!isAllowedModelPath(subPath)) {
      return res.status(400).json({ error: "invalid model path" });
    }

    // Check local cache first (use normalized path for Transformers.js compatibility)
    // 防路径穿越：解析后仍在缓存目录内才继续，越界一律 400
    const cachePath = resolveModelCachePath({ modelDir: MODEL_CACHE_DIR, subPath });
    if (cachePath === null) {
      return res.status(400).json({ error: "invalid path" });
    }
    if (fs.existsSync(cachePath)) {
      console.log(`[model-proxy] cache hit: ${toCachePath(subPath)}`);
      // 从磁盘**流着交**出去，不再 readFileSync 整只进内存（那只 onnx 是 22.9MB，
      // 几台设备同时开机就是几份；这一腿与回源那一腿同一条病，#354 乙一起收）
      res.setHeader("Content-Type", modelContentType(subPath));
      res.setHeader("Content-Length", String(fs.statSync(cachePath).size));
      // 不设 Access-Control-Allow-Origin：交给 index.js 的 cors() 白名单统一决定，
      // 手写 "*" 会覆盖白名单且与 credentials:true 互斥
      res.setHeader("Cache-Control", "no-cache");
      try {
        await pipeline(fs.createReadStream(cachePath), res);
      } catch (e) {
        console.warn(`[model-proxy] 交付中断（客户端走了；缓存那一份完好）: ${e?.message ?? e}`);
      }
      return;
    }

    // 依次尝试镜像源下载：磁盘缓存未命中 → 配置/环境变量 → hf-mirror → HuggingFace
    let lastError = null;
    // #363 审查（D）：这一刀是**全局**的——先前后那只 `setTimeout` 建在循环里＝**每只镜像各一份**，
    // 而清单至少有 4 只（配置那只／env 那只／hf-mirror／huggingface）⇒ 最坏 4×硬顶，
    // 而 502 那句写的是「一趟最长等 X」。这里先把 deadline 算出来，每只镜像只用**剩余**那点时间。
    const deadline = Date.now() + MODEL_DOWNLOAD_MAX_MS;
    /**
     * 客户端中途走了（关页面／换书／掐网）**不是镜像的锅**（2026-12-01 换 bge-base 时量出来的）。
     *
     * 老行为：`onClientGone` 只是 `cap.abort()`，于是 `modelDownloader` 抛 AbortError → 落进
     * 「这一发没成，尝试下一镜像」的 catch → 代理接着去试 `huggingface.co` 直连（慢、证书还常被拦），
     * 白占带宽、还会把"下一发该先试谁"的现场搅乱。
     * 现在用这枚标记把两条路分开：客户端走了就**直接收工**，不换源、不算镜像失败。
     */
    let clientGone = false;
    for (const mirrorHost of getMirrorHosts()) {
      const remainMs = deadline - Date.now();
      if (remainMs <= 0) {
        lastError = lastError ?? "总长上限已到";
        console.warn(`[model-proxy] 总长上限已到（${MODEL_DOWNLOAD_MAX_MS / 1000}s），不再试下一镜像`);
        break;
      }
      const targetUrl = `${mirrorHost}${subPath}`;
      const dir = path.dirname(cachePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // tmp 名带随机后缀：并发下载同一文件时固定 tmp 名会交叉写
      const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const cap = new AbortController();
      // 总长那一刀要留一行日志：502 的 `detail` 只剩"This operation was aborted"那种话，
      // 没人看得懂是撞了顶还是被对端拖着——现场那行得说清是哪一道闸动的手
      const capTimer = setTimeout(() => {
        console.warn(`[model-proxy] 撞上总长上限 ${MODEL_DOWNLOAD_MAX_MS / 1000}s，掐掉这一发: ${targetUrl}`);
        cap.abort();
      }, remainMs);
      // #363 审查（C）：客户端走了（关页面／换书／掐网）就掐掉这一发——以前没有这只手，
      // 后端会替一个没人等的响应把镜像连接与带宽占住（最长撞到上面那道硬顶）。
      // 与 TTS 那条腿同一个写法与同一条教训：**监听 res 不监听 req**——Node 在"请求体读完"时
      // 就 emit req 的 close，用 req 会把每一个正常请求刚进来就当成断开。
      const onClientGone = () => {
        if (res.writableEnded) return;
        console.warn(`[model-proxy] 客户端走了，掐掉这一发: ${targetUrl}`);
        clientGone = true;
        cap.abort();
      };
      res.on("close", onClientGone);
      let committed = true;
      try {
        // `minSize` 给 1 不给 1024：这一族里 700 字节的 config.json 与 22.9MB 的 onnx 走同一只手，
        // 那个体积下限是 TTS 那只 zip 的事，套到这里会当场误杀小文件
        await modelDownloader(targetUrl, tmpPath, 1, undefined, { signal: cap.signal });
        try {
          fs.renameSync(tmpPath, cachePath);
        } catch (e) {
          // 另一发正在把 cachePath 那一份往外交时，Windows 上 rename 到被占用的目标会失败。
          // 字节已经收全，所以这一发照常交付（从自己的 tmp 读），只是这一份没进缓存、下一发还得下一遍。
          committed = false;
          console.warn(`[model-proxy] 缓存落位失败（这一发照样交，下一发可能重下一遍）: ${e?.message ?? e}`);
        }
      } catch (e) {
        if (clientGone) {
          // 客户端走了：这一发到此为止。**不试下一个镜像**（换了也送不出去，只是白下载）。
          try { fs.unlinkSync(tmpPath); } catch { /* 下载器已删或没建出来 */ }
          console.warn(`[model-proxy] 客户端已走，收工（不换源）: ${mirrorHost}`);
          return;
        }
        lastError = `${mirrorHost}: ${e?.message ?? e}`;
        console.warn(`[model-proxy] ${mirrorHost} 这一发没成，尝试下一镜像: ${e?.message ?? e}`);
        try { fs.unlinkSync(tmpPath); } catch { /* 下载器已经删掉了，或压根没建出来 */ }
        continue;
      } finally {
        clearTimeout(capTimer);
        res.removeListener("close", onClientGone);
      }

      // 落住了才交给浏览器：客户端拿到的永远是整份（半途断流时那一发根本不会走到这一步），
      // 与旧的"先 send 再异步写盘"比，少了"200 交出去而缓存里躺着半截文件"那一形
      const servedPath = committed ? cachePath : tmpPath;
      const size = fs.statSync(servedPath).size;
      res.setHeader("Content-Type", modelContentType(subPath));
      res.setHeader("Content-Length", String(size));
      // Access-Control-Allow-Origin 由 index.js 的 cors() 白名单负责，此处不覆盖
      res.setHeader("Cache-Control", "no-cache");
      try {
        await pipeline(fs.createReadStream(servedPath), res);
        console.log(committed
          ? `[model-proxy] cached: ${toCachePath(subPath)} (${(size / 1024 / 1024).toFixed(1)} MB)`
          : `[model-proxy] 交付 ${(size / 1024 / 1024).toFixed(1)} MB（缓存那份没落位，下次还得下一遍）`);
      } catch (e) {
        console.warn(`[model-proxy] 交付中断（客户端走了；缓存那一份完好）: ${e?.message ?? e}`);
      }
      if (!committed) { try { fs.unlinkSync(tmpPath); } catch { /* 自己那只读流还没关 */ } }
      return;
    }
    console.error(`[model-proxy] 所有镜像均失败: ${lastError}`);
    // 话术（#354 丙）：这句以前原样把 `fetch failed` 甩给用户看，而那三个字谁也不知道下一步做什么。
    // 原始证据不丢——挪进 `detail`，日志与管理页读它；`error` 只说"哪种不通＋再点一次会怎样"。
    // 那两个时间数从闸门常量拼出来，不写死：乙之后闸变成"多久没收到字节"，硬编码的旧那句
    // （"慢网下一只模型要两分钟以上"）会把人往错的方向支——现在慢本身不是理由，停手才是。
    return res.status(502).json({
      error: `模型没下载下来：这台后端连不上那几个下载站，或连上了却下不动（${gateMs(MODEL_DOWNLOAD_IDLE_MS)}收不到字节就换下一站，一趟最长等 ${gateMs(MODEL_DOWNLOAD_MAX_MS)}）。再点一次「构建」会重试；一直不通就换个网络，或在管理页面把镜像地址换成能通的站。`,
      detail: lastError,
    });
  } catch (e) {
    console.error("[model-proxy] error:", e);
    res.status(500).json({ error: "代理请求失败" });
  }
});

// ── TTS 资源代理 ──────────────────────────────────────────
// 优先从 Gitee 下载（国内快），备选 GitHub
// Gitee: 7z 分卷格式，需要 7z 解压
// GitHub: tar.bz2 格式，需要 tar 解压
// 下载后自动解压到服务器缓存，后续请求直接从缓存读取

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TTS_CACHE_DIR = dataPath("tts-cache");
const TTS_WASM_CACHE = path.join(TTS_CACHE_DIR, "wasm");
const TTS_MODEL_CACHE = path.join(TTS_CACHE_DIR, "model");
const TTS_TEMP_DIR = dataPath("tts-temp");

// 这个目录只是下载/解压的中转区，进程被强杀后里面全是半成品（模型包一次可达数百 MB，
// 实测本机就留着一个上次的 -extract 目录）。启动时清空一次，避免只增不减地吃磁盘。
try {
  if (fs.existsSync(TTS_TEMP_DIR)) {
    let removed = 0;
    for (const name of fs.readdirSync(TTS_TEMP_DIR)) {
      try { fs.rmSync(path.join(TTS_TEMP_DIR, name), { recursive: true, force: true }); removed++; } catch { /* 被占用，下次启动再清 */ }
    }
    if (removed) console.log(`[tts-proxy] 已清理中转目录 tts-temp（${removed} 项残留）`);
  }
} catch (e) {
  console.warn("[tts-proxy] 清理 tts-temp 失败:", e.message);
}

// ── 下载源配置 ──
// 方案4: 分离式标准部署 — 通用 WASM 运行时 + 独立模型文件
// `TTS_RELEASE_TAG` 只跟 **Gitee 上我们自建的那份资产**绑（现在是 WASM 运行时那一卷）；
// 模型包已切到 GitHub 官方 tts-models 源，不再走这个 tag。
const TTS_RELEASE_TAG = "Kokoro_fp32_v1.0";
// 分离式标准部署：WASM 运行时（精简 data 含 espeak-ng-data）+ 独立模型文件
// WASM 运行时文件名（我们自己精简重打包后传到 Gitee 的实际名称）
// 2026-12-01：GitHub 官方**没有** 1.13.6 的 kokoro wasm 产物（1.13.6 只发了 asr/vad），
// 只有 1.13.8 那个 331MB 大包；原 1.13.6 包是自制的、随 Gitee 一起丢了 ⇒ 现在按 1.13.8 重做：
// 从官方大包里只留 espeak-ng-data（`.data` 362.7MB → 17.16MB），模型仍走独立下载。
const WASM_ARCHIVE_NAME = "sherpa-onnx-wasm-simd-1.13.8-kokoro-slim";
// 模型文件（Kokoro multi-lang **v1.1** fp32：103 个说话人，中文 100 个）
// ⚠️ 必须用 fp32 包：v1.0 int8 模型（model.int8.onnx）在 1.13.6 wasm 上
// 生成全 NaN 音频（听不到声音，已用 Node 探针复现）。v1.1 同样只用 fp32。
// 下载顺序：Gitee 分卷（国内快；v1.1 分卷尚未上传，见 GITEE_MODEL_PARTS）→ GitHub 官方 tts-models + 镜像（后备）
const MODEL_ARCHIVE_NAME = "kokoro-multi-lang-v1_1";

// Gitee（优先国内源；WASM 引擎 + 模型分卷均放这里）
const GITEE_BASE = `https://gitee.com/kunji777/ai-novel-reader-v3/releases/download/${TTS_RELEASE_TAG}`;
const GITEE_WASM_PARTS = [`${WASM_ARCHIVE_NAME}.7z`];
/**
 * WASM 的**第二来源**（2026-12-01 制作人拍：「镜像不能保证一直连接成功」）。
 *
 * 为什么必须有：WASM 这一格原来**只有 Gitee 一个源**（`githubUrl` 传的是 `null`），
 * 而 Gitee 当天已经整个仓 404 过一次 —— 那一次就等于"TTS 彻底装不了"。
 * 模型那一格早就是"Gitee → GitHub+镜像"两条腿，WASM 现在补齐：
 *   ① Gitee 的 `-kokoro-slim.7z`（8.67MB）
 *   ② 我们自己在 GitHub 挂的 tar.bz2（10.2MB，内容同一份；tar 里带一层同名目录，
 *      符合 `lib/tts-assemble.mjs` 的 GitHub tar 解包约定）
 * 两份都是"只含 espeak-ng-data 的精简包"，不碰官方那个 331MB 大包（那是最后手段，不用）。
 */
const GITHUB_WASM_URL =
  "https://github.com/AscendJK/ai-novel-reader-v3/releases/download/tts-wasm-1.13.8/sherpa-onnx-wasm-simd-1.13.8-kokoro-slim.tar.bz2";
// 模型：GitHub 官方 tts-models release（fp32 v1.1，348MB 压缩 / 372MB 解开）
const GITHUB_MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2";
// GitHub 加速镜像（国内直连 GitHub 下载大文件不稳/慢，依次尝试）
const GITHUB_MIRRORS = [
  "https://gh-proxy.com/",
  "https://gh.llkk.cc/",
];
// Gitee 模型分卷（v1.1 fp32 切成 4 卷，2026-12-01 上传；国内直连也快）
// ⚠️ 内容必须是**v1.1 fp32**：v1.0 int8 在这套 wasm 上生成全 NaN 无声，v1.1 同样不冒这个险。
// 归档里带一层同名目录 `kokoro-multi-lang-v1_1/`（解包侧会剥掉这层再复制）。
// 拼卷顺序就是数组顺序；任何一卷缺失/顺序错都会在"验文件头 → 解压"那步炸，不会静默装半套。
const GITEE_MODEL_PARTS = [
  "kokoro-multi-lang-v1_1.7z.001",
  "kokoro-multi-lang-v1_1.7z.002",
  "kokoro-multi-lang-v1_1.7z.003",
  "kokoro-multi-lang-v1_1.7z.004",
];

/** 校验文件名安全（防路径穿越） */
function sanitizeFilename(filename) {
  if (!filename || typeof filename !== "string") return null;
  if (filename.includes("..") || filename.includes("/") || filename.includes("\\")) return null;
  if (filename.length > 255) return null;
  return filename;
}

function getTtsContentType(filename) {
  if (filename.endsWith(".wasm")) return "application/wasm";
  if (filename.endsWith(".js")) return "application/javascript";
  if (filename.endsWith(".mjs")) return "application/javascript";
  if (filename.endsWith(".data")) return "application/octet-stream";
  if (filename.endsWith(".onnx")) return "application/octet-stream";
  if (filename.endsWith(".txt")) return "text/plain";
  if (filename.endsWith(".lexicon")) return "text/plain";
  return "application/octet-stream";
}

// ── 压缩包校验（判据在 lib/tts-archive-checks.mjs，那边有用例）──

// ── 解压后文件校验 ────────────────────────────────────────

// ── 文件清单 ──
// WASM 引擎必须包含的文件及最小大小（精简包：无内嵌模型，data 只含 espeak-ng-data）
const WASM_REQUIRED_FILES = {
  "sherpa-onnx-wasm-main-tts.wasm": 1024 * 1024,  // 至少 1MB
  "sherpa-onnx-wasm-main-tts.js": 1024,            // 至少 1KB
  "sherpa-onnx-tts.js": 1024,
  "sherpa-onnx-wasm-main-tts.data": 1024 * 1024,   // espeak-ng-data 精简包（至少 1MB）
};

// 模型必须包含的文件及最小大小（Kokoro multi-lang **v1.1** fp32，103 说话人）
// 注意：v1.0/v1.1 的文件名完全一样，所以"光靠这份清单"分不出新旧——版本标记见 MODEL_VERSION_FILE
const MODEL_REQUIRED_FILES = {
  "model.onnx": 1024 * 1024,       // 至少 1MB（fp32 310MB）
  "voices.bin": 1024 * 1024,        // 至少 1MB
  "tokens.txt": 100,                 // 至少 100 字节
  "lexicon-us-en.txt": 1024 * 1024,  // 至少 1MB
  "lexicon-zh.txt": 1024 * 1024,     // 至少 1MB
  "date-zh.fst": 1024,              // 中文日期规则 FST
  "number-zh.fst": 1024,            // 中文数字规则 FST
  "phone-zh.fst": 1024,             // 中文音素规则 FST
  // jieba 分词 dict（Kokoro dictDir 需要全部文件，含 pos_dict 子目录）
  "dict/jieba.dict.utf8": 1024 * 1024,
  "dict/hmm_model.utf8": 1024 * 256,
  "dict/idf.utf8": 1024 * 512,
  "dict/user.dict.utf8": 1024 * 128,
  "dict/stop_words.utf8": 1024,
  "dict/pos_dict/char_state_tab.utf8": 1024 * 128,
  "dict/pos_dict/prob_emit.utf8": 1024 * 512,
  "dict/pos_dict/prob_start.utf8": 1024,
  "dict/pos_dict/prob_trans.utf8": 1024 * 32,
};

/**
 * 校验解压后的文件完整性（判定在 lib，IO 留在这里）
 * @param {string} dir - 目标目录
 * @param {Object} requiredFiles - { 文件名: 最小字节数 }
 */
function validateExtractedFiles(dir, requiredFiles) {
  return checkExtractedFiles(requiredFiles, (filename) => {
    const filePath = path.join(dir, filename);
    if (!fs.existsSync(filePath)) return null;
    return fs.statSync(filePath).size;
  });
}

// ── 下载和解压 ────────────────────────────────────────────

/**
 * 从 URL 下载文件（流式写入磁盘，带超时、大小校验、进度回调）
 * 实现连同"响应头超时 + 响应体空闲看门狗 + 失败删残缺文件 + 单发总长硬顶"这套判据都在
 * lib/tts-download.mjs——那里用假上游和真 socket 两头都锁过。
 *
 * 这一腿以前**没有**总长顶（model-proxy 那条有）：响应头一到手 header 超时就被清，此后只剩
 * "60 秒没新字节"这道相对闸，对端每 59 秒滴一块字节就永远不触发它。而这一腿的 promise 是
 * 全服务器共享的（lib/tts-resource-gate.mjs 里的 `pending`），它不 settle ⇒ 每个点「启用」的人
 * 都跟着挂，`/tts/prepare` 的 SSE 一直转圈，除了重启后端没有出口（R3-18）。
 * 数按最大那一卷 ~80MB ÷ 这台实测到的跨境裸速 182KB/s ≈ 7.4 分钟留一倍余量取 15 分钟；
 * 固有代价：合法但更慢的一发会被掐掉重下（分卷各自计一次顶，拼卷那条流水的 finally 会删干净）。
 * env 可以把顶改小，台架不必真等一刻钟。
 */
const TTS_DOWNLOAD_MAX_MS = Number(process.env.ANR_TTS_DOWNLOAD_MAX_MS) || 900_000;
const downloadFile = createDownloader({ totalMs: TTS_DOWNLOAD_MAX_MS });

/**
 * 拼卷/解压流水的实现连同判据都在 lib/tts-assemble.mjs（假 fs 之外的下载器与外部命令
 * 就能把每条失败分支走一遍）。这里只把真实的 IO 边界接上去。
 */
const assembleFromGitee = createGiteeAssembler({
  fs,
  path,
  tempDir: TTS_TEMP_DIR,
  download: downloadFile,
  exec: execFileAsync,
  assertPartsInOrder,
  readHead: readHeadSync,
  isValidArchiveHead: isValid7z,
  validateExtracted: validateExtractedFiles,
});

const extractFromGitHubTar = createGitHubTarExtractor({
  fs,
  path,
  tempDir: TTS_TEMP_DIR,
  download: downloadFile,
  exec: execFileAsync,
  readHead: readHeadSync,
  isValidArchiveHead: isValidBz2,
  validateExtracted: validateExtractedFiles,
  log: (msg) => console.warn(`[tts-proxy] ${msg}`),
});

/**
 * 从 Gitee 下载 7z 分卷 → 拼接 → 校验 → 解压 → 校验解压结果
 * @param {Function} onProgress - 进度回调 (step, detail)
 */
function downloadFromGitee(partNames, archiveName, targetDir, requiredFiles, onProgress, { signal } = {}) {
  return assembleFromGitee({
    baseUrl: GITEE_BASE, partNames, archiveName, targetDir, requiredFiles, onProgress, signal,
  });
}

/**
 * 从 GitHub 下载 tar.bz2 → 校验 → 解压 → 校验解压结果
 */
function downloadFromGitHubTar(url, archiveName, targetDir, requiredFiles, onProgress, { signal } = {}) {
  return extractFromGitHubTar({
    url, mirrors: GITHUB_MIRRORS, archiveName, targetDir, requiredFiles, onProgress, signal,
  });
}

/**
 * 下载并解压资源（Gitee 优先，GitHub 备选，含完整校验）
 * @param {Function} onProgress - 进度回调 (step, detail)
 */
// R6G-07：守卫阈值按**流水峰值**估——4 分卷(~1.3GB)＋拼接产物(~330MB)＋解压目录(~640MB)
// ＋cpSync 目标(~640MB) 在 cleanup 之前短暂并存，峰值 ≈1.9GB。旧的 500MB 让守卫放行
// 之后死在解压/复制段的 ENOSPC，真因（磁盘满）被"7z 解压失败"盖住。
const MIN_DISK_SPACE_BYTES = 2200 * 1024 * 1024; // 2.2GB

/**
 * 下载前的磁盘余量守卫（判据在 lib，那边有用例）
 */
function assertDiskSpace(dir) {
  return checkDiskSpace({ dir, minBytes: MIN_DISK_SPACE_BYTES, fsImpl: fs });
}

async function downloadAndExtract(giteeParts, githubUrl, archiveName, targetDir, requiredFiles, onProgress, { signal, force = false } = {}) {
  // L1 fix: 强制重新下载时清除缓存
  if (force && fs.existsSync(targetDir)) {
    console.log(`[tts-proxy] 强制重新下载，清除缓存: ${targetDir}`);
    try { fs.rmSync(targetDir, { recursive: true }); } catch {}
  }

  // 检查缓存
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    try {
      onProgress?.("校验缓存", "检查已有文件");
      validateExtractedFiles(targetDir, requiredFiles);
      onProgress?.("完成", "缓存有效");
      return;
    } catch (e) {
      console.warn(`[tts-proxy] 缓存校验失败，重新下载: ${e.message}`);
      try { fs.rmSync(targetDir, { recursive: true }); } catch {}
    }
  }

  // 清理不完整的缓存
  if (fs.existsSync(targetDir)) {
    try { fs.rmSync(targetDir, { recursive: true }); } catch {}
  }

  // L1 fix: 检查磁盘空间
  assertDiskSpace(TTS_CACHE_DIR);

  let lastGiteeError = "（Gitee 腿没有配置分卷，根本没尝试）";
  // 优先 Gitee（仅当配置了分卷；模型包已切 GitHub 官方源，分卷为空时跳过）
  if (giteeParts && giteeParts.length > 0) {
    try {
      onProgress?.("开始下载", "尝试 Gitee（国内源）");
      await downloadFromGitee(giteeParts, archiveName, targetDir, requiredFiles, onProgress, { signal });
      onProgress?.("完成", "Gitee 下载成功");
      return;
    } catch (e) {
      if (signal?.aborted) throw e;
      lastGiteeError = e instanceof Error ? e.message : String(e);
      console.warn(`[tts-proxy] Gitee 失败: ${lastGiteeError}，尝试 GitHub`);
      onProgress?.("Gitee 失败", e.message + "，切换 GitHub...");
      if (fs.existsSync(targetDir)) {
        try { fs.rmSync(targetDir, { recursive: true }); } catch {}
      }
    }
  }

  // 备选 GitHub（仅模型文件有 GitHub 可下载）
  if (githubUrl) {
    onProgress?.("开始下载", "尝试 GitHub（海外源）");
    await downloadFromGitHubTar(githubUrl, archiveName, targetDir, requiredFiles, onProgress, { signal });
    onProgress?.("完成", "GitHub 下载成功");
    return;
  }
  // R6G-10：兜底那一发不许吞真因——404/断网/7z 缺失/磁盘满是四件不同的事，
  // 用户只看到一句通用话会把人支去"检查 Release 文件"这条死路。
  throw new Error(`Gitee 下载失败，且无 GitHub 备选源（${giteeParts?.length ?? 0} 个分卷）。最后一次失败的原因：${lastGiteeError}。请按这个原因排查（Release 文件缺失/网络不通/7z 未安装/磁盘满各有各的解法）。`);
}

/**
 * 确保 WASM 文件已缓存。状态机（共享一趟下载 / 失败冷却 / force 不重叠）在
 * lib/tts-resource-gate.mjs——那里有用例，改坏了会有东西红。
 */
/**
 * 闸门用的"盘上到底齐不齐"探针。
 *
 * `validateExtractedFiles` 是**抛错**式（下载完那一次要的是"把错细节推给用户"），
 * 而闸门要的只是一个布尔值：不齐就重新下，不是把"解压后缺少文件: model.onnx"
 * 当成一次请求失败甩给点按钮的人。
 */
function cacheComplete(dir, requiredFiles) {
  try {
    validateExtractedFiles(dir, requiredFiles);
    return true;
  } catch {
    return false;
  }
}

/**
 * 模型目录的**版本标记**（2026-12-01 升 v1.1 时加的）。
 *
 * 为什么必须有：v1.0 与 v1.1 的**文件名一模一样**（model.onnx / voices.bin / lexicon / fst / dict 全同名），
 * 而 `cacheComplete` 只看"文件在不在、够不够大"——于是老用户缓存着 v1.0 也会被判成"齐套"，
 * **永远升不到 v1.1**（而且没有任何报错，只是声音一直是旧的）。
 * 所以解压成功后写一枚标记文件，齐套判定额外比它：不认识 ⇒ 按不完整处理 ⇒ 走重下。
 */
const MODEL_VERSION_FILE = ".model-version";

function writeModelVersionMarker(dir) {
  try {
    fs.writeFileSync(path.join(dir, MODEL_VERSION_FILE), MODEL_ARCHIVE_NAME, "utf8");
  } catch (e) {
    console.warn(`[tts-proxy] 版本标记写入失败（下次会再下一次模型）: ${e.message}`);
  }
}

function modelCacheComplete() {
  if (!cacheComplete(TTS_MODEL_CACHE, MODEL_REQUIRED_FILES)) return false;
  try {
    return fs.readFileSync(path.join(TTS_MODEL_CACHE, MODEL_VERSION_FILE), "utf8").trim() === MODEL_ARCHIVE_NAME;
  } catch {
    // 没有标记＝v1.1 之前留下的缓存（或手工塞进来的）⇒ 一律当不完整，重下一次
    return false;
  }
}

const wasmGate = createResourceGate({
  download: (onProgress, options) => downloadAndExtract(
    // 第二个参数是 GitHub 备选源（原来传 null ⇒ Gitee 一挂就彻底装不了）
    GITEE_WASM_PARTS, GITHUB_WASM_URL, WASM_ARCHIVE_NAME, TTS_WASM_CACHE, WASM_REQUIRED_FILES, onProgress, options
  ),
  // 齐套校验读的是磁盘，不是本进程的记忆：见 lib/tts-resource-gate.mjs 里那句复核
  isReady: () => cacheComplete(TTS_WASM_CACHE, WASM_REQUIRED_FILES),
});
export function ensureWasmReady(onProgress, options = {}) {
  return wasmGate.ensure(onProgress, options);
}

/** 确保模型文件已缓存（同上）；下完立刻盖版本标记，否则下一趟又会被判成"不齐套" */
const modelGate = createResourceGate({
  download: async (onProgress, options) => {
    await downloadAndExtract(
      GITEE_MODEL_PARTS, GITHUB_MODEL_URL, MODEL_ARCHIVE_NAME, TTS_MODEL_CACHE, MODEL_REQUIRED_FILES, onProgress, options
    );
    writeModelVersionMarker(TTS_MODEL_CACHE);
  },
  isReady: () => modelCacheComplete() && dirsComplete(TTS_MODEL_CACHE, ["espeak-ng-data"]),
});
export function ensureModelReady(onProgress, options = {}) {
  return modelGate.ensure(onProgress, options);
}

/**
 * 依次确保 TTS 资源（WASM + 模型）全部就绪
 * 供服务器启动时预加载和 /tts/prepare 复用；任一步失败会抛出该步错误，
 * 但内部各步自带缓存校验与 30 秒失败冷却，可安全重试
 */
export async function ensureTTSResources(onProgress, options = {}) {
  await ensureWasmReady(onProgress, options);
  await ensureModelReady(onProgress, options);
}

// ── 服务端推理（Python sherpa-onnx 原生多线程）────────────────
// 浏览器 wasm 单线程推理 RTF≈12-13（29 字要 69s），无法边听边推理；
// Python 原生 8 线程 RTF≈0.6（18 字只要 2.5s），生成比播放快 1.5 倍。
// 由 server/tts-worker.py 常驻进程提供，通过 stdin/stdout JSON 行通信。
// 进程与队列的生命周期本身在 lib/tts-py-worker.mjs（那里才测得到子进程行为）。
const TTS_PY_QUEUE_LIMIT = 30;        // 排队上限：超过直接 503，防止多前端堆积拖垮所有人

const pyWorker = createTtsPyWorker({
  workerPy: path.resolve(__dirname, "../tts-worker.py"),
  modelCache: TTS_MODEL_CACHE,
  threads: 8,
  queueLimit: TTS_PY_QUEUE_LIMIT,
  ensureModelReady: () => ensureModelReady(),
});

/** 检查服务端推理是否可用（Python + sherpa_onnx + 模型文件就绪）。
 *  ⚠️ 只检查文件存在性，绝不触发下载（ensureModelReady 会下载 350MB，
 *  status 轮询被设置页每 30s 调用，一旦误触发就违背"模型按需下载"）。 */
export async function checkServerInferenceReady() {
  const pyCmd = await pyWorker.detectPythonCommand();
  if (!pyCmd) return { supported: false, ready: false, reason: "服务器未安装 Python 或 sherpa-onnx（pip install sherpa-onnx）" };
  // R6G-03：ready 要查**齐套**（与解压验证同一份 MODEL_REQUIRED_FILES 清单）——
  // 旧形状只摸 model.onnx 一个文件，voices/lexicon/dict 缺任何一个都说 ready，
  // 前端真去合成才在 Python 端炸（启动即崩、真因藏在 stderr 里）。
  // 第七轮 P2：espeak-ng-data 是目录不是文件（tts-worker.py 无条件要它），纯文件清单盖不住——
  // 残缺缓存（cpSync 中断/腾盘手删）17 个文件都在而目录没了 ⇒ ready 照报、Python 启动即崩
  const modelComplete = cacheComplete(TTS_MODEL_CACHE, MODEL_REQUIRED_FILES) && dirsComplete(TTS_MODEL_CACHE, ["espeak-ng-data"]);
  if (!modelComplete) return { supported: true, ready: false, reason: "模型未下载或缓存不完整（设置页启用服务端推理时自动下载）" };
  return { supported: true, ready: true, reason: "" };
}

// ── 进程生命周期 ────────────────────────────────────────
// Python 推理进程占 ~925MB 内存，不应无限常驻：
//  - 空闲超时自动关闭：lib 内实现，默认 10 分钟无请求 → 优雅关闭，下次朗读懒启动（约 3s）
//  - 后端退出显式清理：立即 kill，不等当前生成完成 / stdin EOF
//  - 可用环境变量 TTS_PY_IDLE_SECONDS 覆盖（测试/部署调优用）
// 信号处理留在本文件：工厂内注册会随实例数堆积监听器。
// 后端退出（含 SIGINT/SIGTERM → process.exit → exit 事件）时立即终止 worker，
// 避免等待当前生成完成或 stdin EOF 才退出
process.on("exit", () => pyWorker.shutdown("server-exit"));
// 双保险：SIGINT/SIGTERM 时直接终止 worker（不依赖 index.js 的 process.exit 链路，
// 防止退出链路被改动后 Python 推理进程残留占内存/锁模型文件）
process.on("SIGINT", () => pyWorker.shutdown("server-sigint"));
process.on("SIGTERM", () => pyWorker.shutdown("server-sigterm"));
// Windows Ctrl+Break / 终端关闭时同样终止 worker（覆盖用户直接关窗口的退出路径）
process.on("SIGBREAK", () => pyWorker.shutdown("server-sigbreak"));
process.on("SIGHUP", () => pyWorker.shutdown("server-sighup"));

/**
 * 辅助函数：流式发送文件（带错误处理）
 */
function serveFile(res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", stat.size);
  // no-cache：文件内容可能随引擎/模型升级变化，浏览器 HTTP 强缓存（7 天）
  // 会导致升级后仍拿到旧文件（曾引发 ESM/classic 加载错误）。
  // 持久化由前端 IndexedDB 承担，这里只需每次重新验证。
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const stream = fs.createReadStream(filePath);
  stream.on("error", (err) => {
    console.error("[tts-proxy] stream error:", err.message);
    if (!res.headersSent) res.status(500).json({ error: "文件读取错误" });
    else res.end();
  });
  stream.pipe(res);
}

// GET /api/rag/tts/wasm/:filename — 获取 WASM 引擎文件
router.get("/tts/wasm/:filename", requireAuth, async (req, res) => {
  const filename = sanitizeFilename(req.params.filename);
  if (!filename) return res.status(400).json({ error: "无效的文件名" });
  const filePath = path.join(TTS_WASM_CACHE, filename);
  if (!filePath.startsWith(TTS_WASM_CACHE)) return res.status(400).json({ error: "无效的文件名" });

  try {
    await ensureWasmReady();
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "file not found" });
    serveFile(res, filePath, getTtsContentType(filename));
  } catch (e) {
    console.error("[tts-proxy] wasm error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "加载 WASM 失败: " + e.message });
  }
});

// GET /api/rag/tts/model/:filename — 获取模型文件（支持 dict/ 子路径）
router.get("/tts/model/:filename", requireAuth, async (req, res) => {
  const filename = sanitizeFilename(req.params.filename);
  if (!filename) return res.status(400).json({ error: "无效的文件名" });
  // 子路径（dict/...）在 Express 的 :filename 中会包含斜杠？不会——需要匹配两层
  const filePath = path.join(TTS_MODEL_CACHE, filename);
  if (!filePath.startsWith(TTS_MODEL_CACHE)) return res.status(400).json({ error: "无效的文件名" });

  try {
    await ensureModelReady();
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "file not found" });
    serveFile(res, filePath, getTtsContentType(filename));
  } catch (e) {
    console.error("[tts-proxy] model error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "加载模型失败: " + e.message });
  }
});

// GET /api/rag/tts/model/dict/:filename — 获取 jieba 分词词典（Kokoro dictDir）
router.get("/tts/model/dict/:filename", requireAuth, async (req, res) => {
  const filename = sanitizeFilename(req.params.filename);
  if (!filename) return res.status(400).json({ error: "无效的文件名" });
  const filePath = path.join(TTS_MODEL_CACHE, "dict", filename);
  if (!filePath.startsWith(path.join(TTS_MODEL_CACHE, "dict"))) return res.status(400).json({ error: "无效的文件名" });

  try {
    await ensureModelReady();
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "file not found" });
    serveFile(res, filePath, "application/octet-stream");
  } catch (e) {
    console.error("[tts-proxy] dict error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "加载 dict 失败: " + e.message });
  }
});

// GET /api/rag/tts/model/dict/pos_dict/:filename — 获取 jieba 词性标注词典
router.get("/tts/model/dict/pos_dict/:filename", requireAuth, async (req, res) => {
  const filename = sanitizeFilename(req.params.filename);
  if (!filename) return res.status(400).json({ error: "无效的文件名" });
  const filePath = path.join(TTS_MODEL_CACHE, "dict", "pos_dict", filename);
  if (!filePath.startsWith(path.join(TTS_MODEL_CACHE, "dict", "pos_dict"))) return res.status(400).json({ error: "无效的文件名" });

  try {
    await ensureModelReady();
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "file not found" });
    serveFile(res, filePath, "application/octet-stream");
  } catch (e) {
    console.error("[tts-proxy] dict pos_dict error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "加载 dict pos_dict 失败: " + e.message });
  }
});

// GET /api/rag/tts/prepare — SSE 端点，下载并准备 TTS 资源，实时推送进度
// 处理器在 lib/tts-prepare-sse.mjs：那条流的判据（帧顺序、必须收尾、断开只认 res）
// 要真 HTTP 连接才测得动，那边用例拿假下载函数 + 回环服务跑完整一条流。
router.get("/tts/prepare", requireAuth, createTtsPrepareHandler({ ensureWasmReady, ensureModelReady }));

export default router;
