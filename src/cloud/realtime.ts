/**
 * Realtime 那条腿（件二）：`cloud_data` 一变就叫醒合并，不用等人按「读取云端书库」。
 *
 * **口径（方案 docs/纯网页用户功能对齐方案.md 件二）**：
 * - 收到远端变更 → 直接复用现有 pull 函数（progress／cells／stacks），合并判法一处不新写；
 * - **这是后台顺手合，不抢界面回执**：红了只记 console，不弹任何 UI 红字——「读取云端书库」
 *   那颗按钮的回执语义是用户主动那一趟的，两处不许混；
 * - 断线／超限／连不上：**静默停用**，按钮照旧（手动那一发就是备胎）。不重试自旋；
 * - 只订阅 `cloud_data`；`cloud_books` 池子目录不订阅，仍手动刷；
 * - 不新增用户可见开关、不新增设置项。
 *
 * **为什么手写 WebSocket 而不引官方 SDK**：整个产品云端层（client.ts／auth.ts）
 * 只依赖 REST 形状（`fetch`＋拼 URL），不背 SDK；Realtime 的 wire 协议就是 phoenix 消息
 * （JSON：`topic/event/payload/ref`），postgres_changes 订阅只用到四种事件——
 * 为这一条腿引一个 SDK（及其依赖树）不划算，而手写这一段反而把「连上、订上、收着、断了」
 * 四格都摆在我们自己的判据眼皮底下。协议细节照官方 Realtime 文档（wss://<project>/realtime/v1，
 * apikey 走查询串，心跳 phoenix "heartbeat"，client → server "phx_join"）。
 *
 * **凭据与纪律**：连接地址从 `CloudConfig.baseUrl` 长出来（口径 ㉓ 同源：代码里不出现任何云域名），
 * apikey 与会话 token 只放查询串与订阅载荷，不落任何新存储。额度超限的表现就是断连——
 * 正好落进「静默停用」这一格，不用为它写专门的错误处理。
 */

import { useEffect } from "react";
import { loadCloudConfig, loadCloudSession } from "./auth";
import { onCloudGateChanged } from "./status";
import { pullCloudCells } from "./cell";
import { pullCloudProgress } from "./progress";
import { pullCloudStacks } from "./stack";
import type { CloudConfig } from "./client";
import { notifyCloudDataArrived } from "./realtime-notify";

/** phoenix 心跳间隔（官方客户端默认 30 秒） */
const HEARTBEAT_MS = 30_000;
/** 心跳多久没回就算断（两拍没回） */
const HEARTBEAT_TIMEOUT_MS = 60_000;
/** 重连间隔——固定慢节奏：断了说明要么网络坏了要么超限，快重试只会烧额度 */
const RECONNECT_MS = 5 * 60_000;

export interface RealtimeStatus {
  state: "off" | "connecting" | "live" | "down";
  /** 最近一次「叫醒合并」的时刻（epoch ms；0＝还没有过） */
  lastMergedAt: number;
  /** 累计合并趟数（诊断用，不上界面） */
  merges: number;
}

type StateListener = (s: RealtimeStatus) => void;

const status: RealtimeStatus = { state: "off", lastMergedAt: 0, merges: 0 };
const listeners = new Set<StateListener>();
let socket: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatWatchdog: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
/** 每次连接的递增号：回调回来时对不上号就丢（防旧连接的迟到事件写进新连接的状态） */
let epoch = 0;
/** 合并那一趟的闸：事件风暴时同一刻只许一趟在飞 */
let mergeInFlight = false;

function setState(patch: Partial<RealtimeStatus>): void {
  Object.assign(status, patch);
  for (const l of listeners) l({ ...status });
}

export function realtimeStatus(): RealtimeStatus {
  return { ...status };
}

export function onRealtimeStatus(l: StateListener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** phoenix 一帧。`ref` 用递增整数（协议不校验内容，但要一个字段） */
function send(ws: WebSocket, topic: string, event: string, payload: unknown): void {
  ws.send(JSON.stringify({ topic, event, payload, ref: String(Date.now()) }));
}

function wsUrl(cfg: CloudConfig): string {
  const base = cfg.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
  return `${base}/realtime/v1/websocket?apikey=${encodeURIComponent(cfg.publishableKey)}&vsn=1.0.0`;
}

/** 收到一帧变更后的合并：五类各取一回，判法全部复用 pull 那三只手 */
async function mergeAll(cfg: CloudConfig): Promise<void> {
  if (mergeInFlight) return;
  mergeInFlight = true;
  try {
    const session = await loadCloudSession();
    if (!session) return;
    // 各类红了只记 console：后台合并的失败不许打扰用户正在看的东西（判据钉「不抢回执」）
    const p = await pullCloudProgress({}, { cfg, session });
    if (p.status === "failed") console.warn("[realtime] 进度合并失败:", p.reason);
    for (const kind of ["notes", "summaries"] as const) {
      const s = await pullCloudCells(kind, {}, { cfg, session });
      if (s.status === "failed") console.warn(`[realtime] ${kind} 合并失败:`, s.reason);
    }
    for (const kind of ["maps", "graphs"] as const) {
      const s = await pullCloudStacks(kind, {}, { cfg, session });
      if (s.status === "failed") console.warn(`[realtime] ${kind} 合并失败:`, s.reason);
    }
    setState({ lastMergedAt: Date.now(), merges: status.merges + 1 });
    // 书架/UI 的计数读的是本机库与账：合并完广播一句，让挂着的界面重读那几样（不发请求）
    notifyCloudDataArrived();
  } finally {
    mergeInFlight = false;
  }
}

function stopHeartbeat(): void {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (heartbeatWatchdog) { clearTimeout(heartbeatWatchdog); heartbeatWatchdog = null; }
}

function teardown(reason: string): void {
  epoch += 1;
  stopHeartbeat();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (socket) {
    try { socket.close(); } catch { /* 已经断了的 socket close 再抛没有信息量 */ }
    socket = null;
  }
  console.info(`[realtime] 停用（${reason}）——「读取云端书库」按钮照旧`);
  setState({ state: "down" });
  return;
}

function connect(myEpoch: number, cfg: CloudConfig): void {
  if (myEpoch !== epoch) return;
  setState({ state: "connecting" });
  let ws: WebSocket;
  try {
    ws = new WebSocket(wsUrl(cfg));
  } catch (e) {
    console.warn("[realtime] 建连失败（静默停用）:", e);
    setState({ state: "down" });
    return;
  }
  socket = ws;
  const topic = `realtime:public:cloud_data`;

  ws.onopen = () => {
    if (myEpoch !== epoch) return;
    // ⚠ **不发 filter**（真云实测 2026-10-17）：云商 Realtime 在他项目上对任何列的
    // filter 都回 `invalid column for filter`（realtime#2086：服务端 filter 类型被一次
    // 不完整的迁移改坏，官方未修）——无 filter 实测延迟 0.6–1.1 秒。
    // 正确性不靠订阅过滤，靠两层既有闸门：事件只是门铃，合并走 REST＋用户会话的 pull，
    // 别人的行在 pull 那层一根毛都到不了本机（真云量过：别人读 A 的格回 200 []）。
    send(ws, topic, "phx_join", {
      config: {
        postgres_changes: [{ event: "*", schema: "public", table: "cloud_data" }],
      },
    });
    heartbeatTimer = setInterval(() => {
      try { send(ws, "phoenix", "heartbeat", {}); } catch { /* 发不出去等 watchdog 判断 */ }
      if (heartbeatWatchdog) clearTimeout(heartbeatWatchdog);
      heartbeatWatchdog = setTimeout(() => {
        console.info("[realtime] 心跳超时（静默停用）");
        teardown("heartbeat-timeout");
      }, HEARTBEAT_TIMEOUT_MS);
    }, HEARTBEAT_MS);
    setState({ state: "live" });
  };

  ws.onmessage = (ev) => {
    if (myEpoch !== epoch) return;
    if (heartbeatWatchdog) { clearTimeout(heartbeatWatchdog); heartbeatWatchdog = null; }
    let msg: { topic?: string; event?: string; payload?: unknown };
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.topic === "phoenix" && msg.event === "phx_reply") return;
    // 真云（裸 phoenix 协议）的事件形状＝`event: "postgres_changes"` 在**顶层**，
    // 载荷在 `payload.data`（官方 SDK 才包成 `payload.postgres_changes` 数组）——两种都认。
    // 载荷内容不消费（大格被截断、filter 又不可用 ⇒ 收到的可能是别人的行）：只是门铃。
    if (msg.event === "postgres_changes") { void mergeAll(cfg); return; }
    const changes = (msg.payload as { postgres_changes?: unknown[] } | undefined)?.postgres_changes;
    if (Array.isArray(changes) && changes.length > 0) void mergeAll(cfg);
  };

  ws.onerror = () => { /* close 事件会跟上来，判定放那边 */ };
  ws.onclose = () => {
    if (myEpoch !== epoch) return;
    stopHeartbeat();
    socket = null;
    // 断线退回「手动按钮兜底」：不自旋重连，慢节奏再试一次（额度超限的第一格表现就是这里）
    setState({ state: "down" });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect(epoch, cfg);
    }, RECONNECT_MS);
  };
}

/** 前置一变（开关／登录／登出）就重摆一次。开着且登录着才连。 */
export async function syncRealtimeWithGate(): Promise<void> {
  const cfg = await loadCloudConfig();
  if (cfg?.enabled !== true) { teardown("cloud-off"); return; }
  const session = await loadCloudSession();
  if (!session?.userSub) { teardown("signed-out"); return; }
  teardown("re-arm");
  epoch += 1;
  connect(epoch, cfg);
}

/** 应用退出/登出时显式停（登出那半由 auth 层调） */
export function stopRealtime(): void {
  teardown("stopped");
}

/** 应用装一次：跟着云总开关与会话的前置走（`onCloudGateChanged` 与探针同一只铃） */
export function useRealtime(): void {
  useEffect(() => {
    const off = onCloudGateChanged(() => { void syncRealtimeWithGate(); });
    void syncRealtimeWithGate();
    return off;
  }, []);
}
