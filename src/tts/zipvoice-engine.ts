/**
 * Kokoro TTS 引擎（替换 ZipVoice）
 * 基于 sherpa-onnx 1.13.6 WASM，浏览器端离线推理
 * 推理在 Worker 线程，不阻塞 UI
 * 模型：Kokoro multi-lang v1.0 fp32（53 音色，中文 sid 45-52）
 * 注意：v1.0 int8 模型在 1.13.6 wasm 上生成全 NaN（无声），必须用 fp32。
 * fp32 推理 RTF≈5-8（int8 约 2.7），单次生成字数建议 ≤60 字。
 */

import { isCacheReady, downloadAndCache, takeFilesForTransfer, TTSCacheIntegrityError } from "./tts-cache";
import { apiFetch } from "@/lib/api-client";
import { normalizeText, hasSpeakableText } from "./normalize-text";

// ── 模型配置 ───────────────────────────────────────────────
// Kokoro 中文音色：**v1.1** 的 100 个（sid 3–102），表在下面 ZH_VOICES。
// v1.0 那 8 个（45-52 / 晓北…云扬）已经没有对应音色——v1.1 换了整套 zf_xxx / zm_xxx。
/**
 * Kokoro multi-lang **v1.1** 的中文音色表（100 个：女声 sid 3–57、男声 sid 58–102）。
 *
 * 映射出处：https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html
 * （v1.0 只有 8 个中文音色 45–52，v1.1 换成了整套 zf_xxx / zm_xxx，**名字与编号都不继承**）
 *
 * ⚠ 这份表是**手写常量**：模型换了就得整份换（v1.1 的 sid 与 v1.0 不是同一套声音）。
 *   「raw」是官方音色名（zf_001…），界面的 title 用它，方便对着官方样例页核对。
 *   判据：src/tts/__tests__/zh-voices.test.ts 钉住"数量/区间/不重名"。
 */
export interface ZhVoiceInfo {
  name: string;
  gender: "female" | "male";
  /** 官方音色名（zf_001 / zm_100），对着文档页核对用 */
  raw: string;
}

/** 中文音色的 sid 区间（含两端）——v1.1 */
export const ZH_VOICE_SID_MIN = 3;
export const ZH_VOICE_SID_MAX = 102;

export const ZH_VOICES: Record<string, ZhVoiceInfo> = {
  "3": { name: "女声 001", gender: "female", raw: "zf_001" },
  "4": { name: "女声 002", gender: "female", raw: "zf_002" },
  "5": { name: "女声 003", gender: "female", raw: "zf_003" },
  "6": { name: "女声 004", gender: "female", raw: "zf_004" },
  "7": { name: "女声 005", gender: "female", raw: "zf_005" },
  "8": { name: "女声 006", gender: "female", raw: "zf_006" },
  "9": { name: "女声 007", gender: "female", raw: "zf_007" },
  "10": { name: "女声 008", gender: "female", raw: "zf_008" },
  "11": { name: "女声 017", gender: "female", raw: "zf_017" },
  "12": { name: "女声 018", gender: "female", raw: "zf_018" },
  "13": { name: "女声 019", gender: "female", raw: "zf_019" },
  "14": { name: "女声 021", gender: "female", raw: "zf_021" },
  "15": { name: "女声 022", gender: "female", raw: "zf_022" },
  "16": { name: "女声 023", gender: "female", raw: "zf_023" },
  "17": { name: "女声 024", gender: "female", raw: "zf_024" },
  "18": { name: "女声 026", gender: "female", raw: "zf_026" },
  "19": { name: "女声 027", gender: "female", raw: "zf_027" },
  "20": { name: "女声 028", gender: "female", raw: "zf_028" },
  "21": { name: "女声 032", gender: "female", raw: "zf_032" },
  "22": { name: "女声 036", gender: "female", raw: "zf_036" },
  "23": { name: "女声 038", gender: "female", raw: "zf_038" },
  "24": { name: "女声 039", gender: "female", raw: "zf_039" },
  "25": { name: "女声 040", gender: "female", raw: "zf_040" },
  "26": { name: "女声 042", gender: "female", raw: "zf_042" },
  "27": { name: "女声 043", gender: "female", raw: "zf_043" },
  "28": { name: "女声 044", gender: "female", raw: "zf_044" },
  "29": { name: "女声 046", gender: "female", raw: "zf_046" },
  "30": { name: "女声 047", gender: "female", raw: "zf_047" },
  "31": { name: "女声 048", gender: "female", raw: "zf_048" },
  "32": { name: "女声 049", gender: "female", raw: "zf_049" },
  "33": { name: "女声 051", gender: "female", raw: "zf_051" },
  "34": { name: "女声 059", gender: "female", raw: "zf_059" },
  "35": { name: "女声 060", gender: "female", raw: "zf_060" },
  "36": { name: "女声 067", gender: "female", raw: "zf_067" },
  "37": { name: "女声 070", gender: "female", raw: "zf_070" },
  "38": { name: "女声 071", gender: "female", raw: "zf_071" },
  "39": { name: "女声 072", gender: "female", raw: "zf_072" },
  "40": { name: "女声 073", gender: "female", raw: "zf_073" },
  "41": { name: "女声 074", gender: "female", raw: "zf_074" },
  "42": { name: "女声 075", gender: "female", raw: "zf_075" },
  "43": { name: "女声 076", gender: "female", raw: "zf_076" },
  "44": { name: "女声 077", gender: "female", raw: "zf_077" },
  "45": { name: "女声 078", gender: "female", raw: "zf_078" },
  "46": { name: "女声 079", gender: "female", raw: "zf_079" },
  "47": { name: "女声 083", gender: "female", raw: "zf_083" },
  "48": { name: "女声 084", gender: "female", raw: "zf_084" },
  "49": { name: "女声 085", gender: "female", raw: "zf_085" },
  "50": { name: "女声 086", gender: "female", raw: "zf_086" },
  "51": { name: "女声 087", gender: "female", raw: "zf_087" },
  "52": { name: "女声 088", gender: "female", raw: "zf_088" },
  "53": { name: "女声 090", gender: "female", raw: "zf_090" },
  "54": { name: "女声 092", gender: "female", raw: "zf_092" },
  "55": { name: "女声 093", gender: "female", raw: "zf_093" },
  "56": { name: "女声 094", gender: "female", raw: "zf_094" },
  "57": { name: "女声 099", gender: "female", raw: "zf_099" },
  "58": { name: "男声 009", gender: "male", raw: "zm_009" },
  "59": { name: "男声 010", gender: "male", raw: "zm_010" },
  "60": { name: "男声 011", gender: "male", raw: "zm_011" },
  "61": { name: "男声 012", gender: "male", raw: "zm_012" },
  "62": { name: "男声 013", gender: "male", raw: "zm_013" },
  "63": { name: "男声 014", gender: "male", raw: "zm_014" },
  "64": { name: "男声 015", gender: "male", raw: "zm_015" },
  "65": { name: "男声 016", gender: "male", raw: "zm_016" },
  "66": { name: "男声 020", gender: "male", raw: "zm_020" },
  "67": { name: "男声 025", gender: "male", raw: "zm_025" },
  "68": { name: "男声 029", gender: "male", raw: "zm_029" },
  "69": { name: "男声 030", gender: "male", raw: "zm_030" },
  "70": { name: "男声 031", gender: "male", raw: "zm_031" },
  "71": { name: "男声 033", gender: "male", raw: "zm_033" },
  "72": { name: "男声 034", gender: "male", raw: "zm_034" },
  "73": { name: "男声 035", gender: "male", raw: "zm_035" },
  "74": { name: "男声 037", gender: "male", raw: "zm_037" },
  "75": { name: "男声 041", gender: "male", raw: "zm_041" },
  "76": { name: "男声 045", gender: "male", raw: "zm_045" },
  "77": { name: "男声 050", gender: "male", raw: "zm_050" },
  "78": { name: "男声 052", gender: "male", raw: "zm_052" },
  "79": { name: "男声 053", gender: "male", raw: "zm_053" },
  "80": { name: "男声 054", gender: "male", raw: "zm_054" },
  "81": { name: "男声 055", gender: "male", raw: "zm_055" },
  "82": { name: "男声 056", gender: "male", raw: "zm_056" },
  "83": { name: "男声 057", gender: "male", raw: "zm_057" },
  "84": { name: "男声 058", gender: "male", raw: "zm_058" },
  "85": { name: "男声 061", gender: "male", raw: "zm_061" },
  "86": { name: "男声 062", gender: "male", raw: "zm_062" },
  "87": { name: "男声 063", gender: "male", raw: "zm_063" },
  "88": { name: "男声 064", gender: "male", raw: "zm_064" },
  "89": { name: "男声 065", gender: "male", raw: "zm_065" },
  "90": { name: "男声 066", gender: "male", raw: "zm_066" },
  "91": { name: "男声 068", gender: "male", raw: "zm_068" },
  "92": { name: "男声 069", gender: "male", raw: "zm_069" },
  "93": { name: "男声 080", gender: "male", raw: "zm_080" },
  "94": { name: "男声 081", gender: "male", raw: "zm_081" },
  "95": { name: "男声 082", gender: "male", raw: "zm_082" },
  "96": { name: "男声 089", gender: "male", raw: "zm_089" },
  "97": { name: "男声 091", gender: "male", raw: "zm_091" },
  "98": { name: "男声 095", gender: "male", raw: "zm_095" },
  "99": { name: "男声 096", gender: "male", raw: "zm_096" },
  "100": { name: "男声 097", gender: "male", raw: "zm_097" },
  "101": { name: "男声 098", gender: "male", raw: "zm_098" },
  "102": { name: "男声 100", gender: "male", raw: "zm_100" },
};

// 默认音色：v1.1 的第一个中文女声（zf_001）。v1.0 那时的默认是 45（晓北），v1.1 里 45 是 zf_078。
const DEFAULT_VOICE = "3";
const SAMPLE_RATE = 24000;
const GENERATE_TIMEOUT_MS = 120000;

// ── 状态 ───────────────────────────────────────────────────

let ttsWorkers: Worker[] = [];          // Worker 池（每 worker 独立 wasm 实例，并行推理）
let workerBusy: boolean[] = [];         // 各 worker 是否忙（同一时刻每 worker 1 个任务）
let taskQueue: Task[] = [];             // 等待空闲 worker 的任务队列（FIFO）
let workerPoolSize = 1;                 // 目标池大小（1-3，每个约 400-500MB 内存）
let activePoolSize = 0;                 // 上次成功建立的池大小（检测设置变更需重建）
let modelLoaded = false;
let disposed = false;
let loadingPromise: Promise<void> | null = null;
// 加载代次：resetWorker 自增。在途的旧 loadModel 落定时代次不匹配则不写任何
// 模块状态——否则它的重试分支会 createWorker 写进新会话的 ttsWorkers 数组，
// 与新会话的加载循环互相覆写（双循环最长 20 分钟才自愈）
let loadGeneration = 0;
let nextRequestId = 0;
const pendingRequests = new Map<number, { resolve: (audio: Float32Array) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
// 当前等待 worker ready 的 resolve/reject（供 onerror 快速失败，避免卡 10 分钟超时）
let readyWaiter: { resolve: () => void; reject: (err: Error) => void } | null = null;
// requestId → 正在执行的 worker index（worker 崩溃时精确 reject 对应任务，不误伤其他 worker）
const taskWorkerMap = new Map<number, number>();
// worker index → blob URL（terminate 时 revoke，防止 URL 对象泄漏）
const workerBlobUrls = new Map<number, string>();
// Worker 自动重建节流（崩溃后避免加载风暴）
let lastRebuildAt = 0;
const REBUILD_COOLDOWN_MS = 30000;
// 节流窗口内挂起的那一次重建：没有它，崩溃只发生在最后一次在飞任务时
// （队列为空、无后续 dispatch）就永远无人重建，只能刷新页面
let rebuildRetryTimer: ReturnType<typeof setTimeout> | null = null;

interface Task {
  id: number;
  text: string;
  sid: number;
  speed: number;
  /** 高优先级（现场生成）：入队时插到队首，避免被预生成任务阻塞 */
  priority?: boolean;
}

/**
 * 设置浏览器推理并行 Worker 数（1-3）。
 * 仅在模型未加载时生效（下次朗读应用）；已加载时需 resetWorker 后重建。
 * 内存提醒：每个 Worker 独立加载模型，约占用 400-500MB。
 */
export function setWorkerPoolSize(n: number): void {
  workerPoolSize = Math.max(1, Math.min(3, Math.round(n) || 1));
}

export function getWorkerPoolSize(): number {
  return workerPoolSize;
}

export interface ZipVoiceGenerateOptions {
  voice?: string;
  speed?: number;
  onProgress?: (progress: number) => void;
  /** 高优先级（现场生成）：任务插队到队首，不被预生成阻塞 */
  priority?: boolean;
}

export interface ZipVoiceAudioResult {
  audio: Float32Array;
  sampleRate: number;
}

export function isModelLoaded(): boolean {
  return modelLoaded && !disposed;
}

// 清洗实现在 ./normalize-text（server-engine 与 text-preprocess 也要用，
// 放在这里会把 worker/缓存那套模块一并拖进去）。原有引用点不变，此处继续导出。
export { normalizeText, hasSpeakableText };

// ── Worker 生命周期 ────────────────────────────────────────

/** 创建第 index 个 worker（blob URL，兼容 COEP 限制），绑定消息处理 */
async function createWorker(index: number): Promise<Worker> {
  const base = import.meta.env.BASE_URL || "/";
  const workerUrl = base + "sherpa-tts/sherpa-onnx-tts.worker.js";
  // 用 fetch + blob URL 创建 worker：
  // crossOriginIsolated（COEP）页面下，直接 new Worker(文件 URL) 会被
  // Chrome 以 ERR_BLOCKED_BY_RESPONSE 拒绝（worker 脚本的 COEP 检查），
  // 即使脚本同源且带 CORP 头也会失败；blob URL 继承页面 origin，可正常加载。
  // worker.js 内部已有 WrappedURL 处理 blob base（new URL(".", import.meta.url)）。
  const resp = await fetch(workerUrl);
  if (!resp.ok) throw new Error(`Worker 脚本下载失败: ${resp.status}`);
  const code = await resp.text();
  const blobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
  const worker = new Worker(blobUrl);
  workerBlobUrls.set(index, blobUrl);
  // BUGFIX: worker 必须写回池数组，否则 loadModel 的 new Array(n) 稀疏数组
  // 元素全为 undefined，dispatchTask 里 ttsWorkers[idx].postMessage 会崩溃。
  ttsWorkers[index] = worker;
  worker.onmessage = (e) => handleWorkerMessage(e, index);
  worker.onerror = (e) => {
    // 崩溃瞬间是否有人在等音频：必须在下方 reject 在飞任务之前取值
    const demandAtCrash = hasPendingDemand();
    // 完整诊断信息：message 为空通常表示脚本 fetch 失败（404/CSP/COEP/网络）
    const detail = {
      message: e.message,
      filename: e.filename,
      lineno: e.lineno,
      colno: e.colno,
      error: e.error ? String(e.error) : null,
      crossOriginIsolated: typeof window !== "undefined" ? window.crossOriginIsolated : undefined,
      hasSAB: typeof SharedArrayBuffer !== "undefined",
    };
    const msg = e.message || e.error?.message || `Worker 加载失败 (${e.filename || "?"}:${e.lineno || "?"})`;
    console.error(`[TTS Worker #${index}] error:`, msg, detail);
    // 崩溃槽位失效：busy 释放 + 元素置 undefined，dispatchTask 会跳过它
    //（后续任务派发给其他正常 worker；重建由下方 scheduleRebuild 统一节流处理）
    if (index >= 0 && index < workerBusy.length) workerBusy[index] = false;
    if (index >= 0 && index < ttsWorkers.length) ttsWorkers[index] = undefined as unknown as Worker;
    // **只有整池都空了才算"模型未加载"**：一个 worker 崩了、其余还活着时，
    // 把全局旗标写成 false 会让 generateAudio 直接抛"未加载"，明明有可用 worker 也不派任务
    //（实测：两 worker 池崩一个，TTS 从此整条路死到刷新页面）。
    if (ttsWorkers.filter(Boolean).length === 0) modelLoaded = false;
    // 回收 blob URL，防止对象泄漏
    const url = workerBlobUrls.get(index);
    if (url) { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } workerBlobUrls.delete(index); }
    // 只 reject 在该 worker 上执行的任务（其他 worker 的任务继续正常完成）
    for (const [id, wIdx] of taskWorkerMap) {
      if (wIdx === index) {
        taskWorkerMap.delete(id);
        const pending = pendingRequests.get(id);
        if (pending) {
          pendingRequests.delete(id);
          clearTimeout(pending.timer);
          pending.reject(new Error(msg));
        }
      }
    }
    // 快速失败当前等待 ready 的流程（loadModel 会自动重试）
    const waiter = readyWaiter;
    readyWaiter = null;
    if (waiter) waiter.reject(new Error(msg));
    // 崩溃后自动重建（节流），避免「所有 worker 崩溃 → 任务无限排队到超时」的死锁
    scheduleRebuild(demandAtCrash);
  };
  return worker;
}

/** 当前是否有人在等音频（用于"这一刻真的需要 worker"判定） */
function hasPendingDemand(): boolean {
  return taskQueue.length > 0 || pendingRequests.size > 0;
}

/**
 * 运行期 worker 崩溃后的自动重建。
 * @param demand 调用方是否正等着出声（崩溃路径在 reject 在飞任务之前算好；
 *               dispatch 快速失败/生成入口恒为 true）。
 *   必须有这个门槛：resetWorker（用户停止朗读）会把 taskQueue/pendingRequests 清空，
 *   若只判"池全死"，停止后任何迟到回调都会把 380MB 的池重新拉起来。
 * 节流 30s 防加载风暴，但节流窗口内的真实请求要挂一个重试定时器：
 * 崩溃常发生在"最后一个在飞任务"上（此刻队列已空、之后不再有 dispatch），
 * 错过这一刻就永远无人重建，用户只能刷新页面。
 */
function scheduleRebuild(demand: boolean): void {
  if (disposed || loadingPromise) return;
  // 池中是否还有存活 worker：全崩时重建整个池；部分崩溃时补建缺失槽位
  const alive = ttsWorkers.filter(Boolean).length;
  if (alive > 0) {
    // 部分崩溃：补建缺失槽位（仅在排队任务堆积时）
    if (taskQueue.length >= 2) {
      const missing = ttsWorkers.findIndex(w => !w);
      if (missing >= 0 && Date.now() - lastRebuildAt >= REBUILD_COOLDOWN_MS) {
        lastRebuildAt = Date.now();
        void (async () => {
          try {
            if (disposed || loadingPromise) return;
            await transferFilesToWorker(missing);
            console.log(`[TTS] Worker #${missing} 已自动补建`);
            dispatchQueuedAfterRebuild();
          } catch (err) { console.warn(`[TTS] Worker #${missing} 补建失败:`, err); }
        })();
      }
    }
    return;
  }
  if (!demand) return;                     // 没人在等：留给下一次真实请求
  const wait = lastRebuildAt + REBUILD_COOLDOWN_MS - Date.now();
  if (wait > 0) {
    if (!rebuildRetryTimer) {
      rebuildRetryTimer = setTimeout(() => {
        rebuildRetryTimer = null;
        // 挂表时已确认有人要朗读，此处不再复查需求：在飞任务早已被 reject，
        // 到点必然查不到。安全性由 resetWorker/dispose 撤表保证（停止即取消）。
        scheduleRebuild(true);
      }, wait);
    }
    return;
  }
  lastRebuildAt = Date.now();
  console.warn("[TTS] 所有 worker 已崩溃，尝试自动重建...");
  // R6D-2：重建与 loadModel 走**同一把 loadingPromise 锁**。旧形状重建裸跑 IIFE，
  // 重建进行中（loadingPromise 仍是 null）用户点播放 ⇒ loadModel 并发起跑，两边
  // `ttsWorkers = new Array(...)` 互相覆写，先前那轮的 worker 没人 terminate ⇒
  // ~400-500MB/个的孤儿进程直到刷新页面。占锁之后 loadModel 的
  // `if (loadingPromise) return loadingPromise` 自然把两场加载串起来。
  let releaseRebuildLock!: () => void;
  const rebuildLock = new Promise<void>((r) => { releaseRebuildLock = r; });
  loadingPromise = rebuildLock;
  void (async () => {
    try {
      // 代次守卫：重建期间用户 stop→重新朗读会让 loadModel 另起一轮，
      // 两套循环交叉覆写同一槽位（并把 modelLoaded 写成对方的结果）
      const genAtStart = loadGeneration;
      const aborted = () => disposed || genAtStart !== loadGeneration || (loadingPromise !== null && loadingPromise !== rebuildLock);
      // 重建整个池（沿用上次池大小）。逐 worker 现读现传（同 loadModel），
      // 不一次性把整套模型文件读进主线程 Map——那会让"恢复"这一步的内存峰值
      // 高于正常加载（正常加载路径已经是每 worker 单独取了就走）
      const targetSize = Math.max(1, activePoolSize || workerPoolSize);
      ttsWorkers = new Array(targetSize) as Worker[];
      workerBusy = new Array(targetSize).fill(false);
      for (let idx = 0; idx < targetSize; idx++) {
        if (aborted()) return;
        try { await transferFilesToWorker(idx); }
        catch (err) { console.warn(`[TTS] 重建 Worker #${idx} 失败:`, err); break; }
      }
      if (aborted()) return;
      const aliveNow = ttsWorkers.filter(Boolean).length;
      modelLoaded = aliveNow > 0;
      console.log(`[TTS] Worker 自动重建完成（${aliveNow}/${targetSize} 个可用）`);
      // 重建后派发排队任务（有界：见 dispatchQueuedAfterRebuild）
      dispatchQueuedAfterRebuild();
    } catch (err) {
      console.warn("[TTS] Worker 自动重建失败:", err);
    } finally {
      // 只清自己装的锁：重建期间若有新 loadModel 装入了自己的 loadingPromise，
      // 那把锁归它管（同 loadModel finally 的"新会话不摘旧锁"口径）
      if (loadingPromise === rebuildLock) loadingPromise = null;
      releaseRebuildLock();
    }
  })();
}

/** worker 空闲回调：分配下一个排队任务 */
function onWorkerIdle(index: number): void {
  if (index < 0 || index >= workerBusy.length) return;
  workerBusy[index] = false;
  const next = taskQueue.shift();
  if (next) dispatchTask(next);
}

/**
 * 重建完成后派发排队任务。**派不出去就停**：dispatchTask 在没有空闲 worker 时会把
 * 任务原样回队，旧形状的 `while(taskQueue.length>0){shift;dispatchTask}` 于是同步
 * 打转——队列任务数 > 空闲 worker 数时主线程冻结（第七轮 P1#1；池 1+预取 3、播放中
 * 常态"1 在飞+2 排队"，worker 崩溃自愈重建完成那一刻必中）。剩下的队列交给
 * onWorkerIdle：每个在飞任务完成时自然接手下一发。
 */
function dispatchQueuedAfterRebuild(): void {
  while (taskQueue.length > 0) {
    const before = taskQueue.length;
    const next = taskQueue.shift();
    if (!next) break;
    dispatchTask(next);
    if (taskQueue.length >= before) break; // 原样回队了＝没有空闲 worker，停手
  }
}

/** 调度：找有效空闲 worker 分配任务；无可用则入队等待 */
function dispatchTask(task: Task): void {
  // 遍历找"空闲且 worker 存在"的槽位：崩溃/未初始化的槽位（w=undefined）必须跳过，
  // 否则 findIndex 会反复选中失效槽位，任务入队后永远无人派发（死锁到超时）
  let idx = -1;
  for (let i = 0; i < workerBusy.length; i++) {
    if (!workerBusy[i] && ttsWorkers[i]) { idx = i; break; }
  }
  if (idx === -1) {
    // 快速失败：若模型已卸载/所有 worker 已崩溃，不再排队（排队 → 120s 超时才报错，
    // 用户感知为卡死）。有存活 worker 时仍正常排队等待空闲。
    const alive = ttsWorkers.some(Boolean);
    if (!alive) {
      const pending = pendingRequests.get(task.id);
      if (pending) {
        pendingRequests.delete(task.id);
        clearTimeout(pending.timer);
        pending.reject(new Error(modelLoaded ? "所有 Worker 已崩溃，请重试" : "Kokoro 模型未加载，请先调用 loadModel()"));
      }
      console.warn(`[TTS] 任务 #${task.id} 无可用 Worker，快速失败（存活 ${ttsWorkers.filter(Boolean).length}/${ttsWorkers.length}）`);
      // 快速失败路径同样要挂重建：这条路径本身就是"有人要朗读但池全死"，
      // 不挂就只报一次错，用户重试还是同样的快速失败
      scheduleRebuild(true);
      return;
    }
    // 高优先级任务（现场生成）插队到队首：播放需要立即生成的段优先于后台预生成，
    // 否则现场生成会排在预生成任务后面（FIFO），表现为"缓冲不足 K 就不播"
    const busy = workerBusy.filter(Boolean).length;
    const kind = task.priority ? "现场生成" : "预生成";
    if (task.priority) taskQueue.unshift(task);
    else taskQueue.push(task);
    console.log(`[TTS] ⏳ 任务 #${task.id}（${kind}）排队：Worker 忙 ${busy}/${ttsWorkers.length}，队列 ${taskQueue.length} 个待派发`);
    return;
  }
  workerBusy[idx] = true;
  taskWorkerMap.set(task.id, idx);
  try {
    ttsWorkers[idx]!.postMessage({ type: "generate", id: task.id, text: task.text, sid: task.sid, speed: task.speed });
    const kind = task.priority ? "现场生成" : "预生成";
    console.log(`[TTS] ▶ 派发任务 #${task.id}（${kind}）→ Worker #${idx}（忙 ${workerBusy.filter(Boolean).length}/${workerBusy.length}）`);
  } catch (err) {
    // postMessage 失败（worker 已终止等）：释放 busy，避免该槽位永久卡死
    workerBusy[idx] = false;
    taskWorkerMap.delete(task.id);
    taskQueue.push(task);
    console.warn(`[TTS] 派发任务 #${task.id} 到 Worker #${idx} 失败，重新入队:`, err);
  }
}

/** iOS 设备检测：内存受限，Worker 池默认 1，UI 引导服务端推理 */
export function isIOSDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const isIOSUA = /iPad|iPhone|iPod/.test(ua);
  // iPadOS 13+ 桌面 UA 伪装为 Macintosh，用多点触控辅助识别
  const isIPadOS = /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1;
  return isIOSUA || isIPadOS;
}

/**
 * 从 IndexedDB 逐文件读取并零拷贝 transfer 给单个 Worker（现读现传）。
 * 对比旧路径"一次性读出 380MB Map → 每个 Worker slice(0) 全量拷贝"：
 * - 主线程不长期持有全量副本；
 * - transfer 后主线程 buffer 立即 detach 释放；
 * - 多 Worker 串行初始化时每次现读，内存峰值 = 最大单文件。
 *
 * 本函数负责建 worker（createWorker）再喂文件：只写 ttsWorkers 槽位不建实例的话，
 * 首次 loadModel 与崩溃重建都会拿到 undefined 槽位并报 "Worker #N 不存在"。
 */
async function transferFilesToWorker(index: number): Promise<void> {
  const w = await createWorker(index);
  let batch: { files: Record<string, ArrayBuffer>; transferables: ArrayBuffer[] };
  try {
    batch = await takeFilesForTransfer();
  } catch (err) {
    if (!(err instanceof TTSCacheIntegrityError)) throw err;
    // 定点补下：坏记录已在读侧删除，downloadAndCache 只重下缺失的那几条
    console.warn(`[TTS] ${err.message}，重新拉取 ${err.keys.length} 个文件后重试 Worker #${index}`);
    await downloadAndCache();
    batch = await takeFilesForTransfer();
  }
  const { files: filesObj, transferables: transferList } = batch;

  return new Promise<void>((resolve, reject) => {
    const waiter = { resolve, reject };
    const timeout = setTimeout(() => {
      if (readyWaiter === waiter) readyWaiter = null;
      w.removeEventListener("message", handler);
      reject(new Error("模型加载超时（10分钟）"));
    }, 600000);
    const handler = (e: MessageEvent) => {
      if (e.data.type === "sherpa-onnx-tts-ready") {
        clearTimeout(timeout);
        w.removeEventListener("message", handler);
        if (readyWaiter === waiter) readyWaiter = null;
        modelLoaded = true;
        resolve();
      } else if (e.data.type === "error") {
        clearTimeout(timeout);
        w.removeEventListener("message", handler);
        if (readyWaiter === waiter) readyWaiter = null;
        reject(new Error(e.data.message));
      }
    };
    readyWaiter = waiter;
    w.addEventListener("message", handler);

    w.postMessage(
      { type: "init", files: filesObj, pageOrigin: typeof location !== "undefined" ? location.origin : "" },
      transferList
    );
  });
}

/** 回收 worker 的 blob URL（terminate/失败路径调用，防止 URL 对象泄漏） */
function revokeWorkerBlob(index: number): void {
  const url = workerBlobUrls.get(index);
  if (url) { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } workerBlobUrls.delete(index); }
}

/**
 * 清掉重建节流的时间戳（R6D-2 判据配套的卫生口）：
 * `lastRebuildAt` 是模块级状态、`resetWorker` 有意不动它（真机上节流窗跨会话保留
 * 是对的），但测试里前一条用例的重建会把时间戳留给后一条 ⇒ 后者的崩会挂进前者的
 * 冷却窗。只做时间戳归零，不动池/队列/锁。
 */
export function resetRebuildThrottle(): void {
  lastRebuildAt = 0;
}

function handleWorkerMessage(e: MessageEvent, workerIndex: number): void {
  const msg = e.data;

  if (msg.type === "sherpa-onnx-tts-ready") {
    modelLoaded = true;
    disposed = false;
    console.log(`[TTS] Kokoro ready #${workerIndex}, modelType:`, msg.modelType, "numSpeakers:", msg.numSpeakers);
  } else if (msg.type === "sherpa-onnx-tts-result") {
    // C4 fix: 用 requestId 精确匹配，而非取第一个
    const id = msg.id;
    taskWorkerMap.delete(id);
    if (id !== undefined && pendingRequests.has(id)) {
      const pending = pendingRequests.get(id)!;
      pendingRequests.delete(id);
      clearTimeout(pending.timer);
      const samples = msg.samples instanceof Float32Array
        ? msg.samples
        : new Float32Array(msg.samples);
      console.log(`[TTS] ✓ Worker #${workerIndex} 完成 #${id}: ${samples.length} samples ≈ ${(samples.length / SAMPLE_RATE).toFixed(1)}s 音频`);
      pending.resolve(samples);
    } else {
      // 无匹配请求（超时/已取消/seek 作废）：丢弃结果，绝不误配给其他请求
      //（池化后多请求并行，旧"取第一个"逻辑会把 A 的音频错配给 B）
      console.warn(`[TTS] Worker #${workerIndex} 丢弃无主生成结果 #${id ?? "?"}（已超时/取消）`);
    }
    onWorkerIdle(workerIndex); // 该 worker 空闲，派发排队任务
  } else if (msg.type === "sherpa-onnx-tts-generation-progress") {
    // progress callback
  } else if (msg.type === "error") {
    console.error(`[TTS Worker #${workerIndex}] error:`, msg.message);
    // C5 fix: 初始化失败时重置 modelLoaded
    if (msg.message?.includes("初始化")) {
      modelLoaded = false;
    }
    const id = msg.id;
    taskWorkerMap.delete(id);
    if (id !== undefined && pendingRequests.has(id)) {
      const pending = pendingRequests.get(id)!;
      pendingRequests.delete(id);
      clearTimeout(pending.timer);
      pending?.reject(new Error(msg.message));
    }
    onWorkerIdle(workerIndex); // 失败也释放 worker
  }
}

// ── 资源准备（下载 + 解压）────────────────────────────────

/**
 * 通过 fetch + SSE 流式获取服务器准备进度
 * 使用 apiFetch 替代 EventSource，以支持 Authorization header
 */
export async function prepareTTS(onStep: (step: string, detail: string) => void): Promise<void> {
  const res = await apiFetch("/api/rag/tts/prepare");
  if (!res.ok) {
    throw new Error(`服务器返回 ${res.status}: ${res.statusText}`);
  }
  if (!res.body) {
    throw new Error("响应 body 为空");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    // 按 SSE 格式解析：每条消息以 \n\n 分隔
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // 最后一个可能不完整，留到下次

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      try {
        const data = JSON.parse(line.slice(6));
        switch (data.type) {
          case "step":
            onStep(data.step, data.detail);
            break;
          case "done":
            return; // 完成
          case "error":
            throw new Error(data.message);
        }
      } catch (e) {
        if (e instanceof Error) throw e; // 第七轮 P3：死字符串条件摘除（全仓无该消息的生产者，曾经的守卫纯噪音）
      }
    }
  }
}

/**
 * 检查 TTS 资源是否就绪
 * 必须用 apiFetch（带服务器地址 + 鉴权头），裸 fetch 相对路径
 * 在 GitHub Pages 上会解析到静态站点域名下导致 404。
 */
export async function checkTTSCache(): Promise<{ wasmReady: boolean; modelReady: boolean; vocoderReady: boolean }> {
  const res = await apiFetch("/api/rag/tts/status");
  if (!res.ok) throw new Error(`检查 TTS 状态失败: HTTP ${res.status}`);
  const data = await res.json();
  // 兼容旧后端（无 vocoderReady 字段时按就绪处理，避免误拦）
  return { wasmReady: !!data.wasmReady, modelReady: !!data.modelReady, vocoderReady: data.vocoderReady !== false };
}

// ── 模型加载 ───────────────────────────────────────────────

export async function loadModel(
  options?: { onProgress?: (progress: number) => void }
): Promise<void> {
  if (modelLoaded && !disposed) {
    // 用户修改了 Worker 池大小（设置页 workerCount）→ 需按新池大小重建
    const targetSize = Math.max(1, Math.min(workerPoolSize, 3));
    if (activePoolSize !== targetSize) {
      console.log(`[TTS] Worker 池大小变更（${activePoolSize} → ${targetSize}），重建模型 Worker...`);
      resetWorker();
    } else {
      return;
    }
  }
  if (loadingPromise) return loadingPromise;

  disposed = false;

  loadingPromise = (async () => {
    const gen = ++loadGeneration;
    const stale = () => gen !== loadGeneration;
    try {
      // 1. 检查 IndexedDB 缓存
      if (stale()) throw new Error("已停止");
      options?.onProgress?.(5);
      const cached = await isCacheReady();
      if (stale()) throw new Error("已停止");

      if (!cached) {
        // 2. 服务器端准备（下载 + 解压）
        options?.onProgress?.(10);
        await prepareTTS((step, detail) => {
          console.log(`[TTS] ${step}: ${detail}`);
        });
        options?.onProgress?.(40);

        // 3. 从服务器下载文件并缓存到 IndexedDB
        await downloadAndCache((_filename, loaded, total) => {
          if (total > 0) {
            const pct = Math.round((loaded / total) * 100);
            options?.onProgress?.(40 + Math.round(pct * 0.4));
          }
        });
        options?.onProgress?.(80);
      } else {
        options?.onProgress?.(80);
      }

      // 4-5. 创建 Worker 池（串行 init；现读现传：每个 worker 初始化时从 IndexedDB
      // 逐文件读取并 transfer，主线程不持有全量副本——iOS 内存优化）
      options?.onProgress?.(85);
      // iOS（WebKit）内存受限：池强制 1，多 worker 1.2GB+ 必被 jetsam 击杀
      const effectivePool = isIOSDevice() ? 1 : workerPoolSize;
      const targetSize = Math.max(1, Math.min(effectivePool, 3));
      ttsWorkers = new Array(targetSize) as Worker[];
      workerBusy = new Array(targetSize).fill(false);
      taskQueue = [];
      let initError: Error | null = null;
      for (let idx = 0; idx < targetSize; idx++) {
        if (stale()) throw new Error("已停止");
        let ok = false;
        for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
          try {
            await transferFilesToWorker(idx);
            if (stale()) throw new Error("已停止"); // init 期间被 resetWorker：结果作废
            initError = null;
            ok = true;
          } catch (err) {
            // 代次已过期：立即退出，绝不重试——重试会 createWorker 写入新会话
            // 的 ttsWorkers 数组并互相覆写 modelLoaded
            if (stale()) throw new Error("已停止", { cause: err });
            initError = err instanceof Error ? err : new Error(String(err));
            console.warn(`[TTS] Worker #${idx} 初始化失败（第 ${attempt} 次），${attempt < 2 ? "自动重试" : "放弃"}: ${initError.message}`);
            try { ttsWorkers[idx]?.terminate(); } catch { /* worker 可能已终止 */ }
            ttsWorkers[idx] = undefined as unknown as Worker;
            revokeWorkerBlob(idx);
            modelLoaded = false;
          }
        }
        if (!ok) break;
      }
      if (stale()) throw new Error("已停止");
      if (initError) {
        // 部分 worker 已成功初始化：保留可用 worker（降级运行），
        // 不抛错（避免 TTSManager 整体降级到 Web Speech，浪费已加载的模型）
        const alive = ttsWorkers.filter(Boolean).length;
        if (alive > 0) {
          console.warn(`[TTS] Worker 池部分初始化失败：${alive}/${targetSize} 个可用，降级继续（内存受限或资源不足）`);
          modelLoaded = true;
        } else {
          throw initError;
        }
      }
      activePoolSize = targetSize;
      console.log(`[TTS] Worker 池就绪（${ttsWorkers.filter(Boolean).length}/${targetSize} 个并行推理）`);

      options?.onProgress?.(100);
    } catch (err) {
      // 代次已过期：本会话已被 resetWorker 作废，静默退出，不写任何模块状态
      // （写 modelLoaded=false 会清掉新会话刚建好的池状态）
      if (gen !== loadGeneration) return;
      modelLoaded = false;
      throw err;
    } finally {
      // 新会话可能已装入自己的 loadingPromise，旧会话不得清掉它
      if (gen === loadGeneration) loadingPromise = null;
    }
  })();

  await loadingPromise;
}

// ── 音频生成 ───────────────────────────────────────────────

export async function generateAudio(
  text: string,
  options?: ZipVoiceGenerateOptions,
  onChunk?: (audio: Float32Array) => Promise<void> | void
): Promise<void> {
  if (disposed) throw new Error("TTS 已释放");
  if (!modelLoaded) {
    // 崩溃后 modelLoaded=false。这里是"真的有人要朗读"，而自动重试走 seekToChunk
    // （不经过 loadModel），所以必须在此挂一次重建；否则每次请求都拿到同一句
    // "未加载"，队列里也再无 dispatch，用户只能刷新页面。
    scheduleRebuild(true);
    throw new Error("Kokoro 模型未加载，正在自动恢复中，请稍候重试");
  }

  const cleanText = normalizeText(text);
  // 归一化后为空（整段只有装饰符号，如 `★★★★★★`）：worker 会返回 0 样本，
  // 播放器把 0 长度 buffer 当"播完"直接越过去 —— 用户听到跳句、无任何提示。
  // 与其静默，不如报明原因（preprocess 已先把这类段落滤掉，这里兜住其他入口）
  if (!cleanText) throw new Error("文本为空（清洗后无可朗读内容）");
  const speed = options?.speed ?? 1.0;
  const voiceId = options?.voice || DEFAULT_VOICE;
  const sid = parseInt(voiceId, 10) || 0;

  const id = nextRequestId++;
  const t0 = performance.now();
  // 动态超时：Kokoro fp32 wasm 单线程推理本地实测 RTF≈5-8（每字约 1.5-2s），
  // 慢设备（无 SIMD/低配 CPU）可达更高。每字预留 6s，下限 120s。
  const timeoutMs = Math.max(GENERATE_TIMEOUT_MS, cleanText.length * 6000);
  const kind = options?.priority ? "现场生成" : "预生成";
  console.log(`[TTS] 请求生成 #${id}（${kind}）: ${cleanText.length} 字, voice=${voiceId}(sid=${sid}), speed=${speed}, 超时 ${(timeoutMs / 1000).toFixed(0)}s, 池=${ttsWorkers.length}`);
  // zipvoice 无逐步进度回调，用时间推进展示生成进度（每 10s 一条）
  const progressTimer = setInterval(() => {
    const widx = taskWorkerMap.get(id);
    console.log(`[TTS] ⏳ 生成中 #${id}${widx !== undefined ? `（Worker #${widx}）` : "（排队中）"}: 已等待 ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }, 10000);
  let audio: Float32Array;
  try {
    audio = await new Promise<Float32Array>((resolve, reject) => {
      // H5 fix: 生成超时（动态：短文本下限 120s，长文本按每字 4s 预留）
      const timer = setTimeout(() => {
        const widx = taskWorkerMap.get(id);
        pendingRequests.delete(id);
        taskWorkerMap.delete(id);
        console.warn(`[TTS] 生成超时 #${id}${widx !== undefined ? `（Worker #${widx}）` : ""}: ${((performance.now() - t0) / 1000).toFixed(1)}s 未返回，已放弃该 chunk`);
        reject(new Error("音频生成超时"));
      }, timeoutMs);
      pendingRequests.set(id, { resolve, reject, timer });
      dispatchTask({ id, text: cleanText, sid, speed, priority: options?.priority }); // 池调度：空闲 worker 立即处理，否则排队
    });
  } finally {
    clearInterval(progressTimer);
  }
  console.log(`[TTS] 生成完成 #${id}: 耗时 ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  await onChunk?.(audio);
}

/**
 * 生成完整音频（供预览使用）
 */
export async function generateAudioFull(
  text: string,
  options?: ZipVoiceGenerateOptions
): Promise<ZipVoiceAudioResult> {
  if (disposed) throw new Error("TTS 已释放");
  if (!modelLoaded) {
    scheduleRebuild(true); // 同 generateAudio：试听请求也是真实需求，见该处注释
    throw new Error("Kokoro 模型未加载，正在自动恢复中，请稍候重试");
  }

  const cleanText = normalizeText(text);
  // 归一化后为空（整段只有装饰符号，如 `★★★★★★`）：worker 会返回 0 样本，
  // 播放器把 0 长度 buffer 当"播完"直接越过去 —— 用户听到跳句、无任何提示。
  // 与其静默，不如报明原因（preprocess 已先把这类段落滤掉，这里兜住其他入口）
  if (!cleanText) throw new Error("文本为空（清洗后无可朗读内容）");
  const speed = options?.speed ?? 1.0;
  const voiceId = options?.voice || DEFAULT_VOICE;
  const sid = parseInt(voiceId, 10) || 0;

  const id = nextRequestId++;
  const t0 = performance.now();
  // 与 generateAudio 一致：动态超时（每字最多 6s，下限 120s）
  const timeoutMs = Math.max(GENERATE_TIMEOUT_MS, cleanText.length * 6000);
  console.log(`[TTS] 请求生成(完整预览) #${id}: ${cleanText.length} 字, voice=${voiceId}(sid=${sid}), speed=${speed}, 超时 ${(timeoutMs / 1000).toFixed(0)}s`);
  // zipvoice 无逐步进度回调，用时间推进展示生成进度（每 10s 一条）
  const progressTimer = setInterval(() => {
    const widx = taskWorkerMap.get(id);
    console.log(`[TTS] ⏳ 生成中(完整预览) #${id}${widx !== undefined ? `（Worker #${widx}）` : "（排队中）"}: 已等待 ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }, 10000);
  let audio: Float32Array;
  try {
    audio = await new Promise<Float32Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        const widx = taskWorkerMap.get(id);
        pendingRequests.delete(id);
        taskWorkerMap.delete(id);
        console.warn(`[TTS] 生成超时(完整预览) #${id}${widx !== undefined ? `（Worker #${widx}）` : ""}: ${((performance.now() - t0) / 1000).toFixed(1)}s 未返回`);
        reject(new Error("音频生成超时"));
      }, timeoutMs);
      pendingRequests.set(id, { resolve, reject, timer });
      dispatchTask({ id, text: cleanText, sid, speed, priority: options?.priority }); // 池调度（预览同样走池，占用 1 个 worker）
    });
  } finally {
    clearInterval(progressTimer);
  }
  console.log(`[TTS] 生成完成(完整预览) #${id}: 耗时 ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  return { audio, sampleRate: SAMPLE_RATE };
}

// ── 释放 ───────────────────────────────────────────────────

/**
 * 中断所有进行中的生成并销毁当前 worker（停止朗读时调用）。
 * sherpa-onnx wasm 推理是同步阻塞的，无法取消单次推理，
 * 只能 terminate worker 立即中断 CPU 占用；结果也不会再回来。
 * 下次朗读会重新初始化 worker（模型文件来自缓存，约 3-5 秒）。
 */
export function resetWorker(): void {
  loadGeneration++; // 在途 loadModel 全部作废（见 loadGeneration 注释）
  modelLoaded = false;
  loadingPromise = null;
  // 撤销挂起的自动重建：用户已经停了，30s 后那次重试如果再拉起整池，
  // 就是白占数百 MB（in-flight 的 rebuild IIFE 由 loadGeneration 守卫自行退出）
  if (rebuildRetryTimer) {
    clearTimeout(rebuildRetryTimer);
    rebuildRetryTimer = null;
  }
  // 立即 reject 在途的 init 等待：不 reject 的话它要挂到 10 分钟超时才落定，
  // 期间 loadingPromise 重建、worker 池状态都可能被旧会话的迟到回调覆写
  const waiter = readyWaiter;
  readyWaiter = null;
  if (waiter) {
    try { waiter.reject(new Error("已停止")); } catch { /* ignore */ }
  }
  for (const w of ttsWorkers) {
    if (w) {
      try { w.terminate(); } catch { /* 已销毁的 worker 忽略 */ }
    }
  }
  // 回收所有 blob URL（terminate 后对象无人引用，显式 revoke 防泄漏）
  for (const url of workerBlobUrls.values()) {
    try { URL.revokeObjectURL(url); } catch { /* 忽略 */ }
  }
  workerBlobUrls.clear();
  ttsWorkers = [];
  workerBusy = [];
  taskQueue = [];
  taskWorkerMap.clear();
  activePoolSize = 0;
  for (const [, p] of pendingRequests) {
    clearTimeout(p.timer);
    p.reject(new Error("已停止"));
  }
  pendingRequests.clear();
}

export function dispose(): void {
  disposed = true;
  resetWorker();
}
