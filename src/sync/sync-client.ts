import type { SyncData, RegisterResult, HeartbeatResult, PushResult } from "./types";
import { countLocalRows } from "./sync-bridge";

/** H9 那枚节流窗：刚全量重扫过就不再挂（免得一个长期偏小的读数把每一趟都变成全表重扫） */
const FULL_RESCAN_MIN_GAP_MS = 24 * 60 * 60 * 1000;
import { useUIStore } from "@/stores/ui-store";
import type { GatherResult } from "./sync-bridge";
import { broadcast } from "@/lib/broadcast";
import { apiFetch } from "@/lib/api-client";

/** API 错误响应格式 */
interface ApiErrorResponse {
  error?: string;
  kicked?: boolean;
}

const SYNC_INTERVAL = 30_000;
const HEARTBEAT_INTERVAL = 15_000;
/**
 * 单次推送的总超时。syncOnce 里的 checkTimeout 只在两次 await 之间生效，
 * 弱网/半开连接下 fetch 本身挂住就永远不会被检查 → this.syncing 永久为 true，
 * 之后每一轮都打印 "skipped — busy"，同步静默停摆。
 */
const PUSH_TIMEOUT_MS = 60_000;
/**
 * 服务端下发的数据**没落住**时，水位最多让几轮（#363 审查 R2-2）。
 * 与 R-13 孤儿同一条口径：不让久到丢数据，也不让久到每轮重拉同一批空转。
 */
const APPLY_HOLD_ROUNDS = 3;

/**
 * 应用服务端下发的那一批数据。
 *
 * 第二个参数是**这一趟的来头**（2026-12-01 H7 修）：`bootTrip` 以前只活在
 * `useSyncOrchestration.startSync` 里"趟后"那次显式调用上，于是同一趟的 apply 末尾
 * 先跑了一遍**不带** `bootTrip` 的补传（看见"本机有、服务器没有"就直接传），
 * 整趟结束之后才去问用户 ⇒ **"推"永远早于"问"**：用户点【取消】时那一发早已上路
 * （真浏览器实测 `POST@513ms → 问@515ms → join@520ms`）。
 * 现在把"这一趟是不是开机趟"如实传进 apply，让问发生在补传之前。
 */
export type ApplyMeta = { bootTrip?: boolean };
type ChangeCallback = (data: SyncData, meta?: ApplyMeta) => Promise<void>;

export class SyncClient {
  private username: string | null = null;
  private clientId: string | null = null;
  private token: string | null = null;
  private activeCount = 0;
  private lastSyncTime = 0;
  // 增量收集游标（本地时钟）：积压超过一批（50 条）时随每批推进，
  // 下一批从游标之后继续收集。旧实现水位不推进，第 51 条起的积压永远
  // 轮不到，且 1 秒一次无限重推同一批最旧记录
  private pushFloor = 0;
  // 本轮积压中"已推送"的记录 id：收集用 aboveOrEqual（为了不跳过同时间戳的
  // 未推记录），必须靠这个集合排除已推的那些；积压清空/重登时重置
  /** 本批已推记录 → 推上去那一版的时间戳（R3-4：排除要按版本，只按 id 会让批间隙的编辑永久丢） */
  private pushedVersions = new Map<string, number>();
  // 因服务端孤儿拒收而暂停提交水位的连续轮数（见 settleAfterPush）
  private orphanRounds = 0;
  /** 连续几轮"服务端下发的东西没落住"（见 `APPLY_HOLD_ROUNDS`） */
  private applyFailStreak = 0;
  private static readonly MAX_ORPHAN_ROUNDS = 3;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private gatherChanges: ((lastSyncTime: number, excludeVersions?: ReadonlyMap<string, number>) => Promise<GatherResult>) | null = null;
  private applyData: ChangeCallback | null = null;
  private isAiRunning: () => boolean = () => false;
  private onKicked: ((username: string, reason: "kicked" | "join_404") => void) | null = null;
  private onOrphaned: ((novelIds: string[]) => void) | null = null;
  private reRegistering = false;
  private reRegisterPromise: Promise<boolean> | null = null;
  private syncing = false;
  // 登录冲突决策窗口期挂起"定时器驱动"的同步（显式 syncOnce 不受影响）：
  // 慢登录（>30s）时定时器可能赶在"合并/覆盖"提示之前把本地数据推上服务器
  private timerSyncGated = false;
  private heartbeatFailCount = 0;
  private autoOffline = false; // true if offlineMode was auto-enabled by heartbeat failure


  /** 获取按用户隔离的 last-sync-time localStorage key */
  private get syncTimeKey() {
    return this.username ? `novel-reader-last-sync-time:${this.username}` : "novel-reader-last-sync-time";
  }

  /**
   * 获取按用户隔离的 last-push-time localStorage key。
   * 记录"最近一次成功同步的 gather 起点"（本地时钟），GC 据此判断 tombstone
   * 是否已推送——早于该时刻的变更必然包含在成功推送的载荷中，物理删除不丢
   * 删除语义。读取方在 repositories.ts 的 GC（key 字符串需与 userKey 保持一致）。
   * 不用 lastSyncTime 做判断：那是服务器时钟，客户端时钟偏移会造成误判。
   */
  private get lastPushTimeKey() {
    return this.username ? `novel-reader-last-push-time:${this.username}` : "novel-reader-last-push-time";
  }

  constructor() {
    this.username = localStorage.getItem("sync-username");
    this.clientId = localStorage.getItem("sync-clientId");
    this.token = localStorage.getItem("sync-token");
    this.lastSyncTime = parseInt(localStorage.getItem(this.syncTimeKey) || "0", 10) || 0;
    // If we have username but no token, keep username: this is a legitimate
    // offline-login state (server was unreachable when the session started, so
    // no token was ever issued). Clearing it would force a re-login and make
    // local IndexedDB data look lost. isLoggedIn() already returns false
    // without a token, and the heartbeat will re-register once the server
    // comes back.
    // (was: clear username when token missing)
    // 恢复自动离线状态（刷新前如果是自动离线的，刷新后继续检测服务器）
    if (localStorage.getItem("sync-auto-offline") === "true") {
      this.autoOffline = true;
      this.heartbeatFailCount = 3;
    }
  }

  get isLoggedIn() { return !!this.username && !!this.clientId && !!this.token; }
  get user() { return this.username; }
  get cid() { return this.clientId; }
  get connectionCount() { return this.activeCount; }
  /** 是否因为服务器不可达而自动进入离线模式 */
  get isAutoOffline() { return this.autoOffline; }

  /** Update the local username (for conflict rename flow) */
  setUsername(username: string) {
    this.username = username;
    localStorage.setItem("sync-username", username);
  }

  /**
   * 检查用户是否在线
   * @param username 用户名
   * @returns 用户在线状态
   */
  async checkUserOnline(username: string): Promise<{
    exists: boolean;
    online: boolean;
    deviceCount: number;
    lastSeen: number | null;
  } | null> {
    try {
      const resp = await apiFetch(`/api/sync/check-user/${encodeURIComponent(username)}`);
      if (!resp.ok) return null;
      return await resp.json();
    } catch {
      return null;
    }
  }

  async login(username: string, mode: "create" | "join" = "create", opts?: { deferApply?: boolean }): Promise<{ success: boolean; isNew: boolean; activeCount: number; error?: string; serverData?: unknown }> {
    // 先快照旧用户名：rollbackUsernameOnReject 需要区分"覆盖前是谁"——
    // 若在覆写后才取，prev === attempted 恒成立，回滚退化为空操作
    const prevUsername = this.username;
    try {
      console.log("[sync] login:", username, mode);
      // 提前保存 username，这样即使网络错误，心跳也能用它来重试
      this.username = username;
      localStorage.setItem("sync-username", username);
      const resp = await apiFetch("/api/sync/register", {
        method: "POST",
        body: JSON.stringify({ username, mode, clientId: this.clientId }),
      });
      console.log("[sync] register response:", resp.status);
      if (resp.status === 404) {
        const err: ApiErrorResponse = await resp.json().catch(() => ({}));
        this.rollbackUsernameOnReject(prevUsername, username);
        return { success: false, isNew: false, activeCount: 0, error: err.error || "用户名不存在" };
      }
      if (resp.status === 409) {
        const err: ApiErrorResponse = await resp.json().catch(() => ({}));
        this.rollbackUsernameOnReject(prevUsername, username);
        return { success: false, isNew: false, activeCount: 0, error: err.error || "用户名已存在" };
      }
      if (!resp.ok) {
        // 服务器返回错误（非网络错误）— 保留本地用户名：它是本地 IndexedDB
        // 数据的标识，删除会导致离线场景书架空白、数据看似丢失。
        // 仅清除 token 并标记失败；心跳会在服务器恢复后重新注册。
        this.token = null;
        localStorage.removeItem("sync-token");
        const err: ApiErrorResponse = await resp.json().catch(() => ({}));
        return { success: false, isNew: false, activeCount: 0, error: err.error || `服务器错误 (${resp.status})` };
      }
      const result: RegisterResult = await resp.json();
      console.log("[sync] registered:", result.isNew ? "new" : "existing");

      this.username = username;
      this.clientId = result.clientId || this.clientId;
      this.token = result.token;
      this.activeCount = result.activeCount;
      this.lastSyncTime = 0; // full sync on login
      this.orphanRounds = 0; // 新身份重新计孤儿额度（settleAfterPush 每轮会 resetPushCursor，不能放那里）
      this.resetPushCursor();
      localStorage.setItem("sync-username", username);
      localStorage.setItem("sync-clientId", result.clientId);
      if (result.token) localStorage.setItem("sync-token", result.token);
      localStorage.setItem(this.syncTimeKey, "0");

      // 修复根因3：将 register 返回的服务器数据立即落地到本地（此前被丢弃，导致首屏空白）
      // 第八轮 P2：登录冲突的「先落地后决策」格——orchestration 传 deferApply 时跳过
      // （合并/覆盖/改名决策之前不许动本机；决策后各分支的 syncOnce 自带落地），
      // serverData 随结果交回调用方。普通登录不带这一格，行为不回退。
      if (result.data && this.applyData && !opts?.deferApply) {
        try {
          await this.applyData(result.data);
          console.log("[sync] applied server data from register");
        } catch (e) {
          console.warn("[sync] applyData from register failed:", e);
        }
      }

      return { success: true, isNew: result.isNew, activeCount: result.activeCount, serverData: result.data };
    } catch (e) {
      console.error("[sync] login error:", e);
      throw e; // 让调用方区分网络错误和服务器业务错误
    }
  }

  start(opts: {
    gatherChanges: (lastSyncTime: number, excludeVersions?: ReadonlyMap<string, number>) => Promise<GatherResult>;
    applyData: ChangeCallback;
    isAiRunning: () => boolean;
    onKicked: (username: string, reason: "kicked" | "join_404") => void;
    onOrphaned?: (novelIds: string[]) => void;
  }) {
    // 防止重复创建定时器
    this.stop();
    this.gatherChanges = opts.gatherChanges;
    this.applyData = opts.applyData;
    this.isAiRunning = opts.isAiRunning;
    this.onKicked = opts.onKicked;
    this.onOrphaned = opts.onOrphaned || null;

    this.heartbeatTimer = setInterval(() => this.doHeartbeat(), HEARTBEAT_INTERVAL);
    this.syncTimer = setInterval(() => { void this.doSync(); }, SYNC_INTERVAL);
  }

  stop() {
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  /**
   * 显式推送入口。R6A-8：被 AI 闸/登录门控/离线/未登录**吞掉的那一趟不再无声**——
   * 返回 false 且 console.warn 点名原因，调用方（孤儿重试那一脚、补传后的立即重推）
   * 从此看得见"为什么没推"；多标签锁那一腿保持安静（同账号另一标签在同步是常态，
   * warn 只会刷屏）。返回值＝这一趟是否真的推成了。
   *
   * `silent:true`：响应别页 sync-complete 的那一趟（AppLayout 的接线）——照常收发
   * 数据，但**收尾不再广播**。旧形状里响应端也广播，对端又推又广播，两个标签页
   * 无限乒乓（第七轮 P1#5，每跳都真打 POST /push，几分钟烧满 90 发/分的限流）。
   */
  async pushNow(opts?: { silent?: boolean }): Promise<boolean> {
    return await this.doSync({ explicit: true, silent: opts?.silent === true });
  }

  /**
   * 离线登录：本机已经有身份（`sync-username`），只是这一趟没能跟服务器登记上。
   *
   * 为什么必须补这一步：登录失败时 `login()` 不会把 username 落到实例上，而
   * `doHeartbeat()` 第一行就是 `if (!this.username) return;` ⇒ 心跳与周期同步**整趟哑掉**，
   * 后端恢复后也不会自愈，用户只能刷新页面（2026-11-30 staging 真浏览器复现：
   * 恢复 150 秒零心跳请求，`offline/auto=true`、`clientId` 无）。
   *
   * 采用身份后心跳会走 `!clientId` 那条分支 → `tryReRegister()`：
   * - 账号在服务器上有 ⇒ join 成功、退出离线、补同步（自愈）；
   * - 服务器上没有（离线建号/被管理端删号）⇒ join 404 ⇒ 按 `join_404` 下线并说清原因。
   * 仍然**只 join、不 create**（P1#3 不变）。不发任何请求。
   */
  adoptIdentity(username: string) {
    if (!username) return;
    this.username = username;
  }

  /** Reset auto-offline detection (call when user manually toggles offline mode) */
  resetAutoOffline() {    this.autoOffline = false;
    this.heartbeatFailCount = 0;
    localStorage.removeItem("sync-auto-offline");
  }

  setTimerSyncGate(gated: boolean) {
    this.timerSyncGated = gated;
  }

  /** Mark server as unreachable and enable offline mode immediately (e.g. after login failure) */
  markServerUnreachable() {
    this.autoOffline = true;
    this.heartbeatFailCount = 3;
    localStorage.setItem("sync-auto-offline", "true");
    if (!useUIStore.getState().offlineMode) {
      useUIStore.getState().setOfflineMode(true);
      window.dispatchEvent(new CustomEvent("sync-offline"));
    }
  }

  logout() {
    if (this.username && this.clientId) {
      apiFetch("/api/sync/disconnect", {
        method: "POST",
        body: JSON.stringify({ username: this.username, clientId: this.clientId, token: this.token }),
      }).catch((e) => console.warn("[sync] disconnect failed:", e));
    }
    this.stop();
    const syncTimeKey = this.syncTimeKey; // 先保存 key，再清 username
    this.username = null;
    // 保留 clientId，这样重新登录时会被识别为已知设备（与 handleKicked 一致）
    this.token = null;
    this.activeCount = 0;
    this.lastSyncTime = 0;
    this.orphanRounds = 0;
    this.resetPushCursor();
    this.autoOffline = false;
    this.heartbeatFailCount = 0;
    localStorage.removeItem("sync-username");
    localStorage.removeItem("sync-token");
    localStorage.removeItem(syncTimeKey);
    localStorage.removeItem("sync-auto-offline");
    useUIStore.getState().setOfflineMode(false);
    // 通知其他标签页
    try { broadcast.send('logout'); } catch { /* ignore */ }
  }

  // ── Full sync round ──

  async syncOnce(opts?: { force?: boolean; silent?: boolean; bootTrip?: boolean }): Promise<boolean> {
    if (!this.username || !this.clientId || !this.gatherChanges || !this.applyData) {
      console.warn("[sync] syncOnce skipped — not ready");
      return false;
    }
    if (this.reRegistering || this.syncing) {
      console.log("[sync] syncOnce skipped — busy");
      return false;
    }
    // 登录冲突决策窗口期：自动同步（定时器/心跳触发）一律挂起，
    // 只有显式调用（冲突分支、startSync 首轮）传 force 放行
    if (this.timerSyncGated && !opts?.force) {
      console.log("[sync] syncOnce skipped — login in progress (gated)");
      return false;
    }
    this.refreshTokenFromStore();
    this.syncing = true;
    // 这一趟的来头，整趟不变：只有 `startSync` 的首轮会传 true（H7：问要在补传之前发生）
    const applyMeta: ApplyMeta = { bootTrip: opts?.bootTrip === true };
    const syncTimeoutMs = 60_000; // 60s overall timeout
    const syncDeadline = Date.now() + syncTimeoutMs;
    const checkTimeout = () => {
      if (Date.now() > syncDeadline) throw new Error("sync timeout");
    };
    try {
      // 本轮 gather 起点（本地时钟）。推送成功后与 lastSyncTime 同点写入
      // last-push-time：截至该时刻的变更必然已包含在成功推送的载荷中
      const gatherStartedAt = Date.now();
      // 收集起点 = max(持久化水位, 积压游标)：积压分批推送时从上一批之后继续
      /**
       * **F7①／H10（2026-10-15 夜量的那一格）**：水位是拿**本地时钟**记的（`commitWatermark` 取
       * `max(旧水位, 批内最大+1, 本轮起点)`），而收集用 `updatedAt >= 水位` ⇒ 这台设备的钟**往回跳**
       * （用户改时间、NTP 纠正、时区误设）之后写的东西，`updatedAt` 比水位小，会被这一刀**永远挡在门外**
       * ——实测四臂②：`PROBE 钟慢 notes=0`（那一格静默不上后端，只有重新登录把水位清 0 才恢复）。
       * 所以：**水位跑到未来**（＝回跳的指纹）那一趟把起点退到 0（全量重扫一遍），靠 `pushedVersions` 去重
       * （那一版推过的不会再推）。**只在异常时**这样——钟正常时 floor 一个字不变。
       */
      const clockWentBack = this.lastSyncTime > gatherStartedAt;
      // H9（2026-10-15 夜）：上一趟服务器报的四表行数比本机少（后端被清过／换过一台）⇒ 这一趟全量重扫一次。
      // **一次性**：消费掉这枚标记（不消费的话每一趟都退到 0＝每 30 秒全表重扫）。
      const needFullRescan = Number(localStorage.getItem(this.fullRescanKey()) || 0) > 0;
      if (needFullRescan) {
        localStorage.setItem(this.lastFullRescanKey(), String(Date.now()));
        localStorage.removeItem(this.fullRescanKey());
      }
      const gatherFloor = (clockWentBack || needFullRescan) ? 0 : Math.max(this.lastSyncTime, this.pushFloor);
      const gathered = await this.gatherChanges(gatherFloor, this.pushedVersions);
      const changes = gathered.data;
      const batchMaxUpdatedAt = gathered.maxUpdatedAt;
      const batchHasMore = gathered.hasMore;
      checkTimeout();
      const pushS = changes.summaries?.length || 0;
      const pushN = changes.notes?.length || 0;
      const pushM = changes.maps?.length || 0;
      const pushSt = changes.settings ? Object.keys(changes.settings).length : 0;
      console.log(`[sync] pushing: s=${pushS} n=${pushN} m=${pushM} settings=${pushSt}`);
      const resp = await apiFetch("/api/sync/push", {
        method: "POST",
        body: JSON.stringify({ username: this.username, clientId: this.clientId, token: this.token, changes, lastSyncTime: this.lastSyncTime }),
        timeoutMs: PUSH_TIMEOUT_MS,
      });
      checkTimeout();
      console.log(`[sync] push response: ${resp.status}`);
      // 第七轮 P3：409 分支已删——服务端 push 路由（sync.js:117）只回 400/401/403/422/429/500，
      // 409 只在 register（sync.js:69）；这段「push 撞用户名冲突走覆盖/改名决策」的旧形状
      // 是 register 冲突语义的历史残留（协议残留族，P3）。真撞顶替时 401/403 的 kicked 分支接住。
      if (resp.status === 403 || resp.status === 401) {
        // Check if kicked by another device
        const errData = await resp.json().catch(() => ({}));
        if (errData.kicked) {
          console.warn("[sync] kicked by another device during push");
          this.handleKicked();
          return false;
        }
        console.warn(`[sync] ${resp.status} from push, attempting re-register...`);
        const reRegistered = await this.tryReRegister();
        if (reRegistered) {
          // Retry the push with new credentials (full sync after re-register)
          console.log("[sync] re-registered, retrying push with new credentials...");
          try {
            const retryResp = await apiFetch("/api/sync/push", {
              method: "POST",
              body: JSON.stringify({ username: this.username, clientId: this.clientId, token: this.token, changes, lastSyncTime: 0 }),
              timeoutMs: PUSH_TIMEOUT_MS,
            });
            console.log("[sync] retry response:", retryResp.status);
            if (retryResp.ok) {
              const r: PushResult = await retryResp.json();
              const pullS = r.data?.summaries?.length || 0;
              const pullN = r.data?.notes?.length || 0;
              console.log(`[sync] retry ok, pulled: s=${pullS} n=${pullN}`);
              if (r.data) {
                await this.applyData(r.data, applyMeta);
                checkTimeout();
                this.settleAfterPush(changes, batchMaxUpdatedAt, batchHasMore, gatherStartedAt, r.orphanedNovelIds, clockWentBack);
              }
              if (r.orphanedNovelIds?.length && this.onOrphaned) {
                this.onOrphaned(r.orphanedNovelIds);
              }
              return true;
            } else {
              const errText = await retryResp.text().catch(() => "unknown");
              console.error("[sync] retry failed:", retryResp.status, errText);
            }
          } catch (retryErr) {
            console.error("[sync] retry error:", retryErr);
          }
        } else {
          // Re-register failed — 不强制登出：服务器可能只是短暂不可达，
          // 保留本地会话，下次心跳/同步会再次尝试重注册
          console.warn("[sync] re-register failed, keeping session (will retry)");
        }
        return false;
      }
      if (resp.status === 422) {
        // 第七轮 P2：坏载荷 ≥3 条且占半批时服务端整趟 422 且不带 data。旧形状落进通用
        // else 只 error 一行：水位与积压游标都不动 ⇒ 同一批每 30 秒无限 422，且 applyData
        // 永不执行——这台连服务端下行都收不到，同步静默停摆、唯一痕迹是 console.error。
        // 本批里的坏行（normalize 会抛的那几条）无论如何都同步不上去：提交水位把这批
        // 让过去，新编辑照常上下行；坏行留在本机原样（不删用户数据），错误留痕。
        // 如实记边界：422 响应不带 orphanedNovelIds，孤儿重试额外出不去——那是
        // "≥3 条坏行占半批"的病态批次才叠得出的形，比无限停摆便宜得多。
        const errText = await resp.text().catch(() => "unknown");
        console.error(`[sync] push 被整趟拒绝（坏载荷过半）：本批让过不再重传。${errText.slice(0, 300)}`);
        this.settleAfterPush(changes, batchMaxUpdatedAt, batchHasMore, gatherStartedAt, undefined, clockWentBack);
        return true;
      }
      if (resp.ok) {
        const r: PushResult = await resp.json();
        const pullS = r.data?.summaries?.length || 0;
        const pullN = r.data?.notes?.length || 0;
        if (pushS || pushN || pullS || pullN) {
          console.log(`[sync] push: s=${pushS} n=${pushN} | pull: s=${pullS} n=${pullN}`);
        }
        if (r.data) {
          try {
            await this.applyData(r.data, applyMeta);
            this.applyFailStreak = 0;
          } catch (e) {
            // #363 审查 R2-2：服务端下发的行没落住（`applyServerData` 现在会把哪几张表失败抛出来）
            // ⇒ **本轮不许推进水位**：水位一过，服务器就不会再发这几条，这台永久看不到。
            // 与 R-13 孤儿同一条：最多让 `APPLY_HOLD_ROUNDS` 轮，之后强制推进并留日志（否则永远重拉同一批）。
            this.applyFailStreak += 1;
            const hold = this.applyFailStreak <= APPLY_HOLD_ROUNDS;
            console.warn(
              `[sync] 服务端下发的数据没落住（第 ${this.applyFailStreak} 次）：${e instanceof Error ? e.message : String(e)}；` +
              (hold
                ? "本轮同步水位不推进，下一轮把这一批重新拉一遍（写入按 updatedAt 幂等）"
                : `连败已达 ${APPLY_HOLD_ROUNDS} 轮上限，本轮照常推进水位——那几条要等下次改动才会再来`),
            );
            if (hold) return true;
          }
          checkTimeout();
        }

        // 服务端丢弃的坏载荷：水位照常推进（这些行不再重传），必须显式告警
        if (r.skippedRecords) {
          console.warn(`[sync] 服务端丢弃 ${r.skippedRecords} 条坏载荷记录（未入库，本地仍保留）`);
        }

        // 孤儿数据：对应小说尚未上传到服务器，通知上层补传后重试
        if (r.orphanedNovelIds?.length && this.onOrphaned) {
          this.onOrphaned(r.orphanedNovelIds);
        }

        // 通知其他标签页同步完成。响应别页的静默趟（silent）不广播：广播→对端
        // push→对端广播→本端 push……两标签无限乒乓，烧掉 push 限流预算（P1#5）。
        if (!opts?.silent) {
          try {
            broadcast.send('sync-complete');
          } catch { /* ignore */ }
        }

        // 分批推送：本批之后还有更多 → 推进积压游标（本批最大 updatedAt），
        // 下一批从游标之后继续收集。持久化水位暂不动：积压全部推完才落盘，
        // 中途失败下一批从原游标重试（LWW 幂等，不丢数据）。
        // 时间戳平局：游标停在 T 时，==T 的未推送记录靠边界排除集跳过已推送
        // 部分（aboveOrEqual 仍会取到它们）；游标推进到更大时间戳时重置排除集
        this.settleAfterPush(changes, batchMaxUpdatedAt, batchHasMore, gatherStartedAt, r.orphanedNovelIds, clockWentBack);
        // H9：拿服务器报的四表行数与本机比（少了 ⇒ 挂一枚"下一趟全量重扫"，带 24 小时节流）
        await this.noteServerCounts(r.tableCounts);
        return true;
      } else {
        const errText = await resp.text().catch(() => "unknown");
        console.error("[sync] push failed:", resp.status, errText);
      }
    } catch (e) { console.error("[sync] syncOnce error:", e); }
    finally {
      this.syncing = false;
    }
    return false;
  }

  // ── private ──

  /**
   * 从 localStorage 刷新内存 token。多标签页共享同一会话：任一标签页重注册后
   * localStorage 里是新 token，本页若继续用旧内存 token 会 401 → 触发重注册 →
   * 踢掉对方的新会话，两页每 15 秒一轮永久乒乓。每次心跳/同步前对齐一次。
   */
  private refreshTokenFromStore() {
    const stored = localStorage.getItem("sync-token");
    if (stored && stored !== this.token) this.token = stored;
  }

  /**
   * 登录被服务器明确拒绝（404 用户不存在 / 409 用户名已占用）时回滚用户名。
   * 不回滚的后果：心跳发现无 clientId 后拿被拒绝的用户名自动重注册成功，
   * 把正在使用该名字的真实设备踢下线——"失败的登录"变成"成功的登录"。
   * 网络错误不回滚（保留 username 是离线登录的既定设计，见 login 主体注释）。
   */
  private rollbackUsernameOnReject(prevUsername: string | null, attempted: string) {
    if (prevUsername && prevUsername !== attempted) {
      this.username = prevUsername;
      localStorage.setItem("sync-username", prevUsername);
    } else if (!prevUsername) {
      this.username = null;
      localStorage.removeItem("sync-username");
    }
    // prev === attempted：重登自己的用户名失败，保留——它是本地数据的身份标识
  }

  /** H9 那两枚键（按用户分格）："下一趟要全量重扫"与"上一次重扫是什么时候"（节流用） */
  private fullRescanKey(): string {
    return this.username ? `novel-reader-need-full-rescan:${this.username}` : "novel-reader-need-full-rescan";
  }
  private lastFullRescanKey(): string {
    return this.username ? `novel-reader-last-full-rescan:${this.username}` : "novel-reader-last-full-rescan";
  }
  /**
   * H9：服务器报的四表行数**比本机少** ⇒ 那台后端上这份历史没了（被清过／换过一台），
   * 挂一枚"下一趟全量重扫"（水位的增量腿看不见这一形）。**带 24 小时节流**：刚扫过就不再挂，
   * 免得一个长期偏小的读数把每一趟都变成全表重扫。
   */
  private async noteServerCounts(counts?: Record<string, number>): Promise<void> {
    if (!counts) return;
    try {
      const local = await countLocalRows();
      const short = Object.entries(counts).some(([k, n]) => typeof n === "number" && n < (local[k as keyof typeof local] ?? 0));
      if (!short) return;
      const last = Number(localStorage.getItem(this.lastFullRescanKey()) || 0);
      if (last > 0 && Date.now() - last < FULL_RESCAN_MIN_GAP_MS) return;
      if (Number(localStorage.getItem(this.fullRescanKey()) || 0) > 0) return;
      localStorage.setItem(this.fullRescanKey(), String(Date.now()));
      console.warn("[sync] 服务器那边的行数比本机少 ⇒ 下一趟全量重扫一次（H9）");
    } catch { /* 读不出本机行数就不动 */ }
  }

  /**
   * 推进持久化同步水位。语义：W 表示 "updatedAt < W 的记录都已同步"，
   * 收集用 aboveOrEqual(W)。取 max(旧水位, 本批最大 updatedAt+1, 本轮
   * gather 起点)：+1 跳过已推送的边界记录；gather 期间产生的新编辑其
   * updatedAt ≥ 起点，保持在水位之上（含等于），下一轮照常收集。
   */
  private commitWatermark(batchMaxUpdatedAt: number, gatherStartedAt: number, clockWentBack = false) {
    // 第八轮 P1#6：钟回跳那一趟必须把水位**重置**——旧形状 Math.max(旧水位,…) 让未来
    // 永不到期：之后每一趟 clockWentBack 都为真，每 30s 全量重扫重推，直到墙钟追上
    // 未来水位。回跳趟的口径＝max(本批最大+1, 本轮起点)：本批推过的（含未来戳的）靠
    // +1 跳过，起点之后的新编辑留在水位之上。
    const next = clockWentBack
      ? Math.max((batchMaxUpdatedAt || 0) + 1, gatherStartedAt)
      : Math.max(this.lastSyncTime, (batchMaxUpdatedAt || 0) + 1, gatherStartedAt);
    this.lastSyncTime = next;
    localStorage.setItem(this.syncTimeKey, String(next));
  }

  /**
   * 推送成功后的游标/水位结算（主路径与 401/409 重试路径共用）。
   * 水位用本地时钟单调游标（已推送记录的最大 updatedAt + 1 与本轮 gather
   * 起点），不再用服务器 lastSyncAt——那是服务器墙钟，与记录 updatedAt
   * （客户端时钟域）不同源，本地钟偏慢时会把同步完成后 N 秒窗口内的本地
   * 编辑永久排除在增量收集之外。+1 语义：水位 W 表示 "< W 的都已同步"。
   * 提交判定不看本地记录数——刚推送完的记录仍在本地库里，数它们只会永远
   * "还有更多"把水位冻死；唯一扣住水位的是服务端明示的孤儿记录（tombstone
   * 未入库不能被 GC 判定为已推送），补传成功后下一轮提交。
   */
  private settleAfterPush(
    changes: Partial<SyncData>,
    batchMaxUpdatedAt: number,
    batchHasMore: boolean,
    gatherStartedAt: number,
    orphanedNovelIds: string[] | undefined,
    clockWentBack = false
  ): void {
    if (batchHasMore) {
      // 登记本批**全部**已推 id（不只是边界那一批）：gatherChanges 返回的是保守
      // 游标，可能落在本批某些已推记录的时间戳之下，那些记录下一轮会被重新
      // 收集——不登记就会每轮重复推同一批
      for (const key of ["summaries", "notes", "maps", "graphs"] as const) {
        for (const row of changes[key] ?? []) this.pushedVersions.set(row.id, row.updatedAt);
      }
      if (batchMaxUpdatedAt > this.pushFloor) this.pushFloor = batchMaxUpdatedAt;
      console.log("[sync] more data to sync, scheduling next batch...");
      setTimeout(() => this.syncOnce({ force: true }), 1000);
      return;
    }
    this.resetPushCursor();
    if (!orphanedNovelIds?.length) {
      this.orphanRounds = 0;
      this.commitWatermark(batchMaxUpdatedAt, gatherStartedAt, clockWentBack);
      localStorage.setItem(this.lastPushTimeKey, String(gatherStartedAt));
    } else if (this.orphanRounds < SyncClient.MAX_ORPHAN_ROUNDS) {
      this.orphanRounds++;
      console.log(`[sync] orphan records present, keeping watermark (retry after novel upload) 第 ${this.orphanRounds}/${SyncClient.MAX_ORPHAN_ROUNDS} 轮`);
    } else {
      // 到顶：父小说既不在服务器也不在本地时，补传是永久无望的（handleOrphaned
      // 对"本地查不到这本小说"只能跳过）。不推进水位的后果不是报错而是静默空转
      // ——每轮重收重推同一批、水位与 lastSyncAt 永久不动，新数据的同步也被拖住。
      // 保持计数在上限：下一轮若还有孤儿立即提交，不再拖满 3 轮。
      console.warn(
        `[sync] 孤儿记录连续 ${this.orphanRounds} 轮未消除，放弃等待补传并推进水位；` +
        `小说 ${orphanedNovelIds.join("、")} 的相关数据需在重新导入该小说后再同步`,
      );
      this.orphanRounds = SyncClient.MAX_ORPHAN_ROUNDS;
      this.commitWatermark(batchMaxUpdatedAt, gatherStartedAt, clockWentBack);
      localStorage.setItem(this.lastPushTimeKey, String(gatherStartedAt));
    }
  }

  /** 重置积压游标与已推 id 集合（登录/登出/被踢/积压清空时） */
  private resetPushCursor() {
    this.pushFloor = 0;
    this.pushedVersions = new Map();
  }

  /**
   * 重注册（会话失效时重建）。单飞：一次生成会并发发好几个请求，各自 401 后统统
   * 去重注册就成了注册风暴；心跳与 AI 代理也可能同时发现会话死了。
   */
  async tryReRegister(): Promise<boolean> {
    if (!this.username) return false;
    if (!this.reRegisterPromise) {
      this.reRegisterPromise = this.doReRegister().finally(() => { this.reRegisterPromise = null; });
    }
    return await this.reRegisterPromise;
  }

  /**
   * 供非同步链路（AI 代理）在拿到 401 时续期会话。
   */
  async refreshSession(): Promise<boolean> {
    return await this.tryReRegister();
  }

  private async doReRegister(): Promise<boolean> {
    if (!this.username) return false;
    this.reRegistering = true;
    try {
      // 第八轮 P2：跨标签串行（navigator.locks）＋锁内先采用别页刚续的 token——
      // 两标签同时 401 时各自 register 会互相顶号（服务端 register 删同用户其他
      // 会话）→ 15s 一轮注册风暴。锁不可用的旧 WebView 退化（拍板接受）。
      const lockName = `anr-re-register:${this.username}`;
      const anyNav = navigator as unknown as { locks?: { request: (n: string, cb: () => Promise<boolean>) => Promise<boolean> } };
      if (typeof anyNav.locks?.request === "function") {
        return await anyNav.locks.request(lockName, () => this.doReRegisterLocked());
      }
      return await this.doReRegisterLocked();
    } finally {
      this.reRegistering = false;
    }
  }

  private async doReRegisterLocked(): Promise<boolean> {
    if (!this.username) return false;
    try {
      // 锁内第一步：别的标签页是不是已经续过期？localStorage 里有同用户名、
      // 且不同于本页出发时那把的 token ＝ 刚有标签页 register 过——直接采用，
      // 不再打一发（打了会把对方顶下来）。
      const storedUser = localStorage.getItem("sync-username");
      const storedToken = localStorage.getItem("sync-token");
      if (storedUser === this.username && storedToken && storedToken !== this.token) {
        this.token = storedToken;
        this.clientId = localStorage.getItem("sync-clientId") || this.clientId;
        console.log("[sync] 另一标签页刚完成重注册——直接采用新 token，不重复注册");
        return true;
      }
      // 自愈只 join（第八轮 P1 拍板）：join 404＝账号在服务器上不存在（管理端删号、库被清）。
      // 旧形状这里紧接着 create 把账号重建回来，随后 H9 再把本机四表全量推回——删号被完整撤销。
      // create 只属于登录页的显式「创建新用户」；404 就地清会话登出。
      const resp = await apiFetch("/api/sync/register", {
        method: "POST",
        body: JSON.stringify({ username: this.username, mode: "join", clientId: this.clientId }),
      });
      if (resp.status === 404) {
        console.warn("[sync] join 404：账号在服务器上不存在（可能已被删除）——清会话登出，不重建");
        // 原因要传下去：界面那句「已在另一设备登录」对"离线时建的本机账号"是假话
        // （2026-11-30 真浏览器场景测出来的 UX 缺口）。行为不变，只让提示说实话。
        this.handleKicked("join_404");
        return false;
      }
      if (resp.ok) {
        const result = await resp.json();
        this.clientId = result.clientId;
        this.token = result.token;
        this.activeCount = result.activeCount;
        localStorage.setItem("sync-clientId", result.clientId);
        if (result.token) localStorage.setItem("sync-token", result.token);

        // 修复根因3：tryReRegister 时也将服务器数据落地（此前被丢弃）
        if (result.data && this.applyData) {
          try {
            await this.applyData(result.data);
            console.log("[sync] applied server data from re-register");
          } catch (e) {
            console.warn("[sync] applyData from re-register failed:", e);
          }
        }

        console.log("[sync] re-registered successfully");
        return true;
      }
    } catch { /* re-register failed */ }
    return false;
  }

  private async doHeartbeat() {
    if (!this.username) return;
    // R6A-4：登录冲突决策窗口期内的心跳必须整趟静默。register 挂 >15s 时，心跳会拿
    // "新用户名＋旧 token" 打出 401 → tryReRegister 用**未确认**的用户名抢先注册
    // （顶掉真设备／留下混合身份）。登录那一发自己会收尾，窗口里谁也不许出门。
    if (this.timerSyncGated) return;
    // Skip if user manually enabled offline mode (heartbeatFailCount === 0 means manual)
    if (useUIStore.getState().offlineMode && this.heartbeatFailCount === 0) return;
    if (this.reRegistering) return;
    this.refreshTokenFromStore();

    // No credentials yet (server was offline during login) — try to register
    if (!this.clientId) {
      try {
        const ok = await this.tryReRegister();
        if (ok) {
          const wasOffline = useUIStore.getState().offlineMode;
          this.heartbeatFailCount = 0;
          this.autoOffline = false;
          localStorage.removeItem("sync-auto-offline");
          if (wasOffline) {
            useUIStore.getState().setOfflineMode(false);
            window.dispatchEvent(new CustomEvent("sync-reconnected"));
          }
          console.log("[sync] registered from heartbeat, syncing now...");
          this.syncOnce().catch((e) => console.warn("[sync] syncOnce failed:", e));
        }
      } catch { /* server still offline */ }
      return;
    }

    try {
      const resp = await apiFetch("/api/sync/heartbeat", {
        method: "POST",
        body: JSON.stringify({ username: this.username, clientId: this.clientId, token: this.token }),
      });
      if (resp.status === 401 || resp.status === 403) {
        // 区分"被另一设备踢出"和"会话过期/服务器重启"：
        // - 服务器明确返回 kicked:true（另一设备登录抢占）→ 登出
        // - 其他 401/403（token 失效、服务器重启导致内存会话丢失）→ 自动重注册
        //   恢复会话，不登出。本地 username/clientId 是已知设备，register 会
        //   重建会话并签发新 token，用户无感。
        const data = await resp.json().catch(() => ({}));
        if (data.kicked) {
          console.warn("[sync] kicked by another device");
          this.handleKicked();
          return;
        }
        // Session expired (not kicked) — try re-register
        console.warn(`[sync] heartbeat ${resp.status} (session expired), attempting re-register...`);
        const ok = await this.tryReRegister();
        if (!ok) {
          console.warn("[sync] re-register failed, keeping session (will retry)");
          // 不再强制登出：服务器可能只是短暂不可达。保留本地会话，
          // 下次心跳会再次尝试重注册。
        } else {
          console.log("[sync] re-registered from heartbeat, syncing now...");
          this.syncOnce().catch((e) => console.warn("[sync] syncOnce failed:", e));
        }
        return;
      }
      if (resp.ok) {
        // If heartbeat was failing (auto-offline), disable offline mode on recovery
        const wasAutoOffline = this.heartbeatFailCount >= 3;
        this.heartbeatFailCount = 0;
        if (wasAutoOffline) {
          this.autoOffline = false;
          localStorage.removeItem("sync-auto-offline");
          useUIStore.getState().setOfflineMode(false);
          window.dispatchEvent(new CustomEvent("sync-reconnected"));
          console.log("[sync] server reachable, offline mode auto-disabled");
        }
        const r: HeartbeatResult = await resp.json();
        // activeCount===0 ≠ 死支（第七轮 P3 复核，纠正 W6-C 的判读）：服务端
        // heartbeat 对「设备表里没有这只 clientId」回 0（sync-handler.js:129）——
        // 服务器重启把内存设备表清空就是这个形状，这条是重启后的自愈路径。
        if (r.activeCount === 0) {
          console.warn("[sync] heartbeat 0, attempting re-register...");
          const ok = await this.tryReRegister();
          if (!ok) {
            console.warn("[sync] re-register failed, keeping session (will retry)");
          } else {
            console.log("[sync] re-registered from heartbeat, syncing now...");
            this.syncOnce().catch((e) => console.warn("[sync] syncOnce failed:", e));
          }
          return;
        }
        this.activeCount = r.activeCount;
      }
    } catch {
      // Server unreachable — count failures and auto-enable offline mode
      this.heartbeatFailCount++;
      if (this.heartbeatFailCount >= 3 && !useUIStore.getState().offlineMode) {
        this.autoOffline = true;
        localStorage.setItem("sync-auto-offline", "true");
        useUIStore.getState().setOfflineMode(true);
        window.dispatchEvent(new CustomEvent("sync-offline"));
        console.log("[sync] server unreachable after 3 heartbeats, offline mode auto-enabled");
      }
    }
  }

  private async doSync(opts?: { explicit?: boolean; silent?: boolean }): Promise<boolean> {
    // R6A-8：定时器驱动的每一趟照旧静默跳过（30 秒一轮，warn 就是刷屏）；
    // 只有显式 pushNow 才把跳过原因说出口
    const explicit = opts?.explicit === true;
    const silent = opts?.silent === true;
    const skip = (why: string): boolean => {
      if (explicit) console.warn(`[sync] 这一趟推送没有发出去：${why}`);
      return false;
    };
    if (!this.username || !this.clientId || !this.gatherChanges || !this.applyData) return skip("还没登录（用户名/设备号未就绪）");
    if (useUIStore.getState().offlineMode) return skip("处于离线模式");
    if (this.isAiRunning()) return skip("AI 正在跑（正文正在被改写，这一趟推了也是旧值）");
    if (this.reRegistering) return skip("正在重新注册会话");
    if (this.timerSyncGated) return skip("登录还在进行中（冲突决策窗口期）");
    // 多标签互斥：每个标签页各自跑 30s 定时器 + pushNow，同一账号多开时会重复
    // 推送（LWW 幂等保证结果收敛，但带宽与 SQLite 写放大翻倍）。锁按用户隔离，
    // 拿不到锁说明另一标签正在同步，本页跳过本轮——本轮未推的变更由本页下一轮
    // 定时（≤30s）补推，最终一致。锁不可用（旧浏览器）退化为直接执行。
    if (typeof navigator !== "undefined" && "locks" in navigator) {
      try {
        return await navigator.locks.request(`novel-reader-sync:${this.username}`, { ifAvailable: true }, async (lock) => {
          if (!lock) {
            console.log("[sync] another tab is syncing, skip this round");
            return false;
          }
          return await this.syncOnce({ silent });
        });
      } catch { /* 锁不可用，退化为直接执行 */ }
    }
    return await this.syncOnce({ silent });
  }

  private async handleKicked(reason: "kicked" | "join_404" = "kicked") {
    const kickedUser = this.username;
    this.stop();
    const syncTimeKey = this.syncTimeKey; // 先保存 key，再清 username
    this.username = null;
    // 保留 clientId，这样重新登录时会被识别为已知设备
    this.token = null;
    this.activeCount = 0;
    this.lastSyncTime = 0;
    this.orphanRounds = 0;
    this.resetPushCursor();
    this.autoOffline = false;
    this.heartbeatFailCount = 0;
    localStorage.removeItem("sync-username");
    localStorage.removeItem("sync-token");
    localStorage.removeItem(syncTimeKey);
    localStorage.removeItem("sync-auto-offline");
    useUIStore.getState().setOfflineMode(false);
    // 通知其他标签页用户已登出
    try {
      broadcast.send('logout');
    } catch { /* ignore */ }
    if (this.onKicked && kickedUser) this.onKicked(kickedUser, reason);
  }
}

export const syncClient = new SyncClient();
