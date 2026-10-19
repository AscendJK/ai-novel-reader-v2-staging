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
 * 4. **㉗-A 删本机默认不碰云端**：这一层没有任何"删本机"的入口，销账只清本机那两格账。
 *    2026-10-09 口径 ㉝ 之后，**云端那一侧也没有删除入口**：池子里那一份是全用户共用的，
 *    删它只在管理页（admin）那一档，产品代码里那一族名字由静态判据钉着不许回来（见 `client.ts` 末尾）。
 *
 * 配额闸（§21.5／§23.1）：免费档 1 GB 文件，**按全站合计**换算——制作人的库实测 7 本共 81.5 MB、
 * 最大一本 21.5 MB，所以阈值定在 800 MB（不是估的几百本）：到了线**拒写并明说「已用 X/Y」**，
 * 不许静默截断，也不许悄悄少传一本。
 */

import { formatBytes } from "@/lib/storage-stats";
import { setNovelContentHash } from "@/db/repositories";
import {
  CLOUD_ERROR_TEXT,
  CloudError,
  cloudNovelObjectPath,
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
  | { status: "queued"; contentHash: string; reason: CloudPendingReason; usedBytes?: number; unknownSize?: number }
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

  // ㉜ 第 3 步：指纹一算出来就落到本机那一行。这一格记的是「这些字节是什么」，
  // 与「云上有没有」无关——所以下面无论走到哪条落点（uploaded／already_there／queued）它都已经落好了，
  // 界面与下一次取回都读它。返回 false 只表示本机没有这一本（销账之后才补发那条路），不是错误。
  await setNovelContentHash(target.novelId, contentHash);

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
    // ㉕-A 的幂等问话**排在配额闸之前**（R2-4）：已经在云上那一本也被算进 `usedBytes`，
    // 先算配额就会拿"再传一本"去比线——接近线时重传同一本得到的是「配额」那一句，
    // 而它压根不用传（用户按提示去清云，清完还是这句）。
    const existing = await findCloudBookByHash(cfg, session, contentHash, deps);
    if (existing) {
      await dropCloudPending(target.novelId);
      return { status: "already_there", contentHash };
    }

    const usage = await fetchCloudUsageBytes(cfg, session, deps);
    // 没记录大小的行不能当 0 算（2026-10-15 审查 E3）：按"已记录的那些里最大的一本"估，
    // 一手都没记录时用这一本的体积当单位——够粗，但方向是保守的（宁可拒写，不许悄悄越过免费档）
    const unknownUnit = Math.max(usage.maxKnownBytes, buffer.length);
    const projected = usage.usedBytes + usage.unknownSize * unknownUnit + buffer.length;
    if (projected > CLOUD_FILE_BLOCK_BYTES) {
      const outcome = await fail("quota");
      return outcome.status === "queued"
        ? { ...outcome, usedBytes: usage.usedBytes, unknownSize: usage.unknownSize }
        : outcome;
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

/** 待传账上那一条在界面上要说的那句实话（**唯一出处**：书架那一栏与补发回执读的是这同一只手） */
export function cloudPendingText(item: CloudPendingItem): string {
  if (item.bytesGone) {
    return `《${item.title}》的原文件已不在这台设备上——要上传到云端，请重新选择一次这本书的文件`;
  }
  if (item.lastReason === "quota") {
    return `《${item.title}》暂时不上传：云端文件已达 ${formatBytes(CLOUD_FILE_BLOCK_BYTES)} 上限（免费额度共 ${formatBytes(CLOUD_FREE_TIER_FILE_BYTES)}）——清理云端空间后再点「补发」`;
  }
  if (item.lastReason === "bytes_gone") {
    return `《${item.title}》的原文件已不在这台设备上——要上传到云端，请重新选择一次这本书的文件`;
  }
  const why = CLOUD_ERROR_TEXT[item.lastReason] ?? "云端没有收到这一本";
  return `《${item.title}》还没上传到云端（已重试 ${item.attempts} 次未成功）：${why}`;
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
        // 有行没记录大小时这个数算不准：说出来，别让人拿一个偏小的数去决定"还能装几本"（R2-5）
        const unsure = outcome.unknownSize ? `（另有 ${outcome.unknownSize} 本云端没记录大小，按已记录的最大一本估）` : "";
        return `《${title}》暂时不上传：云端空间已用 ${used}/${formatBytes(CLOUD_FREE_TIER_FILE_BYTES)}${unsure}，达到 ${formatBytes(CLOUD_FILE_BLOCK_BYTES)} 就停止上传——清理云端空间后再点「补发」`;
      }
      return `《${title}》还没上传到云端：${outcome.reason === "bytes_gone" ? "原文件已不在这台设备上" : CLOUD_ERROR_TEXT[outcome.reason]}——可在书架的云端区块点「补发」`;
    case "failed":
      return outcome.reason === "hash"
        ? `《${title}》没能计算内容标识（这台设备的浏览器内存不足），这一本没有上传`
        : `《${title}》没能上传到云端：${CLOUD_ERROR_TEXT[outcome.reason]}`;
  }
}
