/**
 * 「这句话还没说出口」那本账（round 2 批次 1b / R-17 的删除侧，口径 ㊁ 批次 9 把它扩成两半句）
 *
 * 离线时从书架移除一本书：本机已经硬删干净了，但服务器仍认为该用户 joined，云上那五格也照旧活着。
 * 不记账的后果：下一次同步 `joined=true` 会把整本书连同摘要/笔记重新下载回来——删除复活。
 *
 * ㊁ 的形状（制作人 2026-10-12 午「第一格待办要」）：退掉一本要往外说的是**两半句**——
 * - **后端那半句**＝`POST /api/novels/:id/leave`（服务端硬删我名下那六张表）；
 * - **云上那半句**＝按那一枚字节指纹摘掉 `cloud_data` 里我名下那五格（`src/cloud/reconcile.ts` 的 `retreatCloudBook`）。
 * 两半句各记一位，**说完的那半划掉、没说完的那半留着下次再说**，两半都说完了整行才消失。
 *
 * ⚠ 这本账**不是历史**：它记的是"这句话还没说完"，说完就没了——不许拿它当"我删过什么"的存档读，
 * 也不许用它去反推"这台曾经有过哪几本"（㊁ 拆掉 ㊀-C 那条对账腿，正是因为它当时把"这台没有"当成了
 * "这个人不要"；这本账说的永远是**这一台自己说过但还没送达的那一句**）。
 *
 * 旧格式兼容：这批账在 ㊁ 之前是 `string[]`（只有后端那半句）。旧行读出来时 `contentHash` 记空、
 * 云上那半句直接算"说完了"——这台算不出那一本的指纹，那句话永远说不出口，
 * 留在账上只会每趟同步重试到永远（`src/cloud/reconcile.ts` 的 `replayRetreats` 里同一条规矩）。
 */

import { apiFetch } from "@/lib/api-client";
import { userKey } from "@/lib/user-utils";

/** 存进 localStorage 的基名（按用户加后缀，见 `userKey`）。导出给 `deleteUserData` 那份"要清哪些键"的名单共用，避免两处各写一个字面量 */
export const PENDING_LEAVE_KEY = "novel-reader-pending-leave";

/** 一行＝"这台退掉了这一本，还有哪半句没说完" */
export interface PendingRetreat {
  novelId: string;
  /** 那本书的字节指纹＝`cloud_data` 那一列的 `key`；空＝这台算不出它（旧行／从没上过云也没指认过） */
  contentHash: string;
  /** 后端那半句已送达（`leave` 回 2xx／404） */
  leaveSent: boolean;
  /** 云上那半句已送达（那五格摘完，或压根没这五格） */
  cloudSent: boolean;
}

type LegacyEntry = string | Partial<PendingRetreat>;

const normalize = (raw: LegacyEntry): PendingRetreat | null => {
  if (typeof raw === "string") return { novelId: raw, contentHash: "", leaveSent: false, cloudSent: true };
  const novelId = typeof raw.novelId === "string" ? raw.novelId : "";
  if (!novelId) return null;
  const contentHash = typeof raw.contentHash === "string" ? raw.contentHash : "";
  return {
    novelId,
    contentHash,
    leaveSent: raw.leaveSent === true,
    // 没有指纹就没有云上那半句可说（含全部旧格式行）
    cloudSent: raw.cloudSent === true || !contentHash,
  };
};

function read(): PendingRetreat[] {
  try {
    const raw = JSON.parse(localStorage.getItem(userKey(PENDING_LEAVE_KEY)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.map(normalize).filter((x): x is PendingRetreat => !!x && !(x.leaveSent && x.cloudSent));
  } catch {
    return [];
  }
}

function write(rows: PendingRetreat[]): void {
  try {
    localStorage.setItem(userKey(PENDING_LEAVE_KEY), JSON.stringify(rows));
  } catch {
    // 配额满／这台机器拒绝写：最坏退化成"这句话丢了"，不该因此让删除操作本身失败
    console.warn("[sync] 记不下还没说出口的退仓（localStorage 写入失败）");
  }
}

/** 两半句里至少有一半还没说完的行 */
export function getPendingRetreats(): PendingRetreat[] {
  return read();
}

/** 后端那半句还没说出口的那些书（界面那栏「有 N 本没说完」与旧判据读这一枚） */
export function getPendingLeaves(): string[] {
  return read().filter((r) => !r.leaveSent).map((r) => r.novelId);
}

/** 云上那半句还没说出口的那些行（补发挂点读这一枚：`useSyncOrchestration` 的同步那一趟） */
export function getPendingCloudHalves(): PendingRetreat[] {
  return read().filter((r) => !r.cloudSent && !!r.contentHash);
}

/**
 * 退掉一本就先记账，再说那两半句。
 * 必须在**任何一发往外说的手之前**调用——否则那一发压根没打出去就没人知道它没过。
 */
export function enqueuePendingLeave(novelId: string, contentHash: string = ""): void {
  const rows = read();
  if (rows.some((r) => r.novelId === novelId)) return;
  rows.push({ novelId, contentHash, leaveSent: false, cloudSent: !contentHash });
  write(rows);
}

/** 后端那半句说完了（`leave` 成功／404 都算送达：404＝那边压根没这一本，目的已达到） */
export function clearPendingLeave(novelId: string): void {
  const rows = read();
  const row = rows.find((r) => r.novelId === novelId);
  if (!row) return;
  row.leaveSent = true;
  write(rows.filter((r) => !(r.novelId === novelId && r.leaveSent && r.cloudSent)));
}

/**
 * 重导／备份恢复把这本亲手弄回来了 ⇒ 两半句账**整行作废**（第八轮 P1）。
 * 旧形状只 `clearRetired`：旧行（尤其 leaveSent=true、cloudSent=false 的半句）留在账上，
 * `enqueuePendingLeave` 按 novelId 去重挡住新账、补发又过滤 leaveSent ⇒ 重导后再删，
 * 那句 leave 永远说不出口，账号上的 join 回不去。撤销是删除语义自己的另一半。
 */
export function cancelPendingRetreats(novelId: string): void {
  write(read().filter((r) => r.novelId !== novelId));
}

/** 云上那半句说完了（`replayRetreats` 报"真摘成"的那些行；没有格可摘也算说完） */
export function markCloudDelivered(novelIds: string[]): void {
  if (novelIds.length === 0) return;
  const rows = read();
  for (const id of novelIds) {
    const row = rows.find((r) => r.novelId === id);
    if (row) row.cloudSent = true;
  }
  write(rows.filter((r) => !(r.leaveSent && r.cloudSent)));
}

/**
 * #362b：**正在飞**的那几发（键＝`用户键|novelId`）。
 *
 * 一次登录里 `syncJoinedNovels` 会跑两圈（`startSync` 的 `setTimeout` 与服务器回包 `applySyncData`），
 * 而账上那一行要等**每一本自己的往返回来**才由 `clearPendingLeave` 划掉 ⇒ 两圈都读到同一枚非空账 ⇒
 * 同一本 `leave` 打两发（实测探针原文 `TMP_PROBE_LEAVE_COUNT=2`）。
 *
 * 只挡「**同时在飞**」这一形：先后两圈里前一圈没送达时账还留着，第二圈照打（把这一头也挡掉就成了
 * "每页只补一次"那种闸）。键上带身份＝A 身份在飞的那本不许挡住 B 身份同名那本（㊀-D 那一族）。
 * 只在内存、刷新即清 ⇒ 不违反 ㊀-B「不留任何标记」。
 */
const leaveInFlight = new Set<string>();

/**
 * 补发积压的后端那半句（云上那半句由 `src/cloud/reconcile.ts` 的 `replayRetreats` 在同一趟里各自补）。
 * @returns 已送达服务器（可视为说完）的 novelId 列表；网络仍不通时返回空数组，账上原样留着，下一轮同步再说。
 */
export async function flushPendingLeaves(): Promise<string[]> {
  const scope = userKey(PENDING_LEAVE_KEY);
  const pending = getPendingLeaves().filter((id) => !leaveInFlight.has(`${scope}|${id}`));
  if (pending.length === 0) return [];

  const claimed = pending.map((id) => `${scope}|${id}`);
  for (const k of claimed) leaveInFlight.add(k);
  const done: string[] = [];
  try {
    for (const novelId of pending) {
      try {
        const resp = await apiFetch(`/api/novels/${novelId}/leave`, { method: "POST" });
        // 404：服务器上这本书或 join 记录已不存在，目的已达成
        if (resp.ok || resp.status === 404) {
          clearPendingLeave(novelId);
          done.push(novelId);
        }
      } catch {
        break; // 仍然离线，剩下的下一轮再试
      }
    }
  } finally {
    // 没送达的那些**必须**放回去：账还在，先后两圈里后一圈还得再说一遍（那是判据 T4 的第二臂）
    for (const k of claimed) leaveInFlight.delete(k);
  }
  if (done.length) console.log(`[sync] 补发 leave 成功 ${done.length} 本`);
  return done;
}
