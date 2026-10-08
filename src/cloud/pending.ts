/**
 * 云端待传队列（口径 ㉖-A＝**失败挂着、手动补发**；制作人 2026-10-09 拍板）。
 *
 * 为什么不自动重试：那朵云的免费档「一周无访问即 paused」，自动退避会把一次暂停刷成一串
 * 没用的红（§21.3）。所以这里只做三件事：**记账、存字节、等人来点「补发」**。
 *
 * 两半分开放在两个库里，各有理由：
 * - **账**（哪本、为什么没成、试了几次）＝`sharedDB.settings` 的 `cloud-pending:${user}`。
 *   它跟着 `cloud-config:`／`cloud-auth:` 一起进了"永不入库、永不下发"那份名单（口径 ㉓），
 *   也进了改名的迁移表——**待传记录里带着书名，不许串到别人书架上**。
 * - **原文字节**＝本用户库的 `cloudPendingBlobs`（几十 MB 的二进制不是"设置"，
 *   而且删用户要连着一起消失）。
 *
 * 三条不许：
 * 1. 不许进上行六类（`sync` 那条主链不碰——这是硬口径「云是可选」的推论）；
 * 2. 不许静默丢账：浏览器存不下字节时（配额满／没登录本库）账**照样记**，只标 `bytesGone`，
 *    界面上那颗「补发」点下去要如实说"这台机器上已经没有这份原文了，请重新选一次这本文件"；
 * 3. 不许成功之后留尾巴：上传与写行都成了才销账＋删字节（先落云再清账，反过来会丢）。
 */

import { sharedDB, getUserDB } from "@/db/database";
import { cloudScopedKey } from "./auth";
import type { CloudErrorKind } from "./client";

const PENDING_PREFIX = "cloud-pending";

/** 失败原因里除了云端的红，还有两格是本机的决定 */
export type CloudPendingReason = CloudErrorKind | "quota" | "bytes_gone";

export interface CloudPendingItem {
  kind: "book";
  /** 本机书架上那一本（账跟着它走，删这本就撤这条待传） */
  novelId: string;
  /** 原文字节的 SHA-256：同时是对象路径与云端那一行的主键 */
  contentHash: string;
  title: string;
  fileName: string;
  fileFormat: "txt" | "epub";
  sizeBytes: number;
  totalChars?: number;
  chapterCount?: number;
  /** 试过几次（只在界面上说一句"第 N 次没成"，不参与任何自动行为） */
  attempts: number;
  lastReason: CloudPendingReason;
  savedAt: number;
  /** 原文字节不在这台机器上了（浏览器存不下／改过用户名）：只能靠重新选文件补 */
  bytesGone?: boolean;
  /**
   * 对象已经传上去了、只差目录那一行（"传成功、写行失败"那一格）。
   * 补发时靠它**跳过重传**——不然要把 21 MB 再上一次天，只为了换云端一句"已经在了"。
   */
  objectUp?: boolean;
}

export const PENDING_STORAGE_KEY = () => cloudScopedKey(PENDING_PREFIX);

// ── 同页面内的通知 ──

type CloudPendingListener = () => void;
const pendingListeners = new Set<CloudPendingListener>();

/**
 * 待传账一落地就喊一声。**这一条必须是页面内的，不是 `broadcast`**：
 * `src/lib/broadcast.ts` 收到自己发的消息会直接丢掉（`message.source === this.tabId`），
 * 它服务的是"另一个标签页重读书架"；而上云失败那一刻人就站在这一页上，等不到第二个标签页。
 * 订阅方拿到的只是一句"账变了"，自己去重读本机那一份——**不许因此多发一发公网请求**（口径 ⑩）。
 */
export function onCloudPendingChanged(listener: CloudPendingListener): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

function notifyCloudPendingChanged() {
  for (const listener of [...pendingListeners]) listener();
}

export async function loadCloudPending(): Promise<CloudPendingItem[]> {
  try {
    const record = await sharedDB.settings.get(PENDING_STORAGE_KEY());
    const value = record?.value as unknown;
    if (!Array.isArray(value)) return [];
    // 一条一条认：某条被老版本或人手写坏（缺 `contentHash`）不该带着整叠待传记录一起消失
    return value.filter((x): x is CloudPendingItem => {
      const item = x as Partial<CloudPendingItem>;
      return item?.kind === "book" && typeof item.contentHash === "string" && typeof item.novelId === "string";
    });
  } catch {
    return [];
  }
}

async function persist(items: CloudPendingItem[]): Promise<void> {
  await sharedDB.settings.put({ key: PENDING_STORAGE_KEY(), value: items });
}

/** 挂上／更新一条待传。同一本再导入一次以最后一次为准（次数归零，因为这是一次新的意图） */
export async function enqueueCloudPending(
  item: Omit<CloudPendingItem, "kind" | "attempts" | "savedAt"> & { attempts?: number },
): Promise<void> {
  const items = await loadCloudPending();
  const next: CloudPendingItem = {
    kind: "book",
    novelId: item.novelId,
    contentHash: item.contentHash,
    title: item.title,
    fileName: item.fileName,
    fileFormat: item.fileFormat,
    sizeBytes: item.sizeBytes,
    totalChars: item.totalChars,
    chapterCount: item.chapterCount,
    attempts: item.attempts ?? 1,
    lastReason: item.lastReason,
    savedAt: Date.now(),
    bytesGone: item.bytesGone,
    objectUp: item.objectUp,
  };
  const at = items.findIndex((i) => i.novelId === next.novelId);
  if (at >= 0) items[at] = next;
  else items.push(next);
  await persist(items);
  notifyCloudPendingChanged();
}

/** 补发再失败：次数加一、原因换新。账不在这里长新条（挂着的还是那一本） */
export async function noteCloudPendingAttempt(novelId: string, reason: CloudPendingReason): Promise<void> {
  const items = await loadCloudPending();
  const hit = items.find((i) => i.novelId === novelId);
  if (!hit) return;
  hit.attempts += 1;
  hit.lastReason = reason;
  hit.savedAt = Date.now();
  await persist(items);
  notifyCloudPendingChanged();
}

/**
 * 销账。**成功路径的唯一出口**，同时也是"用户删了本机这本"的出口：
 * 传成之后不留尾巴；删本机时（㉗-A）也不再往上推一本已经不在书架上的书。
 */
export async function dropCloudPending(novelId: string): Promise<void> {
  const items = await loadCloudPending();
  const hit = items.find((i) => i.novelId === novelId);
  await persist(items.filter((i) => i.novelId !== novelId));
  if (hit) await dropCloudBytes(hit.contentHash);
  notifyCloudPendingChanged();
}

// ── 原文字节 ──

/**
 * 停放待传的原文字节。**返回成功与否，不抛**：这台机器存不下（配额满、或根本没登录本用户库）
 * 的时候，账要照记（第 2 条不许），由调用方把 `bytesGone` 写成实话。
 */
export async function parkCloudBytes(novelId: string, contentHash: string, fileName: string, bytes: ArrayBuffer): Promise<boolean> {
  try {
    await getUserDB().cloudPendingBlobs.put({ hash: contentHash, novelId, fileName, bytes, savedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[cloud] 待传原文存不下（这台机器上没有这份字节，补发要重新选文件）:", e instanceof Error ? e.message : e);
    return false;
  }
}

export async function loadCloudBytes(contentHash: string): Promise<ArrayBuffer | null> {
  try {
    const record = await getUserDB().cloudPendingBlobs.get(contentHash);
    return record?.bytes ?? null;
  } catch {
    // 没登录本用户库＝这台机器上没有待传字节可谈（界面上那一格由 `bytesGone` 说）
    return null;
  }
}

export async function dropCloudBytes(contentHash: string): Promise<void> {
  try {
    await getUserDB().cloudPendingBlobs.delete(contentHash);
  } catch { /* 存不下也就删不掉，不是这一腿的错 */ }
}

/** 待传占了多少本机空间（存储管理那一屏要能说清"还没上云的那些本占了几十 MB"） */
export async function cloudPendingBytesTotal(): Promise<number> {
  const items = await loadCloudPending();
  return items.reduce((sum, i) => sum + (i.bytesGone ? 0 : i.sizeBytes), 0);
}
