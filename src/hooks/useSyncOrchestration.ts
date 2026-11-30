import { useCallback, useRef, useState } from "react";
import { useNovelStore } from "@/stores/novel-store";
import { useSummaryStore } from "@/stores/summary-store";
import { useAPIStore } from "@/stores/api-store";
import { useUIStore, rehydrateUIPrefs } from "@/stores/ui-store";
import { rehydrateTTSPrefs } from "@/stores/tts-store";
import { rehydrateRAGPrefs } from "@/stores/rag-store";
import { useRAGStore } from "@/stores/rag-store";
import { loadAllNovels, loadSummaries, cleanupDeletedRecords, deleteUserData, loadNovel } from "@/db/repositories";
import { getUserDB, setCurrentUser, deleteUserDB } from "@/db/database";
import { shouldDownloadNovel, shouldDeleteLocalNovel, rekeyNovelOwnedRows } from "@/sync/novel-reconciliation";
import { syncClient } from "@/sync/sync-client";
import { logoutNoticeText } from "@/sync/logout-notice";
import { flushPendingLeaves, getPendingCloudHalves, markCloudDelivered } from "@/sync/pending-leave";
import { isRetired, markRetired, pruneRetired } from "@/sync/retired-books";
import { markSeen, pruneSeen, wasSeen } from "@/sync/seen-on-server";
import { clearMissingOnServer, setMissingOnServer } from "@/sync/server-missing";
import { reuploadNovelToServer } from "@/sync/reupload-novel";
import { replayRetreats } from "@/cloud/reconcile";
import { getLiveSession, loadCloudConfig } from "@/cloud/auth";
import { pullCloudProgress } from "@/cloud/progress";
import { pullCloudCells } from "@/cloud/cell";
import { pullCloudStacks } from "@/cloud/stack";
import { flushUnsent } from "@/cloud/unsent";
import { resetCloudSchedules } from "@/cloud/reset-schedules";
import { gatherChanges, applyServerData, fromFarFuture } from "@/sync/sync-bridge";
import type { SyncData } from "@/sync/types";
import { apiFetch, getEffectiveServerUrl } from "@/lib/api-client";
import { broadcast } from "@/lib/broadcast";
import { getAiRunning } from "@/lib/ai-state";
import { cancelAllAiTasks } from "@/lib/ai-task-queue";
import { dedupSummaries } from "@/lib/dedup-utils";
import { downloadModel } from "@/rag/model-loader";
import { showToast } from "@/lib/toast-store";
import { addLocalUser, removeLocalUser, getLocalUsers, renameUserScopedSettings } from "@/db/repositories";

interface SyncOrchestrationOptions {
  onSyncReady: () => void;
  setLocalUsers: (users: string[]) => void;
}

/** 自动搬完正文之后紧跟着拉的那五格（顺序＝下面 `Promise.allSettled` 那一串，只用来把日志对上名字） */
const CLOUD_PULL_KINDS = ["progress", "notes", "summaries", "maps", "graphs"] as const;

/** 那一格并进来多少条：进度／笔记／摘要报 `applied`，地图／图谱整叠换报 `added`＋`replaced`。只进控制台日志 */
function pullApplied(v: unknown): number {
  const s = v as { applied?: number; added?: number; replaced?: number };
  return s.applied ?? (s.added ?? 0) + (s.replaced ?? 0);
}

export function useSyncOrchestration({ onSyncReady, setLocalUsers }: SyncOrchestrationOptions) {
  const addNovel = useNovelStore((s) => s.addNovel);
  const setSummaries = useSummaryStore((s) => s.setSummaries);
  const syncStarted = useRef(false);
  const kickedRef = useRef(false);
  /**
   * 甲（制作人 2026-10-12「选方案甲自动同步」）那五格的**预算水位**：这个用户名在**这一页**已经拉过就没有。
   * 只在内存里，刷新即清、不落任何存储 ⇒ 不违反 ㊀-B「不留任何标记」（它记的是"这一页这一位还没拉过"，
   * 不是"这台曾经拉过什么"）。没有它＝登录那一趟与紧随其后的 `startSync` 各打五发＝十发，那不是甲批的量。
   */
  const cloudPullDoneFor = useRef<string | null>(null);
  /**
   * #362 乙：**正在补说**的那几本（键＝`身份|书`）。一次登录里 `syncJoinedNovels` 会跑两圈
   * （`startSync` 的 `setTimeout` 与服务器回包 `applySyncData`），而账上那一行要等整趟网络往返回来
   * 才由 `markCloudDelivered` 划掉 ⇒ 两圈都读到同一枚非空账 ⇒ 云上那一本名下那些格被摘两遍
   * （真云台架数到的就是两发逐字相同的 `DELETE cloud_data`）。
   * 只挡「同时在飞」那一形：**先后两圈照补**（前一圈报了没说完，后一圈还得说），所以它不是"每页一次"那种闸
   * ——那一种（甲）会把合法的第二回一起削掉。判据 T3 那两臂一臂钉这个、一臂钉那个。
   * 与 `cloudPullDoneFor` 同样只在内存：刷新即清＝不违反 ㊀-B「不留任何标记」。
   */
  const cloudReplayInFlight = useRef<Set<string>>(new Set());
  /**
   * H7：那个「架上有、服务器上没有」的确认框**每一页每个身份只弹一次**（在内存里，刷新即清——
   * 不违反 ㊀-B「不留任何标记」）。定时器那一趟压根不弹：人可能不在，弹窗会把阅读打断。
   */
  const askedMissing = useRef<string | null>(null);
  /**
   * 服务器明确拒绝时的原因，交给登录界面那行红字（`UsernameLogin.tsx` 的 `error` prop）。
   * 放在这里而不是 AppLayout 自己 setState：知道"为什么被拒"的是本文件的登录流程，而红字
   * 只在登录界面还挂着的时候有用——另一条退出路径（回滚到上一个身份）会立刻关掉登录门，
   * 那句话递过去没人看见，所以那条仍走弹窗。
   */
  const [loginError, setLoginError] = useState<string | null>(null);
  /** 删本地用户时"被另一个标签页挡着"的那个用户名；null＝没被挡（见 handleDeleteUser 里的 1.5 秒） */
  const [deleteBlocked, setDeleteBlocked] = useState<string | null>(null);

  const handleKicked = useCallback(async (kickedUser: string, reason: "kicked" | "join_404" = "kicked") => {
    if (kickedRef.current) return;
    kickedRef.current = true;
    // 两种"下线"要说两句实话（2026-11-30 真浏览器场景测试发现）：
    // ① kicked＝真的被另一台设备顶掉；
    // ② join_404＝服务器上根本没有这个用户名（离线时建的本机账号 / 管理端删号）。
    //    旧形状一律说「已在另一设备登录」——对 ② 是假话，用户会去另一台设备找原因。
    // 行为一律不变（清会话 + 重载），只把话说明白；自愈仍然只 join、绝不 create（P1#3）。
    alert(logoutNoticeText(reason));
    // 注意：不清除 sync-clientId —— 保留设备标识，重新登录时会被识别为
    // 已知设备（与 sync-client.ts handleKicked 的意图一致），避免服务器
    // knownDevices 残留旧记录、重登变成"新设备"。
    ["sync-username", "sync-token",
     `novel-reader-last-sync-time:${kickedUser}`,
     "sync-auto-offline",
    ].forEach((k) => localStorage.removeItem(k));
    window.location.reload();
  }, []);

  /**
   * 后端那一整趟：补发待办 → 列账号书单 → 认亲 → 照 `joined` 名单把本机缺的正文搬下来。
   * `bootTrip`＝这一趟是**开机／登录那一趟**（`startSync` 与 `handleLogin` 里那几处），不是定时器／服务器推送那一趟。
   * 只有带这个标记的那一趟才允许在"一本都没搬"时去拉云上那五格（甲；预算见 `cloudPullDoneFor`）。
   */
  const syncJoinedNovels = useCallback(async (opts?: { bootTrip?: boolean }) => {
    try {
      const username = localStorage.getItem("sync-username");
      if (!username) return;

      // 先补发积压的 leave，再拉服务器列表：否则这次拉回来的 joined=true 会
      // 在同一次流程里就把用户早已删掉的书重新下载（R-17）
      await flushPendingLeaves();

      // ㊁ 规则②：云上那半句也在这一趟补（同一本待办账，两半句各记一位，说完即消失）。
      // 排在拉服务器列表**前面**是设计好的：下面那一圈"照账号名单搬书"要按 `joined` 起手，
      // 刚摘掉的那几格不许被同一趟再当新增搬回来。这只手不抛、闸在它自己那层（`openCloudGate`），
      // 但这一趟不许因为云上没连上就打断后端那一整条同步。
      const cloudHalves = getPendingCloudHalves().filter((r) => !cloudReplayInFlight.current.has(`${username}|${r.novelId}`));
      if (cloudHalves.length > 0) {
        for (const r of cloudHalves) cloudReplayInFlight.current.add(`${username}|${r.novelId}`);
        try {
          const replayed = await replayRetreats({}, cloudHalves);
          if (replayed.delivered.length > 0) markCloudDelivered(replayed.delivered.map((r) => r.novelId));
        } catch (e) { console.warn("[cloud] 退仓云上那半句补发异常（不打断后端同步）:", e); }
        finally {
          // 没说成的那些行**必须**从这一格放回去：账还在，先后两圈里后一圈还得再说一遍（那是判据 T3 的第二臂）
          for (const r of cloudHalves) cloudReplayInFlight.current.delete(`${username}|${r.novelId}`);
        }
      }

      const resp = await apiFetch(`/api/novels?username=${encodeURIComponent(username)}`);
      if (!resp.ok) return;
      const list: Array<{ id: string; title: string; author?: string; fileName: string; fileFormat: string; totalChars: number; chapterCount: number; contentHash?: string | null; createdAt: number; updatedAt: number; joined?: boolean }> = await resp.json();

      const serverNovelIds = new Set(list.map((n) => n.id));

      const safeGetDB = () => {
        // 身份换过（别的标签页登了别人）⇒ 这一趟整个作废（R3-9）：下面每落到一处都要重新取库，
        // 不夹这道闸的话，在飞的那一圈会把**上一位的书**写进新用户的库与书架。
        if (localStorage.getItem("sync-username") !== username) return null;
        try {
          const db = getUserDB();
          if (!db.isOpen()) return null;
          return db;
        } catch {
          return null;
        }
      };

      let udb = safeGetDB();
      if (!udb) return;

      const localNovels = await udb.novels.toArray().catch(() => []);
      // 认亲只认字节指纹（制作人 2026-10-10 拍「乙」＝把按名字猜那道闸整个摘掉）。
      // 老口径按 `title`＋`totalChars` 认，两把尺都是软的：名字可以相同而内容不同，而
      // 一旦认错，本地章节被改键成与服务器同 id、相互覆盖，摘要/笔记/地图/图谱全部归并过去，
      // 数据找不回来。丁之后 `novelId` 本身就是那份字节的 sha256，身份有硬的了就不再用猜的。
      // **已批的固有代价**：升级前那几本没记 `contentHash` 的行不再认亲 ⇒ 同一本书可能两张卡
      // 并存、后端多一份同名行；出路＝「指认原文件」从原文件补一次指纹（文档 §43 乙＋丙）。
      const serverHashMap = new Map<string, string>();
      for (const n of list) {
        if (n.contentHash && !serverHashMap.has(n.contentHash)) serverHashMap.set(n.contentHash, n.id);
      }

      // ── H7（2026-10-15 夜制作人拍「可以扩」）：**架上有、服务器上没有**那几本 ──────────────
      // 判据要分得开两种"服务器上没有"：①**还没上传过**（刚导入、当时后端不在）⇒ 照旧自动补传（下面那一圈）；
      // ②**见过它在名单里、现在没了** ⇒ 被（管理页）删过 ⇒ **问用户一次**。
      // 分不开就会误伤前者：把"刚导入还没传上去"的书当成"被删过"，从此永远不推。
      pruneSeen(new Set(localNovels.map((l) => l.id)));   // 那枚账只留本机书架上还存在的（不无限长）
      markSeen([...serverNovelIds]);                       // 这一趟名单里的都记一笔"见过"
      /**
       * 收一次「这台退过它」那笔账（R4-5）：**两处都没有它了才划掉**——
       * ①服务器仍说这本 `joined`（＝"刚在这台删掉、别被在飞的同步搬回来"那一形：①臂）；
       * ②本机书架上还有它（＝H7 的【取消】：用户说了"这台不推它"，账得一直留着挡住补传与 payload）。
       * 任一条成立就留着。
       *
       * ⚠ **10-14 那一版只按①收**（`list.filter(n => n.joined === true)`），而 H7 的目标书恰恰是
       * "服务器名单里**压根没有**它"（管理页硬删就是那一形）⇒ 那笔账下一趟就被抹掉：
       * 「取消」失效、这本被重新推回后端（用户那次决定被静默盖掉）、它名下的行也重新进 payload。
       * 两个功能打架的根子在这儿——R4-5 那版不知道这笔账后来会有第二个职责（H7 的"不要它了"）。
       */
      pruneRetired(new Set([
        ...list.filter((n) => n.joined === true).map((n) => n.id),
        ...localNovels.map((l) => l.id),
      ]));
      // 两篮子分清楚：
      //  · `knownMissing`＝"服务器上确实没有它"的全部（见过 + 名单里没有）——**书架那一行读的是它**。
      //    注意**不能**在这里剔掉"退役"的：用户点过【取消】之后那本正是退役的，剔掉＝把书架那条可逆入口弄没。
      //  · `toAsk`＝还没答过的那几本（没退役的）——只有它进确认框。
      /** 这一趟已经由那个确认框补传过的（下面那一圈别再传第二遍：判据②抓到过重复） */
      const handledByDialog = new Set<string>();
      const knownMissing = localNovels.filter((l) => !serverNovelIds.has(l.id) && wasSeen(l.id));
      const toAsk = knownMissing.filter((l) => !isRetired(l.id));
      setMissingOnServer(knownMissing.map((l) => l.id));
      if (opts?.bootTrip === true && toAsk.length > 0 && askedMissing.current !== username) {
        askedMissing.current = username;
        const titles = toAsk.slice(0, 5).map((l) => `《${l.title}》`).join("、")
          + (toAsk.length > 5 ? ` 等 ${toAsk.length} 本` : "");
        const yes = window.confirm(
          `这 ${toAsk.length} 本在你书架上、但服务器上已经没有：${titles}\n\n` +
          `要把它们补上去吗？补的是【服务器】那一份：书与章节（云上那一份要另外补——\n` +
          `到设置→云端书库那一栏按「指认原文件」把原文件再选一次）。\n\n` +
          `点【取消】＝这次不补：这台之后也不会偷偷把它们推上去，想补随时在书架那一行点「补上去」。`,
        );
        if (yes) {
          let done = 0;
          for (const l of toAsk) {
            const r = await reuploadNovelToServer(l.id).catch(() => ({ ok: false, hashDropped: false }));
            if (r.ok) { done += 1; handledByDialog.add(l.id); }
          }
          if (done > 0 && toAsk.length === knownMissing.length) clearMissingOnServer();  // 全补上了才清那行读数
          if (done > 0) showToast(`已把 ${done} 本补回服务器`, "success");
        } else {
          // 取消＝"这台不要它了"：复用现成的退役记号 ⇒ 搬书时跳过（现成）＋**它名下的行也不再往服务器推**
          // （`sync-bridge.ts` 的 gatherChanges 按这枚记号过滤）——那正是"删不干净"那条复活路径。
          for (const l of toAsk) markRetired(l.id);
        }
      }

      for (const local of localNovels) {
        // R6A-6：圈内每轮迭代过身份闸——上传/认亲是慢 await，中途别的标签页换了人，
        // 旧 udb 的后续迭代会把上一位的书/进度写进新用户的库与 store（R3-9 同族）。
        if (localStorage.getItem("sync-username") !== username) {
          console.warn("[sync] 认亲/补传圈中途换了身份，剩余的本地书这一趟不再处理");
          break;
        }
        if (serverNovelIds.has(local.id)) continue;
        // H7：**这台说过不要它了**（用户点过【取消】，或这台刚把它删了）⇒ 不补传。
        // 少了这一句，取消之后下面那条"本机有、名单里没有 ⇒ 补传"照样会把它传回去（判据③抓到过）。
        if (isRetired(local.id)) continue;
        // 上面那个确认框刚刚传过的，别再传第二遍（同一趟两发同样的载荷）
        if (handledByDialog.has(local.id)) continue;
        try {
          const serverId = local.contentHash ? serverHashMap.get(local.contentHash) : undefined;
          if (serverId) {
            const oldId = local.id;
            const chapters = await udb.chapters.where("novelId").equals(oldId).toArray();
            // A5：重键会把章节 id 换掉（`${serverId}-ch${index}`），正文那张表按 id 存 ⇒
            // 必须同一次事务里跟着换键。漏这一发的症状是"书名换了、点开每章都是空白页"。
            const bodies = new Map(
              (await udb.chapterBodies.where("novelId").equals(oldId).toArray()).map((b) => [b.id, b.content] as const),
            );
            const summaries = await udb.summaries.where("novelId").equals(oldId).toArray();
            const notes = await udb.notes.where("novelId").equals(oldId).toArray();
            const maps = await udb.maps.where("novelId").equals(oldId).toArray();
            const graphs = await udb.graphs.where("novelId").equals(oldId).toArray();
            await udb.transaction("rw", [udb.novels, udb.chapters, udb.chapterBodies, udb.summaries, udb.notes, udb.maps, udb.graphs], async () => {
              await udb!.novels.delete(oldId);
              await udb!.chapters.where("novelId").equals(oldId).delete();
              await udb!.chapterBodies.where("novelId").equals(oldId).delete();
              // 章节 id 重键的同时必须重写 summaries/notes 的 chapterId——否则
              // 章节级摘要/笔记指向旧 id，按章节查询全部落空
              const chapterIdMap = new Map<string, string>();
              for (const ch of chapters) {
                const newChapterId = `${serverId}-ch${ch.index}`;
                chapterIdMap.set(ch.id, newChapterId);
                await udb!.chapters.put({ ...ch, novelId: serverId, id: newChapterId });
                await udb!.chapterBodies.put({ id: newChapterId, novelId: serverId, content: bodies.get(ch.id) ?? "" });
              }
              const remapChapterId = (oldChapterId: string | undefined) =>
                oldChapterId ? chapterIdMap.get(oldChapterId) : undefined;
              for (const s of summaries) {
                const mapped = remapChapterId(s.chapterId);
                await udb!.summaries.put(mapped ? { ...s, novelId: serverId, chapterId: mapped } : { ...s, novelId: serverId });
              }
              for (const n of notes) {
                const mapped = remapChapterId(n.chapterId);
                await udb!.notes.put(mapped ? { ...n, novelId: serverId, chapterId: mapped } : { ...n, novelId: serverId });
              }
              await rekeyNovelOwnedRows(udb!.maps, maps, serverId, "maps");
              await rekeyNovelOwnedRows(udb!.graphs, graphs, serverId, "graphs");
              // novels 行必须重键写入（旧实现只删不写，靠下载分支兜底补回；
              // 现在"novels 缺失但章节在"已改判为用户已删，缺口必须在此补上，
              // 否则认亲后的书永远进不了书架）
              await udb!.novels.put({ ...local, id: serverId });
            });
            const { readingPositions } = useNovelStore.getState();
            const oldPos = readingPositions[oldId];
            if (oldPos) {
              const newChapterId = `${serverId}-ch${oldPos.chapterIndex}`;
              useNovelStore.getState().saveReadingPosition(serverId, newChapterId, oldPos.chapterIndex, undefined, oldPos.chapterOffset);
              const latestPositions = { ...useNovelStore.getState().readingPositions };
              delete latestPositions[oldId];
              useNovelStore.setState({ readingPositions: latestPositions });
            }
            await apiFetch(`/api/novels/${serverId}/join`, { method: "POST" })
              .catch(() => {});
            continue;
          }

          const up = await reuploadNovelToServer(local.id);
          // 后端收下了这本、但没能把内容指纹记下（形状不对⇒落 NULL）时要说出来（2026-10-15 审查 E9）：
          // 静默丢等于这本在云端永远挂不住那一格，而界面上一个字都没有
          if (up.ok && up.hashDropped) showToast(`《${local.title}》已上传到后端，但内容指纹没被收下——它在云端那一格会挂不上`, "warn");
        } catch { /* upload failed, will retry next sync */ }
      }

      const currentNovelId = useNovelStore.getState().currentNovel?.id;
      const unjoinedServerNovels = list.filter((n) => !n.joined && serverNovelIds.has(n.id));
      for (const sn of unjoinedServerNovels) {
        if (sn.id === currentNovelId) continue;
        // R4-5 的另一半（坑 274 点名过的那一处）：这台**退过**它就别替它恢复 join。
        // "本机还有这一行"在退过之后只可能来自**用户自己明确弄回来**（重新导入／从云端取回／
        // 按书架上那颗「补上去」），那三条路都会先 `clearRetired` ⇒ 记号还在＝这不是用户的决定，
        // 同步这一趟替他把账号上的 join 恢复回来，等于把那次【取消】静默盖掉（H7 那条真 bug 同族）。
        if (isRetired(sn.id)) continue;
        const existsLocally = localNovels.find((l) => l.id === sn.id);
        if (!existsLocally) continue;
        // 安全策略：本地已有完整数据的小说绝不自动删除。
        // 历史教训：join 请求是 fire-and-forget，后端重启/网络闪断/join 接口异常
        // 都会导致服务器 joined=false 而本地数据完整。此前此处会 deleteNovel 软删
        // 本地副本，导致小说连同章节目录/摘要/笔记/地图/图谱全部丢失且不会重新
        // 下载。现在只尝试幂等恢复 join，无论成败都保留本地数据，下次同步再试。
        if (!shouldDeleteLocalNovel()) {
          try {
            const joinResp = await apiFetch(`/api/novels/${sn.id}/join`, { method: "POST" });
            if (joinResp.ok) continue; // 恢复成功，保留本地副本
            // 第八轮 P1：410＝账号级删除的墓碑（server/routes/novels.js join）。这台的副本
            // 不是用户"弄回来的"（retired 没记），但账号已经说过了不要——照 retired 口径
            // 记上停掉这台的自动恢复；显式导入/书库手动加入（带 rejoin:true）才会回来。
            if (joinResp.status === 410) { markRetired(sn.id); continue; }
            // join 失败（如服务器 404/500）：保留本地副本，不删除，下次再试
          } catch {
            // 服务器不可达：保留本地副本，不删除，下次再试
          }
        }
      }

      // **㊁ 第二格（制作人 2026-10-12 午「新设备自动搬」）：卡＝并集，同步里不许有 `leave` 这一发。**
      // ㊀-C 那条对账腿（`joined` 而这台的清单里没有 ⇒ 发 leave）整条拆掉。拆的理由是读出来的，不是推的：
      // `user_novels` 的主键是 `(username, novel_id)`（`server/database.js:53`）＝**账号级、没有设备这一维**，
      // 所以"这台没有这本"传到后端只剩一种翻译："这个账号没有这本"——而 `leaveNovel`（`:343-351`）
      // 是硬删我这个用户名下那六张表。后果：**第二台设备第一次同步就把老设备在这个账号后端的
      // 笔记／摘要／地图／图谱／进度抹掉**，且推送是增量的（`sync-client.ts:301` `gatherChanges(lastSyncTime)`），
      // 抹掉的老笔记永远回不来。「这台」永远不能替「这个人」做这个决定。
      // ⇒ 划卡的唯一入口＝**删除那一刻那一发**（`BookSelect.handleDelete`）＋它的待办补发（`flushPendingLeaves`，
      //   就在这一趟的最前面：那句话是"还没说出口"，说完即消失，不是"我删过什么"的存档）。
      // 于是这里只剩一条规矩：`joined` 而本机没有 ⇒ 按名单搬下来（第一次登录与第二趟**同一条**，
      // ㊀ 里"甲"那道一次性的闸与"空书架不对账"那道护栏都随之消失——不再比对，就没有可比对错的两样东西）。
      // 「在架」有两种长相：本机有同 id 的行，或本机某行与它同一枚字节指纹（认亲那条腿负责把前者并成后者）
      const shelfHashes = new Set(localNovels.map((n) => n.contentHash).filter((h): h is string => !!h));
      /** 这一趟真往本机落了正文的书（新搬的＋自愈重下的）。下面那五格的取回只跟着它跑，一本都没搬就一发都不出 */
      const movedDown: string[] = [];

      for (const sn of list) {
        if (!sn.joined) continue;
        // 这台退过这本就别搬（R4-5）：删除那一发的 `leave` 是 fire-and-forget，而这份名单是**这趟开头**
        // 拉的 —— 删除落在这趟中间时名单还写着 `joined: true`，不夹这道闸就会把刚删掉的书下载回来，
        // 紧接着下面"`!joined` 且本机有 ⇒ 恢复 join"那条又把它在服务器上重新 join（真后端台架 R-B4）。
        if (isRetired(sn.id)) continue;
        udb = safeGetDB();
        if (!udb) break;
        const existing = await udb.novels.get(sn.id).catch(() => null);
        // A5（2026-10-15 夜量的那格）：**服务器那行的 `content_hash` 空着、而这台有** ⇒ 这一趟顺手补一次。
        // 起因是"指认原文件"那一刻那一发 `PATCH /api/novels/:id/hash` 可能赶上后端不在，
        // 而界面上当时写的是「下次同步会自己再补一次」——这句话要有这条腿才算真的
        // （同一份字节重新导入会走认亲、压根不再上传，所以没有"下次上传"那一说）。
        // 判据就在名单里（`listNovelsWithUserStatus` 带 `contentHash`）：补上即停 ⇒ 幂等、不白打公网。
        // 只认 64 位十六进制：老行／脏数据打成每趟一发 400 是白刷（后端 `sanitizeContentHash` 只收那个形状）。
        if (existing?.contentHash && !sn.contentHash && /^[0-9a-f]{64}$/.test(existing.contentHash)) {
          try {
            const patchResp = await apiFetch(`/api/novels/${sn.id}/hash`, {
              method: "PATCH",
              body: JSON.stringify({ contentHash: existing.contentHash }),
            });
            if (patchResp.ok) console.log(`[sync] 后端那一格的指纹补上了：《${sn.title}》`);
          } catch (e) { console.warn("[sync] 补后端指纹那一发没成（下次同步再试）:", e); }
        }
        const onShelf = !!existing || (!!sn.contentHash && shelfHashes.has(sn.contentHash));

        if (onShelf && existing) {
          // 本地已有记录：检查章节完整性。若章节全部缺失或被软删（历史误删
          // 或导入异常），视为数据损坏，从服务器重新下载恢复（覆盖写入会
          // 物理清除 deleted 标记）。目录因此可以自愈，无需用户重新导入。
          const localChapters = await udb.chapters
            .where("novelId").equals(sn.id).toArray().catch(() => []);
          if (!shouldDownloadNovel(existing, localChapters)) continue; // 正常，跳过
          console.warn(`[sync] novel ${sn.id} 本地章节缺失或已软删，从服务器重新下载恢复`);
          // 两份字节指纹都在而不同 ⇒ 谁也不盖谁（本机手里才是这份字节；后端那一枚按 fill-once 也改写不了），
          // 只在控制台点名：这一形今天没有界面可说，`admin.html` 那一栏「字节指纹」看得见后端那枚
          if (existing?.contentHash && sn.contentHash && existing.contentHash !== sn.contentHash) {
            console.warn(`[sync] 《${sn.title}》本机指纹 ${existing.contentHash.slice(0, 12)}… 与服务器那枚 ${sn.contentHash.slice(0, 12)}… 不同，本机那份留着`);
          }
        }
        const chResp = await apiFetch(`/api/novels/${sn.id}/chapters`);
        if (!chResp.ok) continue;
        const chapters = await chResp.json();
        udb = safeGetDB();
        if (!udb) break;
        await udb.transaction("rw", udb.novels, udb.chapters, udb.chapterBodies, async () => {
          await udb!.novels.put({
            id: sn.id, title: sn.title, author: sn.author,
            fileName: sn.fileName, fileFormat: sn.fileFormat as "txt" | "epub",
            totalChars: sn.totalChars,
            // 这一发是整行覆盖：不带上字节指纹，自愈重下之后这本书就再也挂不上云端那一格
            //（`pushNovelCell` 与 `pullCloudCells` 都只认 `contentHash`，不看 `id`）。
            // 本机有 ⇒ 留本机的（这份字节在这台上）；本机没有 ⇒ 采纳后端那枚（旧行补指纹的出路）
            contentHash: existing?.contentHash ?? sn.contentHash ?? undefined,
            createdAt: sn.createdAt, updatedAt: sn.updatedAt || Date.now(),
          });
          // 覆盖写入：物理清除可能存在的 deleted 软删标记（正文那张表要一起清，否则留下上一代的正文）
          await udb!.chapters.where("novelId").equals(sn.id).delete();
          await udb!.chapterBodies.where("novelId").equals(sn.id).delete();
          for (const ch of chapters) {
            // A5：目录行＋正文两张表，同一个事务（少一边＝点开是空章）
            await udb!.chapters.put({
              id: ch.id, novelId: sn.id, index: ch.index,
              title: ch.title,
              startOffset: ch.startOffset ?? 0, endOffset: ch.endOffset ?? ch.content?.length ?? 0,
            });
            await udb!.chapterBodies.put({ id: ch.id, novelId: sn.id, content: ch.content ?? "" });
          }
        });
        addNovel({ ...sn, contentHash: sn.contentHash ?? undefined, chapters, chapterCount: chapters.length, fileFormat: sn.fileFormat as "txt" | "epub" });
        movedDown.push(sn.id);
      }

      // **㊁ 批次 10（制作人 2026-10-12 午「第二格：新设备自动搬整架」）：搬完正文当场把那五格也拉下来。**
      // 三条下云腿全都拿"本机书架上有没有这本"起手（`cell.ts:320`／`stack.ts:224`／`progress.ts:219`
      // 先按 `db.novels` 建"指纹→本机 id"表），本机还没这本时它们只数一枚 `orphan`、一个字不写
      // ⇒ 这一发必须排在上面那一圈**之后**，否则"自动搬整架"搬回来的是一本**空书**：正文在，
      // 进度／笔记／摘要／地图／图谱全空，那五样还要读者再点一次『读取云端书库』才落进来。
      // 顺带钉住他认过的固有代价②：**卡＝并集 ⇒ 一台导入／取回的书会出现在这个账号的所有设备上**，
      // 连带那一本名下的五格也一起搬到这台——这是"新设备自动搬"的另一面，不是这一改的副作用。
      // 三条取舍：①**触发条件（制作人 2026-10-12「选方案甲自动同步」）**＝`这一趟真搬下来过正文` **或** `这一趟是开机／登录那一趟、
      //   而这个身份在**这一页**还没拉过`。甲补的是那一条形：登录门是 `fixed inset-0`，云端设置在后端登录**之前**点不到
      //   ⇒ "先登录后端、之后才开云端"的那台新设备，架上那本在旧口径下永远不会自己补齐那五格（要读者点一次『读取云端书库』）。
      //   他认下的固有代价＝**每趟开机多五发公网 GET（全读、零写）**＋**云上较新那份会悄悄换掉这台没点过的东西**（地图／图谱是整叠换）。
      //   预算因此钉死＝每个身份每一页一次（`cloudPullDoneFor` 只在内存里，刷新即清＝不违反 ㊀-B「不留任何标记」）；
      //   定时器／服务器推送那一趟**不带 `bootTrip`**：甲批的是每趟开机五发，不是每趟同步五发。
      // ②`preferences` 那一格**不在这里**——它不属于任何一本书、换它要另过一道"谁的口味更新"的判断，
      //   放在自动搬里等于开机就悄悄盖掉这台读者的界面（判据在期末那一档）；
      // ③五格各走各的（`allSettled`）：第一发红不许把后面四格一起带走，更不许打断后端那一整条同步；
      // ④红了**不在这一趟补第二发**——下一次开机／下一次同步再试（冷 boot 那五发会撞 `AbortSignal.timeout`，
      //   浏览器层 BC34 量的就是"下一趟真能补上"；在这里自旋＝把读者的开机变成一场赌局）。
      // 后端那一整条断掉（列书单不 ok、库没绑上）时这一发跟着一起不跑：那一趟连"本机有哪几本"都没对齐，
      // 五发留给下一趟开机（判据 T3C 最后一条把它钉成规矩，不是顺手的结果）。
      // 还有一格要说清的**限制**（不是这一改带来的）：书架那一片是 IndexedDB 的快照
      // （`BookSelect.tsx:99` 的 `savedNovels` 只在挂载与换身份时重读），同步途中搬下来的那本要下一次刷新才上屏。
      // 真新设备第一次登录后端碰不到它（那一趟跑在书架挂载之前），`broadcast.send` 又天生只通知别的标签页
      // ⇒ 在本机开着的时候插一次局部重绘要动跨标签页那套语义，这一批不做，记在文档 §19。
      const 拉那五格 = movedDown.length > 0 || (opts?.bootTrip === true && cloudPullDoneFor.current !== username);
      if (拉那五格) {
        try {
          const cloudCfg = await loadCloudConfig();
          if (cloudCfg.enabled === true) {
            const live = await getLiveSession(cloudCfg);
            if (live.ok) {
              cloudPullDoneFor.current = username;
              const creds = { cfg: cloudCfg, session: live.session };
              const settled = await Promise.allSettled([
                pullCloudProgress({}, creds),
                pullCloudCells("notes", {}, creds),
                pullCloudCells("summaries", {}, creds),
                pullCloudStacks("maps", {}, creds),
                pullCloudStacks("graphs", {}, creds),
              ]);
              settled.forEach((r, i) => {
                if (r.status === "rejected") console.warn(`[cloud] 这一趟拉「${CLOUD_PULL_KINDS[i]}」那一发红（不影响其余四格，也不影响后端同步）:`, r.reason);
              });
              const 起因 = movedDown.length > 0 ? `自动搬完 ${movedDown.length} 本` : "开机／登录那一趟（甲：这一页还没为这个身份拉过）";
              console.log(`[cloud] ${起因} ⇒ 那五格：${CLOUD_PULL_KINDS.map((k, i) => `${k}=${settled[i].status === "fulfilled" ? pullApplied(settled[i].value) : "红"}`).join("/")}`);
            }
          }
        } catch (e) { console.warn("[cloud] 自动搬之后那五格取回异常（不打断后端同步）:", e); }
      }

      /**
       * **E4（制作人 2026-10-15 夜「E4 走 1」）**：那五格**推失败**会在本机挂一条待补推账
       * （`cloud/unsent.ts`），开机／登录这一趟把它补一次——云从掉线里回来了，这是唯一的自动通道。
       *
       * 为什么只挂这一趟、**不许**挂在定时器那一趟：那五格是"改动即推"，每 30 秒重试一次等于
       * 每 30 秒往那朵免费云打 5 发，退避会被刷成一串没用的红（同 `pending-leave` 那条理由）。
       * 账空着时这一发**零公网**（`flushUnsent` 头一行就读本机，空了直接回）。
       * 位置排在那五格**取回之后**是有意的：先让云上那份赢下来（本机那一格跟着变），
       * `lastSent` 才会跟上；补推排在前面的话会把本机那份旧值先推上去，再把云上那份覆盖掉。
       */
      if (opts?.bootTrip === true) {
        try {
          const unsentCfg = await loadCloudConfig();
          if (unsentCfg.enabled === true) {
            const unsentLive = await getLiveSession(unsentCfg);
            if (unsentLive.ok) {
              const flushed = await flushUnsent();
              if (flushed.pushed > 0 || flushed.still > 0) {
                console.log(`[cloud] 待补推账：补上 ${flushed.pushed} 处，还挂着 ${flushed.still} 处`);
              }
            }
          }
        } catch (e) { console.warn("[cloud] 待补推账补发异常（不打断后端同步）:", e); }
      }
    } catch (e) { console.error("syncJoinedNovels:", e); }
  }, [addNovel]);
const applySyncData = useCallback(async (data: SyncData, meta?: { bootTrip?: boolean }) => {
    await applyServerData(data);
    if (data.progress?.readingPositions) {
      useNovelStore.setState((s) => {
        const merged = { ...s.readingPositions };
        for (const [novelId, serverPos] of Object.entries(data.progress!.readingPositions)) {
          const existingPos = s.readingPositions[novelId];
          // F7②（2026-10-15 夜）：与 `sync-bridge.ts` 那一处**同一把尺**——对面那把戳跑到未来超过一天
          // 就不采信（那一处管本机 localStorage，这一处管内存里这份 store；两处都得夹，只改一处等于没改）。
          if (!existingPos || (!fromFarFuture(serverPos.updatedAt) && (serverPos.updatedAt || 0) >= (existingPos.updatedAt || 0))) {
            // 保留本地独有字段（scrollTop, chapterOffset），服务器数据更新时覆盖
            merged[novelId] = { ...existingPos, ...serverPos };
          }
        }
        return { readingPositions: merged };
      });
    }
    const { currentNovel: cn } = useNovelStore.getState();
    if (cn) {
      const s = await loadSummaries(cn.id);
      if (s.length > 0) {
        setSummaries(dedupSummaries(s));
      }
    }
    // H7（2026-12-01 真浏览器实测修）：这一趟要是**开机那趟**，问就必须发生在补传之前。
    // 以前这里恒不带 `bootTrip`，于是同一趟的推完、整趟结束之后才由 `startSync` 的 `.then`
    // 去问 —— 用户点【取消】时那一发 `POST /api/novels` 已经上路（`POST@513ms → 问@515ms → join@520ms`）。
    // 传下去之后：`syncJoinedNovels` 会在它自己的补传循环之前先把那个确认框弹出来。
    syncJoinedNovels({ bootTrip: meta?.bootTrip === true });
  }, [setSummaries, syncJoinedNovels]); // syncJoinedNovels is defined below, stable via useCallback


  const clearLocalData = useCallback(async () => {
    const currentUser = localStorage.getItem("sync-username");
    if (currentUser) {
      await deleteUserData(currentUser).catch(() => {});
    }
  }, []);

  /**
   * 改名迁移必须连 localStorage 的用户后缀键一起搬走：阅读进度、最后打开时间、
   * 朗读位置、上次推送水位都按 `<base>:<用户名>` 存。
   * 漏掉的后果不是报错而是静默：改名后这些状态归零，旧键再没人读，
   * 用户以旧名登录时"复活"成一份对不上的进度（round 2 R-54）。
   * 按后缀扫描而非列白名单：新增用户态键时不必回来改这里。
   */
  const renameUserScopedKeys = useCallback((oldUsername: string, newUsername: string) => {
    const suffix = `:${oldUsername}`;
    const moved: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.endsWith(suffix)) continue;
      const value = localStorage.getItem(key);
      if (value === null) continue;
      localStorage.setItem(key.slice(0, -suffix.length) + `:${newUsername}`, value);
      moved.push(key);
    }
    // 先写后删：中途抛错最多留下旧键（仍可读），不会两头都丢
    for (const key of moved) localStorage.removeItem(key);
    if (moved.length) console.log(`[sync] 改名迁移了 ${moved.length} 个用户态 localStorage 键`);
  }, []);

  const migrateUserData = useCallback(async (oldUsername: string, newUsername: string) => {
    const oldDb = getUserDB();
    // `cloudPendingBlobs` 必须一起搬（R3-2）：待上传的**原文字节**住在这一张按用户分的表里，
    // 而账（`cloud-pending:<user>`，在 sharedDB 的 settings 里）已经被 `renameUserScopedSettings`
    // 搬到新名字下——漏了这张表就是"账还在、原文却被下面的 `deleteUserDB(旧名)` 物理删掉"，
    // 之后点「补发」永远回"原文不在这台机器上了"，两侧都不报错。
    const [novels, chapters, chapterBodies, summaries, notes, maps, graphs, cloudPendingBlobs] = await Promise.all([
      oldDb.novels.toArray(),
      oldDb.chapters.toArray(),
      // A5：正文与目录分家之后，改名字这一趟少了它就是"目录在、点开每章空白"
      //（而且旧的还在 `deleteUserDB(旧名)` 那一步被物理删掉，找不回来）
      oldDb.chapterBodies.toArray(),
      oldDb.summaries.toArray(),
      oldDb.notes.toArray(),
      oldDb.maps.toArray(),
      oldDb.graphs.toArray(),
      oldDb.cloudPendingBlobs.toArray(),
    ]);
    syncClient.setUsername(newUsername);
    // 换绑定之前先把 AI 活儿作废：任务的生命周期已经不在组件手里（折叠面板不再中断它），
    // 而落库读的是「当前绑定的那个库」——留着它在飞，下一位用户就会看见不属于他的结果
    cancelAllAiTasks();
    resetCloudSchedules();
    setCurrentUser(newUsername);
    localStorage.setItem("sync-username", newUsername);
    renameUserScopedKeys(oldUsername, newUsername);
    await renameUserScopedSettings(oldUsername, newUsername);
    // 身份已经换了，内存里的服务商列表要跟着库走：搬过去时两边内容相同，而"新名字
    // 已有配置、按名不覆盖"那一格若不去重读，界面会继续挂着旧用户那一份
    await useAPIStore.getState().loadFromDB();
    addLocalUser(newUsername);
    const newDb = getUserDB();
    await newDb.transaction("rw", [newDb.novels, newDb.chapters, newDb.chapterBodies, newDb.summaries, newDb.notes, newDb.maps, newDb.graphs, newDb.cloudPendingBlobs], async () => {
      if (novels.length) await newDb.novels.bulkPut(novels);
      if (chapters.length) await newDb.chapters.bulkPut(chapters);
      if (chapterBodies.length) await newDb.chapterBodies.bulkPut(chapterBodies);
      if (summaries.length) await newDb.summaries.bulkPut(summaries);
      if (notes.length) await newDb.notes.bulkPut(notes);
      if (maps.length) await newDb.maps.bulkPut(maps);
      if (graphs.length) await newDb.graphs.bulkPut(graphs);
      if (cloudPendingBlobs.length) await newDb.cloudPendingBlobs.bulkPut(cloudPendingBlobs);
    });
    await deleteUserDB(oldUsername).catch(() => {});
    removeLocalUser(oldUsername);
  }, [renameUserScopedKeys]);


  // 孤儿数据补传：push 时服务器因小说尚未上传而跳过入库的数据。
  // 收到 orphanedNovelIds 后，若本地存在对应小说则补传到服务器，
  // 成功后立即 pushNow 重试，把之前被跳过的孤儿数据同步上去。
  const handleOrphaned = useCallback(async (novelIds: string[]) => {
    let uploadedAny = false;
    for (const novelId of novelIds) {
      try {
        const novel = await loadNovel(novelId, undefined, true);
        if (!novel) continue; // 本地无此小说，等待用户上传或跳过
        const r = await apiFetch(`/api/novels`, {
          method: "POST",
          body: JSON.stringify({
            novel: {
              id: novel.id, title: novel.title, author: novel.author,
              fileName: novel.fileName, fileFormat: novel.fileFormat,
              totalChars: novel.totalChars, chapterCount: novel.chapterCount,
              // 补传这一发可能是后端那行的第一次出现（孤儿数据先到了、书还没上架）⇒ 指纹同样要带上，
              // 否则 fill-once 之后那一格永远空着，后端这份没有身份
              contentHash: novel.contentHash ?? null,
              createdAt: novel.createdAt,
            },
            chapters: novel.chapters.map((c) => ({
              id: c.id, novelId: c.novelId, index: c.index,
              title: c.title, content: c.content,
              startOffset: c.startOffset, endOffset: c.endOffset,
            })),
          }),
        });
        if (!r?.ok) { console.warn(`[sync-orphan] 上传小说 ${novel.title} 失败: HTTP ${r?.status}`); continue; }
        const data = await r.json().catch(() => ({}));
        if (data?.novelId) {
          try { await apiFetch(`/api/novels/${data.novelId}/join`, { method: "POST" }); } catch { /* ignore */ }
          uploadedAny = true;
          console.log(`[sync-orphan] 已补传小说 ${novel.title}`);
        }
      } catch (e) {
        console.warn(`[sync-orphan] 补传小说 ${novelId} 出错:`, e);
      }
    }
    if (uploadedAny) {
      // 补传成功，立即重推孤儿数据
      syncClient.pushNow().catch(() => {});
    }
  }, []);

  // 仅注册同步 handler（gatherChanges/applyData/回调），不触发立即同步、
  // 可重复调用（syncClient.start 内部会先 stop 防定时器重复）。
  // 注册后同步挂起"定时器驱动"的推送，直到 startSync 解除——慢登录期间
  // 定时器不能赶在"合并/覆盖"提示之前把本地数据推上服务器
  const prepareSync = useCallback(() => {
    if (syncStarted.current) return;
    syncStarted.current = true;
    syncClient.start({
      gatherChanges,
      applyData: applySyncData,
      isAiRunning: getAiRunning,
      onKicked: handleKicked,
      onOrphaned: handleOrphaned,
    });
    syncClient.setTimerSyncGate(true);
  }, [applySyncData, handleKicked, handleOrphaned]);

  const startSync = useCallback(() => {
    prepareSync();
    syncClient.setTimerSyncGate(false);
    setTimeout(() => {
      // `bootTrip: true` 让"开机趟"这个身份一直传到 apply 里，问与补传的先后才对（H7）。
      // 下面 `.then` 那一发**保留**：它是"这一趟没跑成"（`syncOnce` 早退，例如身份还没就绪）
      // 时的兜底；趟里已经问过时，`askedMissing.current` 会挡住第二次提问。
      syncClient.syncOnce({ force: true, bootTrip: true }).then(() => syncJoinedNovels({ bootTrip: true })).catch(() => {
        syncJoinedNovels({ bootTrip: true });
      });
      cleanupDeletedRecords().catch(() => {});
    }, 0);
  }, [prepareSync, syncJoinedNovels]);

  const handleLogin = useCallback(async (username: string) => {
    // 每一次尝试开头先收回上一次的原因：这一发还在路上就挂着旧红字，等于告诉用户"还在失败"
    setLoginError(null);
    const onlineStatus = await syncClient.checkUserOnline(username);
    if (onlineStatus && onlineStatus.online) {
      const kick = window.confirm(
        `用户 "${username}" 当前在其他设备上在线（${onlineStatus.deviceCount} 个设备）。\n\n` +
        `点击"确定"：踢掉其他设备，继续登录\n` +
        `点击"取消"：取消本次登录`
      );
      if (!kick) return;
    }

    const existingUser = localStorage.getItem("sync-username");
    if (existingUser && existingUser !== username) {
      const hasLocalData = await getUserDB().novels.count().then((c) => c > 0).catch(() => false);
      if (hasLocalData) {
        const keep = window.confirm(
          `检测到本地有 "${existingUser}" 的数据。\n\n` +
          `点击"确定"：保留 "${existingUser}" 的数据（可通过下拉菜单切回）\n` +
          `点击"取消"：清除 "${existingUser}" 的数据，为 "${username}" 腾出空间`
        );
        if (!keep) {
          await clearLocalData();
        }
      }
    }

    if (existingUser && existingUser !== username) {
      syncClient.logout();
      syncStarted.current = false;
    }
    // 回滚判定要在改身份之前拍快照：用户名列表被 addLocalUser 覆写后，
    // 就分不清"这个用户本来就存在"还是"本次登录新建的"
    const prevUsername = existingUser;
    const userPreexisted = getLocalUsers().includes(username);
    localStorage.setItem("sync-username", username);
    // 同一条理由：本标签页换身份不走 reload，在飞的 AI 任务必须跟着旧身份一起结束
    cancelAllAiTasks();
    resetCloudSchedules();
    setCurrentUser(username);
    addLocalUser(username);
    setLocalUsers(getLocalUsers());
    // 通知其他标签页：本浏览器的身份已切换。它们各自的 _userDB 与 syncClient
    // 用户名仍是旧值，若不重绑就会用新用户的 localStorage 键配旧用户的 IndexedDB
    // 库继续同步（浏览器内跨用户串号，round 2 R-18）
    broadcast.send("user-switched", username);

    // 切换用户必须同时清掉内存中的阅读进度与摘要缓存：
    // - readingPositions 残留旧用户进度会被下方 reloadReadingPositions 按 updatedAt
    //   合并进新账号并持久化、随同步扩散（跨用户数据串号）
    // - summary store 残留旧用户摘要会混入新用户的 AI 上下文与界面
    useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
    useSummaryStore.getState().setSummaries([]);
    // API 配置按用户名分键存在 sharedDB.settings，而 api-store 只在 AppLayout 挂载时
    // loadFromDB 一次。其他标签页靠上面那条 broadcast→reload 拿到新用户的配置，本标签页
    // 不重读就一直停在旧用户的列表上：症状是"退出→换名登录→再登回来"设置页显示
    // "暂无 API 配置"，而数据其实还在库里，手动刷新一下才有。
    void useAPIStore.getState().loadFromDB();

    // 重新从 localStorage 加载当前用户的阅读进度。
    // 阅读进度存于 localStorage（key 带用户名后缀），但 store 只在模块加载时
    // 读一次——应用启动时未登录读到的是空 key。登录后必须重新加载，
    // 否则离线重登（syncOnce 失败、无服务器合并）时打开小说会回到第一章。
    useNovelStore.getState().reloadReadingPositions();
    // 同一把理由管口味那十二格：期末③甲之后它们也按用户名分键，而**本标签页换身份不 reload**，
    // 不重读就还挂着"无身份那一次 boot"从裸键读到的那套——症状是换回自己的名字，屏幕上还是设备默认字号。
    rehydrateUIPrefs();
    rehydrateTTSPrefs();
    rehydrateRAGPrefs(); // 第八轮 P2：RAG 口味同样按身份分键，登录后重读

    // 先注册同步 handler（不触发立即同步）：下方冲突分支里的 syncOnce 需要
    // gatherChanges/applyData 已就位才能工作。周期同步的 t=0 推送仍然推迟到
    // 冲突决策完成之后（见 startSync 调用点）——否则本地数据会先行合并进
    // 服务器，用户选"覆盖"时服务器已被污染。
    prepareSync();

    let serverSynced = false;
    let loginResult: { success: boolean; error?: string } = { success: false };
    try {
      try {
        // 第八轮 P2：决策（合并/覆盖/改名）之前不许把服务器数据写进本机——
        // 旧行「先落地」让「改名」分支的新账号继承原账号数据。落地改由各分支
        // 的 syncOnce 自带（推送+回包数据应用）。
        loginResult = await syncClient.login(username, "join", { deferApply: true });
        if (!loginResult.success) {
          loginResult = await syncClient.login(username, "create", { deferApply: true });
        }
      } catch {
        syncClient.markServerUnreachable();
      }
      if (loginResult.success) {
        syncClient.resetAutoOffline();
        if (useUIStore.getState().offlineMode) useUIStore.getState().setOfflineMode(false);

        const localNovelCount = await getUserDB().novels.count().catch(() => 0);
        let serverNovelCount = 0;
        try {
          const resp = await apiFetch(`/api/novels?username=${encodeURIComponent(username)}`);
          if (resp.ok) {
            const list = await resp.json();
            serverNovelCount = list.length;
          }
        } catch { /* ignore */ }

        if (localNovelCount > 0 && serverNovelCount > 0) {
          const choice = window.prompt(
            `服务器上已有用户 "${username}" 的数据（${serverNovelCount} 本小说），本地也有数据（${localNovelCount} 本小说）。\n\n` +
            `请选择处理方式（输入数字）：\n` +
            `1 - 合并：两边数据合并（推荐）\n` +
            `2 - 覆盖：用服务器数据覆盖本地（警告：将永久删除本地全部数据，不可恢复！）\n` +
            `3 - 改名：本地数据改名存为新用户`,
            "1"
          );

          if (choice === "2") {
            await clearLocalData();
            // "覆盖"= 丢弃本地数据：内存中残留的旧进度/摘要必须一并清掉，
            // 否则下方 syncOnce 会把它们当本地变更推上服务器，覆盖语义失真
            useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
            useSummaryStore.getState().setSummaries([]);
            try {
              await syncClient.syncOnce({ force: true });
              await syncJoinedNovels({ bootTrip: true });
              serverSynced = true;
            } catch { /* syncOnce 内部已处理错误 */ }
          } else if (choice === "3") {
            const newName = window.prompt("请输入新的用户名：", username + "-local");
            if (newName && newName.trim() && newName.trim() !== username) {
              const trimmedName = newName.trim();
              // R6A-7：同一道闸（见 handleSyncConflict）——撞既有账号不许并库
              if (getLocalUsers().includes(trimmedName)) {
                showToast(`「${trimmedName}」这台设备上已经有一个同名账号，换个别的名字（同名会把两份数据并在一起）`, "warn");
              } else {
              try {
                await migrateUserData(username, trimmedName);
                try {
                  const regResult = await syncClient.login(trimmedName, "create", { deferApply: true });
                  if (regResult.success) {
                    await syncClient.syncOnce({ force: true });
                    await syncJoinedNovels({ bootTrip: true });
                    serverSynced = true;
                  }
                } catch { /* server unreachable */ }
              } catch (e) {
                console.error("[AppLayout] data migration failed:", e);
              }
              }
            }
          } else {
            try {
              await syncClient.syncOnce({ force: true });
              await syncJoinedNovels({ bootTrip: true });
              serverSynced = true;
            } catch { /* syncOnce 内部已处理错误 */ }
          }
        } else {
          try {
            await syncClient.syncOnce({ force: true });
            await syncJoinedNovels({ bootTrip: true });
            serverSynced = true;
          } catch { /* syncOnce 内部已处理错误 */ }
        }
      }

      // 服务器明确拒绝（404 用户不存在 / 409 冲突）时必须把"身份"整体回滚，而不
      // 只是 sync-username 那一个键：React 与 Dexie 若仍指向被拒的用户名，用户会
      // 落进一个没有 novels 的幻影库——笔记写进幻影库、阅读进度却按上一个名字
      // 存进 localStorage，重启后两边对不上（round 2 R-14）。
      // 网络错误不在本分支内：那时 loginResult.error 为空，按既定设计保留用户名走离线登录。
      if (!loginResult.success && loginResult.error) {
        if (!userPreexisted) removeLocalUser(username);
        setLocalUsers(getLocalUsers());
        useNovelStore.setState({ novels: [], currentNovel: null, readingPositions: {} });
        useSummaryStore.getState().setSummaries([]);
        if (prevUsername && prevUsername !== username) {
          localStorage.setItem("sync-username", prevUsername);
          // 回滚也是一次换绑定：以被拒用户名发起的任务同样不许留给上一位
          cancelAllAiTasks();
          resetCloudSchedules();
          setCurrentUser(prevUsername);
          useNovelStore.getState().reloadReadingPositions();
          broadcast.send("user-switched", prevUsername);
          // 这一条仍走弹窗：下一行就 onSyncReady() 关掉登录门，人回到书架，界面那根红字
          // 所在的组件已经撤了——递过去只会变成"看不见的一句话"，比弹窗更糟。
          window.alert(`登录失败：${loginResult.error}`);
          // prepareSync 已打开登录门控，不解除就会永远不再周期同步（R-51 的门侧）
          startSync();
          onSyncReady();
        } else {
          // 之前没有登录身份：回到未登录态，留在登录界面，不启动同步
          localStorage.removeItem("sync-username");
          syncClient.logout();
          syncStarted.current = false;
          // 人就坐在这块界面前面：原因交给它自己那行红字，不再弹窗（弹窗会盖住输入框和
          // 提交按钮，而用户要做的正是改一下名字重来）
          setLoginError(loginResult.error);
        }
        return;
      }

      // 登录与冲突决策均已完成（或明确失败），现在才启动周期同步（含心跳）
      startSync();

      // 离线登录（网络错误，loginResult.success=false 且无 error）：login() 没把身份落到
      // syncClient 上 ⇒ 心跳第一行就早退，后端恢复后永远不自愈（2026-11-30 staging 复现）。
      // 采用本机身份让心跳跑起来：join 得到即自愈，404 按 join_404 下线并说清原因。
      if (!loginResult.success) syncClient.adoptIdentity(username);

      if (!serverSynced) {
        const novels = await loadAllNovels();
        novels.forEach((n) => addNovel(n));
      }

      const store = useRAGStore.getState();
      const defaultModelKey = "Xenova/bge-small-zh-v1.5";
      const hasServer = !!getEffectiveServerUrl();
      if (hasServer && !store.isModelDownloaded(defaultModelKey) && !store.currentDownload) {
        downloadModel(defaultModelKey).catch(() => {});
      }

      onSyncReady();
    } finally {
      // R-51：登录门控必须在任何退出路径上解除——决策窗口里还有多个未包 try 的
      // await（clearLocalData、removeLocalUser/localStorage 写入等）。门控残留的
      // 后果不是报错而是静默：定时器同步永久停摆、之后的积压批次再也不推。
      // 只解除门控，不启动同步：是否启动由上面各分支自己决定（被拒登录分支不启动）。
      syncClient.setTimerSyncGate(false);
    }
  }, [clearLocalData, prepareSync, startSync, syncJoinedNovels, migrateUserData, addNovel, onSyncReady, setLocalUsers]);

  const handleDeleteUser = useCallback(async (username: string): Promise<{ ok: true } | { ok: false; message: string }> => {
    // 先捕获判断依据：logout() 会清掉 localStorage 的 sync-username，
    // 之后再按 localStorage 判断"是否当前用户"恒为 false，清理分支失活
    const wasCurrentUser = localStorage.getItem("sync-username") === username;
    // 删除的是当前登录用户：**先只停定时器，不拆会话**。
    // 以前这里直接 `logout()`，于是删除失败时界面写着"本地数据还在，请再试一次"，
    // 而这一台其实已经被登出、别的标签页也被广播登出——一句话里两件事都对不上。
    // 心跳/定时器的空转报错由 `stop()` 挡掉；服务器 session 晚几分钟断开无害，
    // 会话的收摊挪到"真删掉了"之后。
    const wasSyncing = syncStarted.current;
    if (syncClient.user === username) {
      syncClient.stop();
      syncStarted.current = false;
    }
    // 别的标签页还开着这个库时 deleteDatabase 会悬着，等它放手才真删。blocked 可能几毫秒就解除，
    // 也可能一直不解除——所以不立刻上屏（会闪），等 1.5 秒还没删完才说"在等谁"。
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await deleteUserData(username, {
        onBlocked: () => {
          if (blockedTimer) return;
          blockedTimer = setTimeout(() => setDeleteBlocked(username), 1500);
        },
      });
    } catch (e) {
      console.warn("[handleDeleteUser] 删除用户失败:", e);
      // 没删成就把同步的钟拧回去：数据还在、会话也还在，静默停在"定时器没了"那一档
      // 比原来更难查（下一次改动要等到重新登录才会上云）
      if (wasSyncing && syncClient.user === username) startSync();
      return {
        ok: false,
        message: `没删掉「${username}」：本地数据还在。请再试一次；如果一直删不掉，先关掉其他打开本应用的标签页。`,
      };
    } finally {
      if (blockedTimer) clearTimeout(blockedTimer);
      setDeleteBlocked(null);
    }
    setLocalUsers(getLocalUsers());
    if (wasCurrentUser) {
      // 真删掉了才收会话（清 token／广播给别的标签页），顺带把这条绑定留下的尾巴扫干净
      syncClient.logout();
      // logout 刻意保留 clientId（已知设备复用），但用户已被删除，设备标识一并清除
      localStorage.removeItem("sync-clientId");
      localStorage.removeItem(`novel-reader-last-sync-time:${username}`);
      localStorage.removeItem("sync-auto-offline");
    }
    return { ok: true };
  }, [setLocalUsers, startSync]);

  return {
    handleLogin,
    handleDeleteUser,
    handleKicked,
    startSync,
    /**
     * 只装 handler 与定时器、不触发立即同步（离线开机时用）：
     * 自动离线后**心跳是唯一的恢复出口**，而定时器只在 start() 里装——
     * 不起它，后端回来了也永远不知道（2026-11-30 staging 复现）。
     */
    prepareSync,
    syncJoinedNovels,
    loginError,
    deleteBlocked,
    // 改名腿的本体（登录冲突 R6A-7 分支与测试同用这一只；第七轮 P3 后 push-409
    // 死支已删，这是改名的唯一入口）
    renameUserData: migrateUserData,
  };
}
