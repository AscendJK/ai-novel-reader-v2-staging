/**
 * 云端那条腿"通不通"的**显示用**读数（2026-10-16 制作人拍：顶栏要把两条腿都算进来）。
 *
 * 为什么需要它：后端那条腿有 15 秒一次的心跳当**连续读数**，云端**没有**——云只在"有数据
 * 要推/要取"时才发请求（8 秒防抖），闲着的时候它通不通没人知道。这只 store 把两路信号收成一处：
 *   ① **周期轻探针**（`useCloudStatusProbe`：3 分钟一发 `limit=1`，只在页面可见时发）；
 *   ② **会话那一格的失败**（`getLiveSession` 续不上 ⇒ 这台机器等于没登录云）。
 *
 * 三条边界，都是刻意的：
 * - **它只是读数**：不参与任何同步决策、自己不发请求、不进任何 payload。删掉它，两条腿照旧跑。
 * - **只有一个写者**：`gate`（关着／没登录／就绪）由探针那一只 hook 读了 `cfg.enabled` 与"有没有会话"
 *   之后写进来，别的模块只调 `noteCloudOk`／`noteCloudFail` 喂**一次结果**——免得同一个事实两个出处。
 * - **"抖动"与"语义错"分开**：`offline`／`server` 是网络抖动 ⇒ 连着 2 次才翻牌（防抖，与后端
 *   "连续 3 次心跳失败"同一种阻尼）；`key_bad`／`grant_missing`／`table_missing` 这类是配置或授权
 *   真坏了 ⇒ 一次就翻（等两轮只会把问题晚报 3 分钟）。
 */
import { create } from "zustand";
import type { CloudErrorKind } from "./client";

/** 连着几次"网络类"失败才算离线（与后端"3 次心跳"同一种阻尼；取 2 是因为探针 3 分钟一发） */
export const CLOUD_FAIL_STREAK_TO_DEGRADED = 2;

/** 这一格的前置：还没探过／云关着／云开着但没登录／就绪（开着且有会话） */
export type CloudGate = "loading" | "off" | "signed_out" | "ready";
/** 就绪之后那条腿自己的结论 */
export type CloudLeg = "unknown" | "online" | "degraded";

export interface CloudLegStatus {
  gate: CloudGate;
  leg: CloudLeg;
  /** 故障的原因（复用 `CLOUD_ERROR_TEXT` 那套 kind；面板上就照它说） */
  reason: CloudErrorKind | null;
  /** 最近一次"通"的时刻（面板写"多久以前"） */
  lastOkAt: number | null;
  /** 本机那本"还没上云"的账有几处（读本机账，不发请求） */
  pending: number;
  /** 连败计数（网络类；成功即清零） */
  failStreak: number;
}

const EMPTY: CloudLegStatus = { gate: "loading", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 };

export const useCloudStatusStore = create<CloudLegStatus>(() => ({ ...EMPTY }));

/** 网络抖动类：要连败才翻牌；其余（钥匙／授权／表桶没建／策略…）一次就翻 */
export function isBlipKind(kind: CloudErrorKind): boolean {
  return kind === "offline" || kind === "server";
}

/** 探针算出来的前置 ＋ 本机待上云的处数（**只有探针调它**） */
export function setCloudGate(gate: CloudGate, pending: number): void {
  useCloudStatusStore.setState({ gate, pending });
}

/** 探针成功一发 */
export function noteCloudOk(at: number = Date.now()): void {
  useCloudStatusStore.setState({ leg: "online", reason: null, lastOkAt: at, failStreak: 0 });
}

/**
 * 一发失败。网络类累计到 `CLOUD_FAIL_STREAK_TO_DEGRADED` 才翻牌（这之前仍显示上一次的结论：
 * 一发抖不代表掉线）；语义类立刻翻。
 */
export function noteCloudFail(kind: CloudErrorKind): void {
  const { failStreak } = useCloudStatusStore.getState();
  const streak = failStreak + 1;
  if (isBlipKind(kind) && streak < CLOUD_FAIL_STREAK_TO_DEGRADED) {
    useCloudStatusStore.setState({ failStreak: streak });
    return;
  }
  useCloudStatusStore.setState({ leg: "degraded", reason: kind, failStreak: streak });
}

/** 把那条腿的结论清回"没探过"（关云／退出登录／换用户时用；`gate` 由探针接着写） */
export function resetCloudLeg(): void {
  useCloudStatusStore.setState({ leg: "unknown", reason: null, lastOkAt: null, failStreak: 0 });
}

/** 整格清干净（换用户那一刻用：别把上一位的结论留给下一位） */
export function resetCloudStatus(): void {
  useCloudStatusStore.setState({ ...EMPTY });
}

/**
 * "云这一格的前置变了"（配置存了／登录了／登出了／清了）——探针订阅它，**立刻重探一发**，
 * 不必等下一个 3 分钟。与 `pending.ts` 的 `onCloudPendingChanged` 同一形状（进程内监听表，不走 CustomEvent）。
 */
const gateListeners = new Set<() => void>();

export function onCloudGateChanged(listener: () => void): () => void {
  gateListeners.add(listener);
  return () => { gateListeners.delete(listener); };
}

export function notifyCloudGateChanged(): void {
  for (const listener of [...gateListeners]) listener();
}

/**
 * 「最近一次探通」在界面上用**钟点**写（`14:32`）。
 *
 * 为什么不用"3 分钟前"：算相对时间就得在渲染里读 `Date.now()`，而 React 的纯度规则不许
 * （`npm run lint` 的 `react-hooks/purity` 当场抓过这一处）。钟点只依赖存下来的那枚时刻，
 * 渲染是纯的；要更细的"多久以前"得另起一只 ticking state，为一个提示语不值当。
 */
export function clockText(at: number | null): string {
  if (!at) return "";
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
