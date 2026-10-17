/**
 * 软互踢（甲方案，制作人 2026-10-17 拍）：同一云端账号在第二台设备活跃时，
 * 先到的那台**让位**——停掉自动实时合并，界面提示，用户手动点「这台继续读」夺回。
 *
 * **实现＝Realtime 的 presence 通道**（不是新表、不是新 kind）：
 * - presence 是 phoenix 协议自带的"谁在线"机制：join 载荷里带 `presence` 配置，
 *   每台把自己 `{deviceId, deviceName}` 挂上去；有人上下线时通道里广播
 *   `presence_state`（全量在线名单）／`presence_diff`（增减）。
 * - **零 SQL 改动**（不动 cloud_data_kind_in 的 CHECK、建库脚本不用重跑）——
 *   这正是绕开"第六类 kind"口径反复的关键。
 * - **deviceId 按浏览器 profile 持久化**（localStorage 一次生成永久用）：
 *   同一台开两个标签页共享同一枚 id，自己不踢自己。
 *
 * **让位的边界（钉死，不许扩大）**：被让位只停**自动实时合并**（mergeAll 那条腿）——
 * 手动「读取云端书库」、开机甲那一趟、待补推账（flushUnsent）**全部照走**。
 * 离线攒的改动照常上去：被让位的台恰恰可能是攒了进度要上的那台（对抗复审 D18 的场景），
 * 把那半也停了就是把 E4 打残。
 *
 * **为什么是"软"**：后端那种真互踢（handleKicked 清会话退登录门）在云端做不了——
 * 云商 auth 允许一个账号 N 台有效会话，服务器不归我们管。软踢的语义＝
 * "后到的那台赢，先到的降级成手动"，与后端互踢的方向一致、力度温和。
 */

const DEVICE_ID_KEY = "novel-reader-cloud-device";
const DEVICE_NAME_KEY = "novel-reader-cloud-device-name";

/** 这台设备的身份：localStorage 一次生成永久用（同一 profile 的所有标签页共享＝自己不踢自己） */
export function cloudDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

/** 设备名给提示语用（浏览器＋平台粗粒度；不含任何账号信息） */
export function cloudDeviceName(): string {
  const saved = localStorage.getItem(DEVICE_NAME_KEY);
  if (saved) return saved;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const browser = ua.includes("Edg") ? "Edge" : ua.includes("Chrome") ? "Chrome" : ua.includes("Firefox") ? "Firefox" : ua.includes("Safari") ? "Safari" : "浏览器";
  const platform = /iPhone|iPad|Android/.test(ua) ? "移动设备" : ua.includes("Mac") ? "Mac" : ua.includes("Win") ? "Windows" : "设备";
  return `${platform}上的${browser}`;
}

export function renameThisDevice(name: string): void {
  localStorage.setItem(DEVICE_NAME_KEY, name.trim());
}

// ── 在线名单与让位状态 ──

export interface PeerDevice {
  deviceId: string;
  deviceName: string;
}

export interface SoftKickState {
  /** 有没有别的设备在线（presence 名单里除自己外还有谁） */
  peerOnline: boolean;
  /** 自己是否已让位（停自动实时合并；手动路径不受影响） */
  yielded: boolean;
  /** 让位时对面那台的名字（提示语用） */
  peerName: string | null;
}

type SoftKickListener = (s: SoftKickState) => void;

const softKick: SoftKickState = { peerOnline: false, yielded: false, peerName: null };
const softKickListeners = new Set<SoftKickListener>();

function setSoftKick(patch: Partial<SoftKickState>): void {
  Object.assign(softKick, patch);
  for (const l of softKickListeners) l({ ...softKick });
}

export function softKickState(): SoftKickState {
  return { ...softKick };
}

export function onSoftKick(l: SoftKickListener): () => void {
  softKickListeners.add(l);
  return () => softKickListeners.delete(l);
}

/**
 * presence 名单来了一帧：除自己外还有别人 ⇒ 让位；别人全下线 ⇒ 自己自动夺回
 * （对面关掉了，这台不用人点就恢复实时合并——夺回是安全的，因为那时没有互拽的对手了）。
 */
export function applyPresenceList(peers: PeerDevice[]): void {
  const me = cloudDeviceId();
  const other = peers.find((p) => p.deviceId && p.deviceId !== me);
  if (other) {
    setSoftKick({ peerOnline: true, yielded: true, peerName: other.deviceName || "另一台设备" });
  } else {
    // 全下线自动夺回；手动夺回（用户点按钮）走 requestTakeover
    setSoftKick({ peerOnline: false, yielded: false, peerName: null });
  }
}

/** 用户点了「这台继续读」：夺回实时合并。若对面还在，两边会开始互拽——如实放行（用户的决定） */
export function requestTakeover(): void {
  setSoftKick({ yielded: false });
}

/** Realtime 合并前问一句：这台让位了吗？（realtime.ts 的 mergeAll 闸） */
export function shouldYieldMerge(): boolean {
  return softKick.yielded;
}

/**
 * 换身份／云闸重摆时清零（对抗复审实锤：模块级状态没有 reset——登出前最后一帧是
 * "有别人"的话，新账号的实时合并静默不工作、横幅对新账号说假话）。
 * 由 realtime.ts 的 syncRealtimeWithGate（teardown 路径）调。
 */
export function resetSoftKick(): void {
  setSoftKick({ peerOnline: false, yielded: false, peerName: null });
}
