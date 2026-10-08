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
const SESSION_PREFIX = "cloud-auth";

/** 提前多久算"该续了"：实测 access token 有效期整 3600 秒 */
const REFRESH_SKEWS_MS = 60_000;

export function cloudScopedKey(prefix: string): string {
  const user = localStorage.getItem("sync-username") || "_anonymous";
  return `${prefix}:${user}`;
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

/** 存之前先规范化：地址一律以 `normalizeCloudUrl` 的结果为准，免得两处各拼各的 */
export async function saveCloudConfig(patch: Partial<CloudConfig>): Promise<CloudConfig> {
  const current = await loadCloudConfig();
  const next: CloudConfig = {
    baseUrl: normalizeCloudUrl(patch.baseUrl ?? current.baseUrl),
    publishableKey: (patch.publishableKey ?? current.publishableKey).trim(),
    enabled: patch.enabled ?? current.enabled ?? false,
  };
  await sharedDB.settings.put({ key: cloudScopedKey(CONFIG_PREFIX), value: next });
  return next;
}

export async function clearCloudConfig(): Promise<void> {
  await sharedDB.settings.delete(cloudScopedKey(CONFIG_PREFIX));
}

export async function loadCloudSession(): Promise<CloudSession | null> {
  try {
    const record = await sharedDB.settings.get(cloudScopedKey(SESSION_PREFIX));
    const value = record?.value as CloudSession | undefined;
    return value?.accessToken && value.refreshToken ? value : null;
  } catch {
    return null;
  }
}

export async function saveCloudSession(session: CloudSession): Promise<void> {
  await sharedDB.settings.put({ key: cloudScopedKey(SESSION_PREFIX), value: session });
}

export async function clearCloudSession(): Promise<void> {
  await sharedDB.settings.delete(cloudScopedKey(SESSION_PREFIX));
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
    // 401 在登录这一发上是"地址或 key 不对"，不是"你没登录"（本来就在登）
    const kind: CloudErrorKind = res.status === 400 && /invalid_login|invalid_credentials|email|password/i.test(text)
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
export async function getLiveSession(cfg: CloudConfig, deps: { cloudFetch?: CloudFetch; now?: number } = {}): Promise<LiveSessionResult> {
  const stored = await loadCloudSession();
  if (!stored) return { ok: false, kind: "not_signed_in" };
  const now = deps.now ?? Date.now();
  if (stored.expiresAt - now > REFRESH_SKEWS_MS) return { ok: true, session: stored, refreshed: false };

  const refreshed = await refreshCloudSession(cfg, stored.refreshToken, deps);
  if (!refreshed.ok) {
    // 续不上之后的事实就是"这台机器没登录"：细因由日志带，界面上说的是这一句（不自旋、不重试第二发）
    await clearCloudSession();
    return { ok: false, kind: "not_signed_in" };
  }
  await saveCloudSession(refreshed.session);
  return { ok: true, session: refreshed.session, refreshed: true };
}

/** 登出：只清本机会话，云商家那边的账号还在（账号是控制台建的，应用管不着） */
export async function signOutCloud(): Promise<void> {
  await clearCloudSession();
}
