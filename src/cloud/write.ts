/**
 * 云端写腿的编排（P2，口径 ㉔-A／㉕-A／㉖-A／㉗-A 全是制作人 2026-10-09 拍的）。
 *
 * 这一层只管**顺序与说实话**，网络原语全在 `client.ts`，账在 `pending.ts`：
 *
 * 1. **㉔-A 上架不等云端**：`useFileParser` 在卡片进书架**之后**才 `void` 这一只手，
 *    这里面对 `crypto`／公网的每一秒都不许挡在导入的临界路径上。失败只记账＋说一句实话。
 * 2. **㉕-A 同 hash 不重传**：传之前先按 `content_hash` 问一次云端（RLS 只回自己的行）。
 *    问到了就**一发 PUT 都不发**，回执写「云端已有这一本，没重传」。
 * 3. **㉖-A 失败挂着手动补发**：任何一步红 → 记 `cloud-pending:${user}` ＋ 停放原文字节，
 *    界面上「还没上云」＋一枚「补发」。不自动重试（那朵云的 paused 会把重试刷成一串没用的红）。
 * 4. **㉗-A 删本机默认不碰云端**：这一层没有任何"删本机"的入口；
 *    云端那一侧的删除是单独一只手（`deleteCloudBookCompletely`），由界面上单独的动作＋一次确认调用。
 *
 * 配额闸（§21.5／§23.1）：免费档 1 GB 文件，**按全站合计**换算——制作人的库实测 7 本共 81.5 MB、
 * 最大一本 21.5 MB，所以阈值定在 800 MB（不是估的几百本）：到了线**拒写并明说「已用 X/Y」**，
 * 不许静默截断，也不许悄悄少传一本。
 */

import { formatBytes } from "@/lib/storage-stats";
import {
  CLOUD_ERROR_TEXT,
  CloudError,
  cloudNovelObjectPath,
  deleteCloudBookRow,
  deleteCloudObject,
  fetchCloudUsageBytes,
  findCloudBookByHash,
  putCloudObject,
  upsertCloudBook,
  type CloudConfig,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
} from "./client";
import { getLiveSession, loadCloudConfig } from "./auth";
import { sha256Hex } from "./content-hash";
import {
  dropCloudPending,
  enqueueCloudPending,
  loadCloudBytes,
  loadCloudPending,
  noteCloudPendingAttempt,
  parkCloudBytes,
  type CloudPendingItem,
  type CloudPendingReason,
} from "./pending";

/** 免费档文件 1 GB；到 800 MB 就停手（留 200 MB 是"这一本传一半失败也还能救"的余量） */
export const CLOUD_FILE_BLOCK_BYTES = 800 * 1024 * 1024;
export const CLOUD_FREE_TIER_FILE_BYTES = 1024 * 1024 * 1024;

/** 写腿的六种落点。每一种对应界面上一句不同的实话 */
export type CloudWriteOutcome =
  /** 开关关着／没登录：一发请求都不许出去（口径 ⑩／㉒），也不记待传——人没说过要传 */
  | { status: "skipped"; why: "off" | "signed_out" }
  | { status: "uploaded"; contentHash: string; sizeBytes: number; alreadyThere: boolean }
  /** ㉕-A：云端已经有这一本，一个字节都没重传 */
  | { status: "already_there"; contentHash: string }
  /** ㉖-A：挂着等手动补发（带着为什么没成） */
  | { status: "queued"; contentHash: string; reason: CloudPendingReason; usedBytes?: number }
  /** 连指纹都没算出来（这台机器给不出内存）：这一本没上云，也没法补发 */
  | { status: "failed"; reason: CloudErrorKind | "hash" };

export interface CloudWriteDeps {
  cloudFetch?: CloudFetch;
  /** 测试里换掉假云用的注入点，一路带到 `client.ts` 那五只手 */
  now?: number;
}

/** 一本要上云的书在本机侧的最小事实（`Novel` 与待传账都能凑出它） */
export interface CloudWriteTarget {
  novelId: string;
  title: string;
  author?: string | null;
  fileName: string;
  fileFormat: "txt" | "epub";
  totalChars?: number;
  chapterCount?: number;
  /** 用户当时选的那份原文——指纹、对象路径与云端那一行的 `size_bytes` 全从它算 */
  bytes: Blob | ArrayBuffer;
  /** 补发时带上"对象上次已经传成功"这一格：那就只补目录那一行，21 MB 不再上一次天 */
  objectUp?: boolean;
}

const extOf = (format: "txt" | "epub"): string => (format === "epub" ? "epub" : "txt");

/** `File`（读腿之外都是它）与从本机库读回来的 `ArrayBuffer` 共用这一只手 */
async function readBytes(source: Blob | ArrayBuffer): Promise<Uint8Array> {
  // 认"有没有 `arrayBuffer()`"而不是 `instanceof ArrayBuffer`：后者在跨 realm 的台架里会认不出
  // （jsdom 的 `ArrayBuffer` 与 node 那份不是同一个构造器——真浏览器没这个问题，测试环境有）
  const asBlob = source as Blob;
  if (typeof asBlob.arrayBuffer === "function") return new Uint8Array(await asBlob.arrayBuffer());
  return new Uint8Array(source as ArrayBuffer);
}

/** 开关闸在编排这一层**再设一道**：`client.ts` 那五只手谁被调都必经这里，判据好钉（口径 ⑩） */
async function openGate(deps: CloudWriteDeps): Promise<{ ok: true; cfg: CloudConfig; session: CloudSession } | { ok: false; why: "off" | "signed_out" }> {
  const cfg = await loadCloudConfig();
  if (cfg.enabled !== true) return { ok: false, why: "off" };
  const live = await getLiveSession(cfg, deps);
  if (!live.ok) return { ok: false, why: "signed_out" };
  return { ok: true, cfg, session: live.session };
}

/** 真正搬字节的那只手：算指纹 → 配额 → 问幂等 → 传对象 → 写那一行 → 销账 */
async function pushTarget(
  target: CloudWriteTarget,
  gate: { cfg: CloudConfig; session: CloudSession },
  deps: CloudWriteDeps,
): Promise<CloudWriteOutcome> {
  const { cfg, session } = gate;
  const buffer = await readBytes(target.bytes);
  let contentHash: string;
  try {
    contentHash = await sha256Hex(buffer);
  } catch (e) {
    console.error("[cloud] 指纹没算出来:", e);
    return { status: "failed", reason: "hash" };
  }
  const storagePath = cloudNovelObjectPath(contentHash, extOf(target.fileFormat));
  let objectUp = target.objectUp === true;

  const fail = async (reason: CloudPendingReason): Promise<CloudWriteOutcome> => {
    // 字节先停放，账再记（顺序反过来的话，中途崩了会留下一条点「补发」无字节的死账）
    const parked = await parkCloudBytes(target.novelId, contentHash, target.fileName, buffer.buffer as ArrayBuffer);
    // 次数在这只手里加，不再交给调用方补记（记两处就会漂：界面显示的"第 N 次"必须是真次数）
    const prior = (await loadCloudPending()).find((i) => i.novelId === target.novelId);
    await enqueueCloudPending({
      novelId: target.novelId,
      contentHash,
      title: target.title,
      fileName: target.fileName,
      fileFormat: target.fileFormat,
      sizeBytes: buffer.length,
      totalChars: target.totalChars,
      chapterCount: target.chapterCount,
      attempts: prior ? prior.attempts + 1 : 1,
      lastReason: reason,
      // 浏览器存不下（配额满／没登录本用户库）：账照记，但老实标出来
      bytesGone: !parked,
      objectUp,
    });
    return { status: "queued", contentHash, reason };
  };

  try {
    const usage = await fetchCloudUsageBytes(cfg, session, deps);
    if (usage.usedBytes + buffer.length > CLOUD_FILE_BLOCK_BYTES) {
      const outcome = await fail("quota");
      return outcome.status === "queued" ? { ...outcome, usedBytes: usage.usedBytes } : outcome;
    }

    // ㉕-A 的幂等问话：问到了就一个字节都不发
    const existing = await findCloudBookByHash(cfg, session, contentHash, deps);
    if (existing) {
      await dropCloudPending(target.novelId);
      return { status: "already_there", contentHash };
    }

    let alreadyThere = false;
    if (!objectUp) {
      // 上次没把对象送上去（或这是第一次）：这一发就是那 21 MB 级别的字节本身
      alreadyThere = (await putCloudObject(cfg, session, storagePath, buffer, deps)) === "already_there";
      objectUp = true;
    }
    await upsertCloudBook(cfg, session, {
      content_hash: contentHash,
      title: target.title,
      author: target.author ?? null,
      file_name: target.fileName,
      file_format: target.fileFormat,
      size_bytes: buffer.length,
      storage_path: storagePath,
      total_chars: target.totalChars ?? null,
      chapter_count: target.chapterCount ?? null,
      status: "ok",
    }, deps);
    // 两张面都落住了才销账（云端那一行 ＋ 桶里那个对象都在，本机就没有再欠的东西）
    await dropCloudPending(target.novelId);
    return { status: "uploaded", contentHash, sizeBytes: buffer.length, alreadyThere };
  } catch (e) {
    const kind = e instanceof CloudError ? e.kind : "server";
    return fail(kind);
  }
}

/**
 * T1：导入那一刻的上云（㉔-A 挂在链尾、**不挡路**）。
 * 调用方拿 `File` 过来，这里只认字节——读腿那条路（云端下来的字节）不走这一只手。
 */
export async function pushBookToCloud(target: CloudWriteTarget, deps: CloudWriteDeps = {}): Promise<CloudWriteOutcome> {
  const gate = await openGate(deps);
  if (!gate.ok) return { status: "skipped", why: gate.why };
  return pushTarget(target, gate, deps);
}

/**
 * 「补发」那一颗按钮。逐条走同一只手，**一条失败不挡下一条**（挂着的那本各自红各自说）。
 *
 * 没字节的那些条（`bytesGone`）**一发请求都不发**：把它们算进"补发成功 0 本"里是真话，
 * 但让它们去打公网只会换来一句"参数不对"。
 */
export async function flushCloudPending(deps: CloudWriteDeps = {}): Promise<CloudWriteOutcome[]> {
  const gate = await openGate(deps);
  if (!gate.ok) return [{ status: "skipped", why: gate.why }];
  const items = await loadCloudPending();
  const out: CloudWriteOutcome[] = [];
  for (const item of items) {
    const bytes = await loadCloudBytes(item.contentHash);
    if (!bytes) {
      await noteCloudPendingAttempt(item.novelId, "bytes_gone");
      out.push({ status: "queued", contentHash: item.contentHash, reason: "bytes_gone" });
      continue;
    }
    const outcome = await pushTarget(
      {
        novelId: item.novelId,
        title: item.title,
        fileName: item.fileName,
        fileFormat: item.fileFormat,
        totalChars: item.totalChars,
        chapterCount: item.chapterCount,
        bytes,
        objectUp: item.objectUp,
      },
      gate,
      deps,
    );
    // 又红了：`pushTarget` 里那条 `fail` 已经把次数与原因写回账上了，这里不再补记（补记会翻倍）
    out.push(outcome);
  }
  return out;
}

/** 云端那一本的状态（界面「从云端删除」之后要说准是哪一种） */
export type CloudDeleteOutcome =
  | { status: "deleted" }
  /** 两边本来就没有／都删干净了 */
  | { status: "gone" }
  /** 对象删了、行没删（或反过来）＝§7 那张表里的「待清理」，界面不许说"删好了" */
  | { status: "half"; detail: string };

/**
 * ㉗-A 的另一半：**云端删除是单独一枚动作＋一次确认**，删本机永远不走这里。
 *
 * §7 那句話在这里是硬的：**先删对象，成功后才删行**。
 * 先删行会留下"永远扫不到的孤儿文件"（占钱、没人知道它在）；先删对象万一删行失败，
 * 留下的是**可发现、可重试**的死链。所以 `half` 那一格必须报出来，不许合并成一句"删了"。
 */
export async function deleteCloudBookCompletely(
  row: { content_hash: string; storage_path: string },
  deps: CloudWriteDeps = {},
): Promise<CloudDeleteOutcome> {
  const gate = await openGate(deps);
  if (!gate.ok) return { status: "half", detail: gate.why === "off" ? "云端书库没开，这一本没去碰" : "云端没登录，这一本没去碰" };
  const { cfg, session } = gate;
  const object = await deleteCloudObject(cfg, session, row.storage_path, deps);
  let bookRow: "deleted" | "already_gone";
  try {
    bookRow = await deleteCloudBookRow(cfg, session, row.content_hash, deps);
  } catch (e) {
    // 对象已经不在了，行还留着＝那一行现在是死链：可发现、可重试，界面必须说这一句
    const why = e instanceof CloudError ? CLOUD_ERROR_TEXT[e.kind] : String(e);
    return { status: "half", detail: `原文已经从云端删掉，但目录那一行还在（点了会读不到）：${why}` };
  }
  if (object === "deleted" && bookRow === "deleted") return { status: "deleted" };
  // 两边现在都是空的（其中一边本来就没东西）＝对用户要的"云上没这一本"这件事，目的达成
  return { status: "gone" };
}

/** 待传账上那一条在界面上要说的那句实话（**唯一出处**：书架那一栏与补发回执读的是这同一只手） */
export function cloudPendingText(item: CloudPendingItem): string {
  if (item.bytesGone) {
    return `《${item.title}》的原文不在这台机器上了（待传清理过）——要上云请重新选一次这本文件`;
  }
  if (item.lastReason === "quota") {
    return `《${item.title}》先不传：云端文件到了 ${formatBytes(CLOUD_FILE_BLOCK_BYTES)} 这道线（免费档共 ${formatBytes(CLOUD_FREE_TIER_FILE_BYTES)}）——云上清过再点「补发」`;
  }
  if (item.lastReason === "bytes_gone") {
    return `《${item.title}》的原文不在这台机器上了（待传清理过）——要上云请重新选一次这本文件`;
  }
  const why = CLOUD_ERROR_TEXT[item.lastReason] ?? "云端没收到这一本";
  return `《${item.title}》还没上云（第 ${item.attempts} 次没成）：${why}`;
}

/** 写腿的回执（toast 与云端那一栏读的都是这一句） */
export function cloudReceiptText(outcome: CloudWriteOutcome, title: string): string | null {
  switch (outcome.status) {
    case "skipped":
      return null;
    case "uploaded":
      return `已把《${title}》传到云端（${formatBytes(outcome.sizeBytes)}）`;
    case "already_there":
      // ㉕-A 的原话：跳过并说清，不许写成"上传成功"
      return `云端已有《${title}》这一本，没重传`;
    case "queued":
      if (outcome.reason === "quota") {
        const used = outcome.usedBytes !== undefined ? formatBytes(outcome.usedBytes) : "接近上限";
        return `《${title}》先不传：云端文件已用 ${used}/${formatBytes(CLOUD_FREE_TIER_FILE_BYTES)}，到 ${formatBytes(CLOUD_FILE_BLOCK_BYTES)} 就停手——云上清过再点「补发」`;
      }
      return `《${title}》还没上云：${outcome.reason === "bytes_gone" ? "原文不在这台机器上了" : CLOUD_ERROR_TEXT[outcome.reason]}——云端那一栏点「补发」`;
    case "failed":
      return outcome.reason === "hash"
        ? `《${title}》没算出内容指纹（这台浏览器给不出这点内存），这一本没上云`
        : `《${title}》没上云：${CLOUD_ERROR_TEXT[outcome.reason]}`;
  }
}
