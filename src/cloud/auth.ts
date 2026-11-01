/**
 * 云端账号：登录、续期、登出，以及"云地址＋云会话"存在哪。
 *
 * **口径 ⑳（甲）**：账号由使用者在云商家控制台手工创建，应用里**没有注册入口**，
 * 所以这里的失败要说准——"邮箱或密码不对"后面必须跟一句"云端账号由管理员创建"，
 * 否则用户会满世界找那颗注册按钮（10-08 实测：注册 API 在免费档直接 429 限流，
 * 手工往 `auth.users` 插的行也登不进去）。
 *
 * **口径 ㉒**：这一层只在"云端"那块设置里被调用。它**不是**进应用的门槛——
 * 后端登录（`sync-username`）与云端登录是两件事，界面上不许混。
 *
 * 存放位置与 AI 厂商 key 同一格：`sharedDB.settings` 的按用户键
 * （前缀手法规矩照 `stores/api-store.ts:17-20`），**不进 localStorage**。
 * 这两只键同时进了"永不入库、永不下发"那份名单（`lib/user-utils.ts` 的
 * `isSensitiveSettingKey`），否则使用者的云凭证会跟着同步流到别人后端上。
 */

import { sharedDB } from "@/db/database";
import {
  classifyCloudResponse,
  sendable,
  type CloudConfig,
  type CloudErrorKind,
  type CloudFetch,
  type CloudSession,
  normalizeCloudUrl,
} from "./client";

const CONFIG_PREFIX = "cloud-config";
import { notifyCloudGateChanged } from "./status";
import { broadcast } from "@/lib/broadcast";

// 别的标签换云账号／登出：这一页的模块级内存账（三份 lastSent＋防抖计时器＋GC 水位戳）
// 也要跟着收掉——同标签那一趟在下面 save/clear 的身份变更支里，跨标签靠这条广播
// （第八轮 P2）。顺带把显示层的探针踹醒（进程内通知），gate 不用等下一个 3 分钟周期探针。
// 广播层自己忽略来源标签，本页刚执行过的清扫不会再来一遍。
broadcast.on("cloud-identity-changed", () => {
  // fire-and-forget 那一发也要有人接：现实里的 rejection 源是动态 import 本身
  // （发版后旧页拉不到新代码的 chunk）或清账手自己的抛错——裸 void 会落成
  // unhandled rejection。接住说一声就行：本页的账这趟没收成，下一次身份变更再收
  // （第八轮复审记档）。await 的两处（save/clear）刻意**不**吞：sweep 排在会话
  // 落盘之前，它炸了会话就不写＝fail-closed——P1#6 的灾难形状正是「换了身份
  // 没清账」。观感缺口（CloudSettings 登录/登出 handler 没接这个 rejection，
  // 静默无反应）记台账 P3 候选。
  void sweepCloudLedgers().catch((e) => {
    console.warn("[cloud] 跨标签清账那一发失败了（本页账未收，下次身份变更再收）:", e);
  });
  notifyCloudGateChanged();
});

/**
 * 换云账号的清账手（第七轮 P1#6）。**必须动态 import**：本模块被 cell/stack/progress
 * 反向引用（它们要 getLiveSession/loadCloudConfig），静态 import 会造出
 * auth→reset-schedules→cell→auth 的环——真浏览器里能转起来，但 vitest 的 mock 提升
 * 在环上会炸（HashBackfill/BookSelect-cloud-shelf 两族实测：光 import 不调用就红）。
 */
async function sweepCloudLedgers(): Promise<void> {
  const [{ resetCloudSchedules }, { clearAllCellMarks }] = await Promise.all([
    import("./reset-schedules"),
    import("./marks"),
  ]);
  resetCloudSchedules();
  clearAllCellMarks();
}

const SESSION_PREFIX = "cloud-auth";

/** 提前多久算"该续了"：实测 access token 有效期整 3600 秒 */
const REFRESH_SKEWS_MS = 60_000;

/**
 * 这一次操作属于哪个用户名的账。
 *
 * `user` 传进来就用它，**没有才现读 `localStorage`**（R2-9）：凭证那几次读写（会话存／删）
 * 必须在**发起那一刻**把用户名定下来，不能等 await 回来再读——换用户与在飞的续期重叠时，
 * 读到的会是下一位用户 ⇒ A 的令牌被写进 `cloud-auth:B`（B 一进云端那一段就「已经登录」，
 * 拿到的是 A 的会话），反过来登出那条会删错键、把钥匙留在盘上。
 */
function currentUser(): string {
  return localStorage.getItem("sync-username") || "_anonymous";
}

export function cloudScopedKey(prefix: string, user?: string): string {
  return `${prefix}:${user ?? currentUser()}`;
}

export const emptyCloudConfig = (): CloudConfig => ({ baseUrl: "", publishableKey: "", enabled: false });

export async function loadCloudConfig(): Promise<CloudConfig> {
  try {
    const record = await sharedDB.settings.get(cloudScopedKey(CONFIG_PREFIX));
    const value = record?.value as Partial<CloudConfig> | undefined;
    // enabled 缺省按 false：老记录里没这枚开关，"没说过要开"就是不开（口径 ⑩）
    return { baseUrl: value?.baseUrl ?? "", publishableKey: value?.publishableKey ?? "", enabled: value?.enabled === true };
  } catch {
    return emptyCloudConfig();
  }
}

/**
 * 配置写入的串行队列。
 *
 * `saveCloudConfig` 是**整条记录**的 read-modify-write。两次并发（典型：登录那一发带着点登录
 * 那一刻的 `enabled:true` 在飞，用户中途把开关关掉）交错时，晚落地的旧快照会把开关写回去 ——
 * 用户明明关了，刷新/重开又变成开着（2026-10-22 审计第 8 条）。整条记录没法只写一格，
 * 所以按**调用顺序**排队：后发起的那个最后写，语义才跟用户动作一致。
 */
let configWriteQueue: Promise<unknown> = Promise.resolve();

/** 存之前先规范化：地址一律以 `normalizeCloudUrl` 的结果为准，免得两处各拼各的 */
export async function saveCloudConfig(patch: Partial<CloudConfig>): Promise<CloudConfig> {
  const run = configWriteQueue.then(async () => {
    const current = await loadCloudConfig();
    const next: CloudConfig = {
      baseUrl: normalizeCloudUrl(patch.baseUrl ?? current.baseUrl),
      publishableKey: (patch.publishableKey ?? current.publishableKey).trim(),
      enabled: patch.enabled ?? current.enabled ?? false,
    };
    await sharedDB.settings.put({ key: cloudScopedKey(CONFIG_PREFIX), value: next });
    // 顶栏那一格的前置变了（开了/关了云）：探针订阅它，立刻重探一发，不必等下一个 3 分钟
    notifyCloudGateChanged();
    return next;
  });
  // 失败不堵队：这一发的 reject 交给调用方，下一发继续排在后面
  configWriteQueue = run.catch(() => { /* 见上一行 */ });
  return run;
}

/** `user` 只由 `getLiveSession` 传（它把身份在入口定死，见上面 `cloudScopedKey` 的注释） */
export async function loadCloudSession(user?: string): Promise<CloudSession | null> {
  try {
    const record = await sharedDB.settings.get(cloudScopedKey(SESSION_PREFIX, user));
    const value = record?.value as CloudSession | undefined;
    return value?.accessToken && value.refreshToken ? value : null;
  } catch {
    return null;
  }
}

export async function saveCloudSession(session: CloudSession, user?: string): Promise<void> {
  // 第七轮 P1#6：换「云账号」总闸。三份 lastSent（cell/stack/progress）按内容记键、
  // GC 水位（marks）只按后端用户分格——都**不带云身份**。登出 A 登入 B 后不重置的话，
  // 本机没改过的内容推 B 全落 unchanged：一发不发、回执说「云端已经是最新的」假话、
  // E4 待补账被销，GC 还会按 A 的水位把 B 从未收过的墓碑物理删掉（拉取后已删内容复活）。
  // 续期是同一身份（userSub 相同）照常过，不惊动任何账；冷启动首登没有上一份可比。
  const prev = await loadCloudSession(user);
  if (prev && prev.userSub !== session.userSub) {
    await sweepCloudLedgers();
    // 跨标签那一半（第八轮 P2）：别的页同样按内容记键的账本也要收掉
    broadcast.send("cloud-identity-changed");
  }
  await sharedDB.settings.put({ key: cloudScopedKey(SESSION_PREFIX, user), value: session });
  notifyCloudGateChanged();
}

export async function clearCloudSession(user?: string): Promise<void> {
  const prev = await loadCloudSession(user);
  await sharedDB.settings.delete(cloudScopedKey(SESSION_PREFIX, user));
  if (prev) {
    // 登出（含续期失败清会话那一支）：把"上一位收过哪一叠"的账一起收掉，同 saveCloudSession 注
    await sweepCloudLedgers();
    // 跨标签那一半（第八轮 P2）：别的页同样按内容记键的账本也要收掉
    broadcast.send("cloud-identity-changed");
  }
  notifyCloudGateChanged();
}

export interface CloudAuthResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  user?: { id?: string };
}

export type CloudAuthResult = { ok: true; session: CloudSession } | { ok: false; kind: CloudErrorKind; detail: string };

function tokenUrl(baseUrl: string, grant: "password" | "refresh_token"): string {
  return `${baseUrl}/auth/v1/token?grant_type=${grant}`;
}

/**
 * GoTrue 的两个 grant 共用这一发。**只有带 body 的那发才许写 `Content-Type`**
 * （10-08 实测：无请求体却带 JSON 头会 400 `Body cannot be empty`）。
 */
async function postToken(
  cfg: CloudConfig,
  grant: "password" | "refresh_token",
  body: Record<string, string>,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number },
): Promise<CloudAuthResult> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) return { ok: false, kind: "no_config", detail: "" };
  // key 那格粘进全角空格/中文时，浏览器在 `fetch` 里就抛了（一发都没出去）。先说准这一格，
  // 别让它被下面的 catch 报成「连不上云端」——那是把用户往网络上去查，而坏的是输入框。
  if (!sendable(cfg)) return { ok: false, kind: "illegal_char", detail: "" };
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;

  let res: Response;
  try {
    res = await cloudFetch(tokenUrl(baseUrl, grant), {
      method: "POST",
      headers: { apikey: cfg.publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, kind: "offline", detail: String((e as Error)?.message ?? e) };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    // 401 在登录这一发上是"地址或 key 不对"，不是"你没登录"（本来就在登）。
    // invalid_grant／refresh token 是**续期那一发**上"这把令牌确定死了"的原话
    // （云厂商 400 `invalid_grant`，R6A-3：它与 401 的 key 不对必须分开——
    // 前者清会话，后者是一时配置错、清了等于把用户登出）。
    const kind: CloudErrorKind = res.status === 400 && /invalid_login|invalid_credentials|email|password|invalid_grant|refresh[_\s-]?token/i.test(text)
      ? "bad_credentials"
      : classifyCloudResponse(res.status, text, false) === "not_signed_in"
        ? "key_bad"
        : classifyCloudResponse(res.status, text, false);
    return { ok: false, kind, detail: text };
  }

  let parsed: CloudAuthResponse;
  try {
    parsed = JSON.parse(text) as CloudAuthResponse;
  } catch {
    return { ok: false, kind: "server", detail: text };
  }
  const session = sessionFromTokenResponse(parsed);
  if (!session) return { ok: false, kind: "server", detail: "云端回了没有令牌的响应" };
  return { ok: true, session };
}

/** `expires_in`（秒）优先；只给 `expires_at`（unix 秒）时按它算 */
export function sessionFromTokenResponse(res: CloudAuthResponse): CloudSession | null {
  const accessToken = res.access_token;
  const refreshToken = res.refresh_token;
  if (!accessToken || !refreshToken) return null;
  const now = Date.now();
  const expiresInMs = typeof res.expires_in === "number" ? res.expires_in * 1000 : null;
  const expiresAtMs = typeof res.expires_at === "number" ? res.expires_at * 1000 : null;
  const expiresAt = expiresInMs !== null ? now + expiresInMs : (expiresAtMs ?? now + 3600_000);
  return { accessToken, refreshToken, expiresAt, userSub: res.user?.id ?? "" };
}

export function signInCloud(cfg: CloudConfig, email: string, password: string, deps: { cloudFetch?: CloudFetch } = {}): Promise<CloudAuthResult> {
  return postToken(cfg, "password", { email: email.trim(), password }, deps);
}

export function refreshCloudSession(cfg: CloudConfig, refreshToken: string, deps: { cloudFetch?: CloudFetch } = {}): Promise<CloudAuthResult> {
  return postToken(cfg, "refresh_token", { refresh_token: refreshToken }, deps);
}

export type LiveSessionResult = { ok: true; session: CloudSession; refreshed: boolean } | { ok: false; kind: CloudErrorKind };

/**
 * 拿一个还能用的会话：**快到期就先续一次**，续失败就当没登录（并把坏会话清掉）。
 *
 * "续期"这一格是 10-08 唯一没在真云上量到的行为（只量到 `exp-iat=3600`），
 * 所以这里只发**一发** refresh，不重试、不自旋：失败必须让界面说"云端需要重新登录"，
 * 不许静默转圈（判据见方案 §19-D 第 6 条）。
 */
/**
 * 同一刻只许有一发续期在飞，按**用户名**分格（R2-8）。
 *
 * 没有这一格时：两个云端出口同时发现"该续了"（60 秒窗内）就各发一发同一枚 refresh token，
 * 而云商家那一侧单次有效的轮换会让第二发以 `invalid_grant` 回来——**失败那一支又会清会话**，
 * 把先成功那发刚存下的好会话一起删掉，症状是"用着用着就要重新登录云端"。
 * 刷新即清（`finally`），键上带用户名＝A 在飞的那发不许顶掉 B 的那发。
 */
const refreshInFlight = new Map<string, Promise<LiveSessionResult>>();

export async function getLiveSession(cfg: CloudConfig, deps: { cloudFetch?: CloudFetch; now?: number } = {}): Promise<LiveSessionResult> {
  // 这一次调用属于谁，**在入口定死**：`load`/`save`/`clear` 三只都只认这一枚（R2-9）
  const user = currentUser();
  const stored = await loadCloudSession(user);
  if (!stored) return { ok: false, kind: "not_signed_in" };
  const now = deps.now ?? Date.now();
  if (stored.expiresAt - now > REFRESH_SKEWS_MS) return { ok: true, session: stored, refreshed: false };

  const existing = refreshInFlight.get(user);
  if (existing) return existing;

  const run = (async (): Promise<LiveSessionResult> => {
    const refreshed = await refreshCloudSession(cfg, stored.refreshToken, deps);
    if (!refreshed.ok) {
      // 但**只有库里还是我们刚试的那一份才往下走**：并发的另一发（或另一个标签页）可能已经
      // 续好并存了新的，无条件清会把那份好会话删掉（R2-8）。库里已经是别人续的那份 ⇒ 这不是"没登录"，重读即可。
      const current = await loadCloudSession(user);
      if (current && current.refreshToken !== stored.refreshToken) {
        return { ok: true, session: current, refreshed: false };
      }
      // R6A-3：只有"凭证被对面明确拒了"（400 那一族：revoked／密码类）才清会话——
      // offline／server／key_bad 这些一时性或配置级的红清盘，等于把一次断网变成
      // 静默登出云端（每小时一次的续期窗总有一天撞上）。会话留在盘上，下一次云操作自然再试。
      if (refreshed.kind === "bad_credentials" || refreshed.kind === "not_signed_in") {
        await clearCloudSession(user);
        return { ok: false, kind: "not_signed_in" };
      }
      return { ok: false, kind: refreshed.kind };
    }
    await saveCloudSession(refreshed.session, user);
    return { ok: true, session: refreshed.session, refreshed: true };
  })().finally(() => { refreshInFlight.delete(user); });

  refreshInFlight.set(user, run);
  return run;
}
