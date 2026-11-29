import * as db from "./database.js";
import { INTERNAL_SYNC_KEYS } from "./database.js";
import crypto from "node:crypto";

// Active connections: one clientId per username (primary device)
const connections = new Map(); // username → clientId
const connectionLastSeen = new Map(); // username → timestamp
// Known devices: all clientIds that have registered for a username
const knownDevices = new Map(); // username → Set<clientId>
const knownDevicesLastSeen = new Map(); // username → timestamp (last time any device was active)

// Session tokens: token → { username, createdAt }
const sessions = new Map();

const SESSION_MAX_AGE = 24 * 60 * 60 * 1000; // 24 hours
const CONNECTION_MAX_IDLE = 3 * 60 * 1000; // 3 minutes without heartbeat
const KNOWN_DEVICES_MAX_AGE = 24 * 60 * 60 * 1000; // 24 hours
const MAX_KNOWN_DEVICES_PER_USER = 10; // 每个用户最多保留的已知设备数（防止 clientId 无限膨胀）

// Periodic cleanup of stale sessions, connections, and known devices
setInterval(() => {
  const now = Date.now();
  // 清理过期的 session
  for (const [token, s] of sessions) {
    if (now - s.createdAt > SESSION_MAX_AGE) sessions.delete(token);
  }
  // 清理空闲的连接
  for (const [username, lastSeen] of connectionLastSeen) {
    if (now - lastSeen > CONNECTION_MAX_IDLE) {
      connections.delete(username);
      connectionLastSeen.delete(username);
    }
  }
  // 清理长时间不活跃的已知设备
  for (const [username, lastSeen] of knownDevicesLastSeen) {
    if (now - lastSeen > KNOWN_DEVICES_MAX_AGE) {
      knownDevices.delete(username);
      knownDevicesLastSeen.delete(username);
    }
  }
}, 60_000);

export function createSession(username) {
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { username, createdAt: Date.now() });
  return token;
}

export function validateSession(token) {
  if (!token) return null;
  const session = sessions.get(token);
  return session ? session.username : null;
}

export function removeSession(token) {
  sessions.delete(token);
}

/**
 * 管理员删用户时调用：撤掉该用户所有令牌与设备痕迹。
 * 只删库行不够——会话与 knownDevices 都在内存里，旧令牌还会活到 24h 过期；
 * 而 active_device 随用户数据一起删掉后，isActive 会回退到 knownDevices 并继续放行。
 */
export function removeUserSessions(username) {
  for (const [token, s] of sessions) {
    if (s.username === username) sessions.delete(token);
  }
  knownDevices.delete(username);
  knownDevicesLastSeen.delete(username);
  connections.delete(username);
  connectionLastSeen.delete(username);
}

export function register(username, clientId, token) {
  // Track known devices
  if (!knownDevices.has(username)) knownDevices.set(username, new Set());
  const devices = knownDevices.get(username);
  const isKnownDevice = devices.has(clientId);

  // 无论是否已知设备，都踢掉其他 session（单设备在线策略）
  devices.add(clientId);
  // 限制已知设备数量：超出上限时淘汰最旧的设备（按注册顺序，Set 迭代序）
  // 防止异常/恶意客户端用随机 clientId 无限注册导致内存膨胀。
  // R6F-3：淘汰必须跳过当前 active_device——Set 对已存在元素 add 不改序，
  // "最旧"的可能正是天天在用、且是 active 的那台；它被删出名单后下次心跳
  // 直接 session_expired → 客户端自动重注册 → 反手把**另一台**顶成登出，
  // 而用户手里明明只有一台设备在用。
  if (devices.size > MAX_KNOWN_DEVICES_PER_USER) {
    const activeNow = db.getSetting(username, "active_device");
    let oldest = null;
    for (const d of devices) {
      if (d !== activeNow) { oldest = d; break; }
    }
    if (oldest) devices.delete(oldest);
  }
  for (const [t, s] of sessions) {
    if (s.username === username && t !== token) {
      sessions.delete(t);
    }
  }
  // 方案A：持久化“活跃设备”。无论是否已知设备都无条件覆盖（后注册者优先，选项①）。
  // 重启后 active_device 仍在 SQLite 中，旧设备（clientId 不匹配）会在下一次
  // heartbeat/push 时因判定为“被顶替”而收到 kicked，从而收敛到单设备。
  db.setSetting(username, "active_device", clientId);
  db.setSetting(username, "active_device_at", Date.now());
  connections.set(username, clientId);
  connectionLastSeen.set(username, Date.now());

  if (isKnownDevice) {
    console.log(`[sync] device reconnected: ${username} (${clientId.slice(0, 8)})`);
  } else {
    console.log(`[sync] new device registered: ${username} (${clientId.slice(0, 8)})`);
  }

  let activeCount = 0;
  for (const [, s] of sessions) {
    if (s.username === username) activeCount++;
  }
  return activeCount || 1;
}

export function disconnect(username, clientId) {
  const c = connections.get(username);
  if (c === clientId) connections.delete(username);
}

export function heartbeat(username, clientId, token) {
  const devices = knownDevices.get(username);
  if (!devices || !devices.has(clientId)) return 0;

  // 方案A：持久化的活跃设备判定。若本设备不是当前 active_device，说明被另一台设备顶替
  // （后注册覆盖后，先注册方在此被识别为被迫下线）。返回 -2（被顶替），区别于 -1（会话过期）。
  const activeDevice = db.getSetting(username, "active_device");
  if (activeDevice && activeDevice !== clientId) {
    console.log(`[sync] heartbeat rejected: displaced by another device for ${username} (${clientId.slice(0, 8)})`);
    return -2; // Displaced by another device (kicked)
  }

  // Verify token belongs to this user
  if (token) {
    const session = sessions.get(token);
    if (!session) {
      console.log(`[sync] heartbeat rejected: session expired for ${username} (${clientId.slice(0, 8)})`);
      return -1; // Session was deleted (kicked by another device)
    }
    if (session.username !== username) {
      console.log(`[sync] heartbeat rejected: token username mismatch for ${username}`);
      return 0; // Token belongs to a different user
    }
  }

  const now = Date.now();
  connectionLastSeen.set(username, now);
  knownDevicesLastSeen.set(username, now);
  return 1;
}

/** Get online status for all users based on heartbeat timestamps */
export function getUsersOnlineStatus() {
  const now = Date.now();
  const result = {};
  for (const [username, lastSeen] of connectionLastSeen) {
    result[username] = {
      online: (now - lastSeen) < CONNECTION_MAX_IDLE,
      lastSeen,
    };
  }
  return result;
}

export function isActive(username, clientId) {
  // 方案A：默认以持久化的 active_device 为准（单设备在线）。
  // 若无持久化记录（历史数据/迁移前），回退到内存 knownDevices 判定，保证兼容。
  const activeDevice = db.getSetting(username, "active_device");
  if (activeDevice) {
    return activeDevice === clientId;
  }
  const devices = knownDevices.get(username);
  if (!devices) return false;
  return devices.has(clientId);
}

/**
 * 检查用户是否有活跃的在线设备
 * @param {string} username
 * @returns {{ online: boolean, deviceCount: number, lastSeen: number | null }}
 */
export function checkUserOnline(username) {
  const lastSeen = connectionLastSeen.get(username);
  const devices = knownDevices.get(username);
  const deviceCount = devices ? devices.size : 0;

  // 检查是否有活跃连接（3分钟内有心跳）
  const online = lastSeen ? (Date.now() - lastSeen) < CONNECTION_MAX_IDLE : false;

  return {
    online,
    deviceCount,
    lastSeen: lastSeen || null,
  };
}

/**
 * Get all device clientIds for a user
 * @param {string} username
 * @returns {string[]} Array of clientId strings
 */
export function getUserDevices(username) {
  const devices = knownDevices.get(username);
  return devices ? Array.from(devices) : [];
}

// Settings that contain sensitive data (API keys / cloud endpoint + cloud session) — never sync these
// (prefix match for user-specific keys like "api-providers:user1"; "cloud-auth:*" holds a token that can
//  read that person's whole cloud library, so it must never land on somebody else's server;
//  "cloud-pending:*" is the not-yet-uploaded list — book titles plus why each one failed, also per-person)
const SENSITIVE_PREFIXES = ["api-providers", "api-active-provider", "cloud-config", "cloud-auth", "cloud-pending"];
function isSensitiveKey(key) {
  return SENSITIVE_PREFIXES.some((p) => key.startsWith(p)) // 与客户端 isSensitiveSettingKey（user-utils.ts）同款谓词：无冒号门槛，宁可多挡（P3 镜像窄半格）;
}

// ── payload 归一化 ──
// 客户端记录可能缺后期新增的键（旧版本数据、undefined 被 JSON.stringify 静默丢弃），
// better-sqlite3 对命名参数缺键抛 "Missing named parameter"，而所有记录在同一个
// 事务里——一条坏记录会让整批回滚、客户端无限重试，同步从此卡死。
// 因此入库前补齐默认键；仍失败的记录单条跳过（catch 在事务内部，不触发回滚）。
function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
// 第九轮 P1-1：收包侧 fromFarFuture 拒 >24h 的戳，但上行 LWW（database.js 的
// WHERE @updatedAt >= updated_at）旧形状照收任意未来戳——钟快 >24h 的设备把
// NOW+2d 灌进服务端后，正常钟设备的编辑上行被 WHERE 静默拒、下行又被
// fromFarFuture 拒，两端永久分叉。制作人拍「钳位到到达时刻」：不丢数据，
// 把跑在未来的戳压到服务器当下；24h 以内的仍算新（A10 口径不动）。
// createdAt 只作展示、不进 LWW，但同样钳住免得界面显示荒唐年份。
const ABSURD_FUTURE_MS = 24 * 60 * 60 * 1000;
function clampTimestamp(v, nowMs) {
  const n = toNum(v);
  return n > nowMs + ABSURD_FUTURE_MS ? nowMs : n;
}
function normalizeSummary(s, nowMs = Date.now()) {
  return {
    ...s,
    chapterId: s.chapterId ?? null,
    chapterTitle: s.chapterTitle ?? "",
    content: s.content ?? "",
    tokensUsed: toNum(s.tokensUsed),
    createdAt: clampTimestamp(s.createdAt, nowMs),
    // updatedAt 必须是数字：LWW 的 WHERE @updatedAt >= updated_at 混入字符串
    // 会退化成类型序比较，破坏"最后写入胜出"
    updatedAt: clampTimestamp(s.updatedAt, nowMs),
    type: s.type ?? "chapter",
  };
}
function normalizeNote(n, nowMs = Date.now()) {
  return {
    ...n,
    chapterId: n.chapterId ?? null,
    chapterTitle: n.chapterTitle ?? "",
    content: n.content ?? "",
    source: n.source ?? "user",
    sourceLabel: n.sourceLabel ?? "",
    createdAt: clampTimestamp(n.createdAt, nowMs),
    updatedAt: clampTimestamp(n.updatedAt, nowMs),
  };
}
function normalizeTimestamped(t, nowMs = Date.now()) {
  return {
    ...t,
    createdAt: clampTimestamp(t.createdAt, nowMs),
    updatedAt: clampTimestamp(t.updatedAt, nowMs),
  };
}

// Merge changes into SQLite (last write wins by updatedAt)
// Returns { data, orphanedNovelIds, skipped } — orphanedNovelIds is the set of
// novelIds whose data was skipped because the novel doesn't exist on the server
// yet; the frontend retries after uploading the missing novels.
// skipped counts rows the server refused to store (missing keys / bad payload):
// silently dropping them is the hardest kind of data loss to notice, so the
// count travels back to the client and the route fails the push when it is
// large enough to mean something systemic.
export function mergeAndSave(username, changes, lastSyncTime = 0) {
  const orphanedNovelIds = new Set();
  let skippedBadPayload = 0;
  const skippedIds = [];
  const skipBad = (id, reason) => {
    skippedBadPayload++;
    if (skippedIds.length < 20) skippedIds.push(String(id ?? "?"));
    console.error("[sync] skip bad record:", id, reason);
  };
  const pushedRows =
    (changes.summaries?.length ?? 0) + (changes.notes?.length ?? 0) +
    (changes.maps?.length ?? 0) + (changes.graphs?.length ?? 0);

  db.db.transaction(() => {
    if (changes.summaries?.length) {
      for (const s of changes.summaries) {
        if (!s.id || !s.novelId) { skipBad(s?.id, "缺少 id/novelId"); continue; }
        if (!db.getNovel(s.novelId)) {
          orphanedNovelIds.add(s.novelId);
          continue; // skip orphaned records, track for retry
        }
        try {
          db.upsertSummary({ ...normalizeSummary(s), username });
        } catch (e) {
          skipBad(s.id, e?.message ?? e);
        }
      }
    }
    if (changes.notes?.length) {
      for (const n of changes.notes) {
        if (!n.id || !n.novelId) { skipBad(n?.id, "缺少 id/novelId"); continue; }
        if (!db.getNovel(n.novelId)) {
          orphanedNovelIds.add(n.novelId);
          continue;
        }
        try {
          db.upsertNote({ ...normalizeNote(n), username });
        } catch (e) {
          skipBad(n.id, e?.message ?? e);
        }
      }
    }
    if (changes.maps?.length) {
      for (const m of changes.maps) {
        if (!m.id || !m.novelId) { skipBad(m?.id, "缺少 id/novelId"); continue; }
        if (!db.getNovel(m.novelId)) {
          orphanedNovelIds.add(m.novelId);
          continue;
        }
        try {
          db.upsertMap({ ...normalizeTimestamped(m), username, data: JSON.stringify(m.data ?? null) });
        } catch (e) {
          skipBad(m.id, e?.message ?? e);
        }
      }
    }
    if (changes.graphs?.length) {
      for (const g of changes.graphs) {
        if (!g.id || !g.novelId) { skipBad(g?.id, "缺少 id/novelId"); continue; }
        if (!db.getNovel(g.novelId)) {
          orphanedNovelIds.add(g.novelId);
          continue;
        }
        try {
          db.upsertGraph({ ...normalizeTimestamped(g), username, data: JSON.stringify(g.data ?? null) });
        } catch (e) {
          skipBad(g.id, e?.message ?? e);
        }
      }
    }
    if (changes.settings && Object.keys(changes.settings).length > 0) {
      for (const [key, value] of Object.entries(changes.settings)) {
        // 内部键与下发侧同一份清单（R6F-2）：active_device 只归 register/heartbeat 管，
        // 从 push 进来的那一格一个字节都不落——落了就是把单设备在线判定改写成任意值。
        if (value !== undefined && value !== null && !isSensitiveKey(key) && !INTERNAL_SYNC_KEYS.has(key)) {
          db.setSetting(username, key, value);
        }
      }
    }
    if (changes.progress?.readingPositions && Object.keys(changes.progress.readingPositions).length > 0) {
      for (const [novelId, pos] of Object.entries(changes.progress.readingPositions)) {
        if (pos && pos.chapterId) {
          try {
            db.saveProgress(username, novelId, String(pos.chapterId), toNum(pos.chapterIndex), toNum(pos.updatedAt) || Date.now());
          } catch (e) {
            console.error("[sync] skip bad progress record:", novelId, e?.message ?? e);
          }
        }
      }
    }
    // 修复根因4：同步 lastOpened（最后打开时间），仅更新该字段，不覆盖已有 chapterId/chapterIndex。
    // R6F-4：进度行不存在时 UPDATE 是静默 no-op（changes=0、无日志）——另一台的书架
    // "最近打开"静默陈旧，客户端只见同步成功。改成 upsert：只占行、不带章（chapter_id
    // 落 NULL），已存在的行照旧只动 last_opened。
    if (changes.progress?.lastOpened && Object.keys(changes.progress.lastOpened).length > 0) {
      for (const [novelId, openedAt] of Object.entries(changes.progress.lastOpened)) {
        if (openedAt) {
          try {
            db.db.prepare(
              `INSERT INTO reading_progress (username, novel_id, chapter_id, chapter_index, last_opened, updated_at)
               VALUES (?, ?, NULL, NULL, ?, 0)
               ON CONFLICT(username, novel_id) DO UPDATE SET last_opened = max(excluded.last_opened, reading_progress.last_opened)`
            ).run(username, novelId, toNum(openedAt));
          } catch (e) {
            console.error("[sync] skip bad lastOpened record:", novelId, e?.message ?? e);
          }
        }
      }
    }
  })();

  // Capture AFTER transaction — upserts use Date.now() so updated_at <= lastSyncAt
  const lastSyncAt = Date.now();
  const data = db.gatherSyncData(username, lastSyncTime);
  data.lastSyncAt = lastSyncAt;

  /**
   * H9（2026-10-15 夜量的那一格）：**服务器这四张表各有多少行**。
   *
   * 为什么要有它：后端那份副本被清过／换过一台之后，客户端的水位只涨不落、又只有"增量推"这一条腿
   * ⇒ **历史不会自己回去**（新设备登录后端时拉不到老设备的历史）。客户端拿这个数与本机行数比：
   * 少了就说明"我这边的历史在这边没了" ⇒ 下一趟全量重扫一次（客户端那侧带 24 小时节流）。
   */
  const countOf = (t) => {
    try { return db.db.prepare(`select count(*) as n from ${t} where username = ?`).get(username)?.n ?? 0; }
    catch { return 0; }
  };
  const tableCounts = {
    summaries: countOf("summaries"), notes: countOf("notes"), maps: countOf("maps"), graphs: countOf("graphs"),
  };

  return {
    data,
    orphanedNovelIds: Array.from(orphanedNovelIds),
    skipped: { badPayload: skippedBadPayload, total: pushedRows, ids: skippedIds },
    tableCounts,
  };
}
