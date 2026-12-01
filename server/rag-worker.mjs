import { parentPort, workerData } from "node:worker_threads";
import { pipeline, env } from "@huggingface/transformers";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMirrorHost, runEmbeddingBatches } from "./lib/rag-worker-core.mjs";
// 落盘位置也走那唯一出口（R3-6）：这一只原先自己 `path.resolve(__dirname, "data/…")`，
// 绕过了 NOVEL_READER_DATA_DIR —— 探针把数据目录退到临时目录时，worker 线程仍读写真目录。
import { dataPath } from "./lib/data-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { chunks, batchSize, modelKey = "Xenova/bge-small-zh-v1.5" } = workerData;

env.allowRemoteModels = true;
env.cacheDir = dataPath("models-cache");
// Check proxy cache first (frontend downloads cache here)
env.localModelPath = dataPath("models-cache");

// Read mirror config from file, fallback to environment variable, then default
env.remoteHost = resolveMirrorHost({
  configPath: dataPath("rag-config.json"),
  envHost: process.env.HF_MIRROR,
});
console.log(`[rag-worker] 使用镜像源: ${env.remoteHost}`);

async function run() {
  // Report model download phase
  parentPort.postMessage({ type: "downloading", model: modelKey });
  // 显式 q8：v4 里 node 后端默认 fp32（388MB），我们要的是 98MB 的 model_quantized.onnx
  const pipe = await pipeline("feature-extraction", modelKey, { dtype: "q8" });
  const { vectors, dim } = await runEmbeddingBatches({
    chunks,
    batchSize,
    embed: async (texts) => {
      const result = await pipe(texts, { pooling: "mean", normalize: true });
      return await result.tolist();
    },
    onProgress: (msg) => parentPort.postMessage(msg),
  });
  parentPort.postMessage({ type: "done", vectors, dim });
}

run().catch((e) => parentPort.postMessage({ type: "error", error: e.message || String(e) }));
