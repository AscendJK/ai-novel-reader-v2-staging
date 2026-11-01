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
import { loadCloudConfig, getLiveSession } from "./auth";
import { onCloudGateChanged } from "./status";
import { pullCloudCells } from "./cell";
import { pullCloudProgress } from "./progress";
import { pullCloudStacks } from "./stack";
import type { CloudConfig } from "./client";
import { notifyCloudDataArrived } from "./realtime-notify";
import {
  applyPresenceList,
  cloudDeviceId,
  cloudDeviceName,
  resetSoftKick,
  shouldYieldMerge,
} from "./soft-kick";

/** phoenix 心跳间隔（官方客户端默认 30 秒） */
const HEARTBEAT_MS = 30_000;
/** 心跳多久没回就算断（两拍没回） */
const HEARTBEAT_TIMEOUT_MS = 60_000;
/** 重连间隔——固定慢节奏：断了说明要么网络坏了要么超限，快重试只会烧额度 */
const RECONNECT_MS = 5 * 60_000;
/** 建连超时：onopen 一直不来（代理黑洞/强制门户）时不许永远停在 connecting */
const CONNECT_TIMEOUT_MS = 15_000;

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
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
/** 每次连接的递增号：回调回来时对不上号就丢（防旧连接的迟到事件写进新连接的状态） */
let epoch = 0;
/** 合并那一趟的闸：事件风暴时同一刻只许一趟在飞；在飞期间到的门铃记一票，落定后补跑（第二遍审查红条：直接 return 会丢对端改动） */
let mergeInFlight = false;
let mergePending = false;
/** presence 本地全量名单（软互踢）：diff 增减往这里叠加，全量帧直接替换 */
let presencePeers: Array<{ deviceId: string; deviceName: string }> = [];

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
function send(
  ws: WebSocket,
  topic: string,
  event: string,
  payload: unknown,
): void {
  ws.send(JSON.stringify({ topic, event, payload, ref: String(Date.now()) }));
}

function wsUrl(cfg: CloudConfig): string {
  const base = cfg.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
  return `${base}/realtime/v1/websocket?apikey=${encodeURIComponent(cfg.publishableKey)}&vsn=1.0.0`;
}

/** 收到一帧变更后的合并：五类各取一回，判法全部复用 pull 那三只手 */
async function mergeAll(cfg: CloudConfig): Promise<void> {
  if (mergeInFlight) {
    mergePending = true;
    return;
  }
  // 软互踢（甲方案）：这台让位时自动合并停——手动按钮／开机趟／待补推账不走这里，照常工作
  if (shouldYieldMerge()) return;
  mergeInFlight = true;
  try {
    do {
      mergePending = false;
      const live = await getLiveSession(cfg);
      if (!live.ok) return;
      const session = live.session;
      // 各类红了只记 console：后台合并的失败不许打扰用户正在看的东西（判据钉「不抢回执」）
      const p = await pullCloudProgress({}, { cfg, session });
      if (p.status === "failed")
        console.warn("[realtime] 进度合并失败:", p.reason);
      for (const kind of ["notes", "summaries"] as const) {
        const s = await pullCloudCells(kind, {}, { cfg, session });
        if (s.status === "failed")
          console.warn(`[realtime] ${kind} 合并失败:`, s.reason);
      }
      for (const kind of ["maps", "graphs"] as const) {
        const s = await pullCloudStacks(kind, {}, { cfg, session });
        if (s.status === "failed")
          console.warn(`[realtime] ${kind} 合并失败:`, s.reason);
      }
      setState({ lastMergedAt: Date.now(), merges: status.merges + 1 });
      // 书架/UI 的计数读的是本机库与账：合并完广播一句，让挂着的界面重读那几样（不发请求）
      notifyCloudDataArrived();
    } while (mergePending);
  } catch (e) {
    // 后台合并的红不许打扰界面，也不许从 `void mergeAll` 那两处漏成 unhandled rejection
    //（第八轮 P3 深审）；这一趟作废，下一声门铃再合。
    console.warn("[realtime] 后台合并那一发抛了:", e);
  } finally {
    mergeInFlight = false;
  }
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (heartbeatWatchdog) {
    clearTimeout(heartbeatWatchdog);
    heartbeatWatchdog = null;
  }
}

function clearConnectTimer(): void {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

function scheduleReconnect(myEpoch: number, cfg: CloudConfig): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect(myEpoch, cfg);
  }, RECONNECT_MS);
}

function teardown(reason: string): void {
  epoch += 1;
  stopHeartbeat();
  clearConnectTimer();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    try {
      socket.close();
    } catch {
      /* 已经断了的 socket close 再抛没有信息量 */
    }
    socket = null;
  }
  // 软互踢状态跟着清（对抗复审实锤：登出前最后一帧"有别人"残留 ⇒ 新账号实时合并静默不工作＋横幅说假话）
  presencePeers = [];
  resetSoftKick();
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
  // onopen 不来＝连不上（代理黑洞/强制门户），不能永远停在 connecting。
  // 主动 close 让正常实现走 onclose 的统一收尾；下面的兜底是给"close 不回调 onclose"的 WebView。
  connectTimer = setTimeout(() => {
    connectTimer = null;
    if (myEpoch !== epoch || socket !== ws) return;
    console.info("[realtime] 建连超时（静默停用）");
    try {
      ws.close();
    } catch { /* 已经断了的 socket close 再抛没有信息量 */ }
    if (myEpoch !== epoch || socket !== ws) return;
    socket = null;
    stopHeartbeat();
    setState({ state: "down" });
    scheduleReconnect(myEpoch, cfg);
  }, CONNECT_TIMEOUT_MS);
  const topic = `realtime:public:cloud_data`;
  // presence 通道（软互踢，甲方案）：同一账号第二台设备活跃时先到的让位。
  // 房间名**固定**（不含 deviceId）：软互踢要的是同账号设备互见——各进各的房间就永远
  // 看不见对手。自己的身份（deviceId）在 join 载荷的 presence.key 里带。
  const presenceTopic = "realtime:anr-presence";

  ws.onopen = () => {
    if (myEpoch !== epoch || socket !== ws) return;
    clearConnectTimer();
    // ⚠ **不发 filter**（真云实测 2026-10-17）：云商 Realtime 在他项目上对任何列的
    // filter 都回 `invalid column for filter`（realtime#2086：服务端 filter 类型被一次
    // 不完整的迁移改坏，官方未修）——无 filter 实测延迟 0.6–1.1 秒。
    // 正确性不靠订阅过滤，靠两层既有闸门：事件只是门铃，合并走 REST＋用户会话的 pull，
    // 别人的行在 pull 那层一根毛都到不了本机（真云量过：别人读 A 的格回 200 []）。
    send(ws, topic, "phx_join", {
      config: {
        postgres_changes: [
          { event: "*", schema: "public", table: "cloud_data" },
        ],
      },
    });
    // presence join：把自己挂上去（deviceId+deviceName）。**不带 user_id**——
    // presence 名单只在本通道内可见，通道名带 deviceId＝各设备各一间房……不对：
    // 软互踢要的是"同账号的设备互见"，而通道名必须相同才能互相看见。用固定房间名
    // `anr-presence`。⚠ 代价（对抗复审#1，如实记）：同一 publishableKey 的**所有**用户
    // 设备同房——混入的陌生设备也会触发本台的让位提示（合并静默降级，手动路径仍在）；
    // 泄漏面＝UUID＋浏览器名，无账号无内容。按 user_id 分间才是根治，那要官方 SDK 的
    // Realtime 鉴权那套，暂不做。
    send(ws, presenceTopic, "phx_join", {
      config: {
        // ⚠ 真云实测（presence 验收臂）：`enabled: true` 必须带——只给 key 时房间建了但追踪不生效；
        // 元数据（device_name）也不能塞在 join 里，要 join ack 后走单独的 `presence`/`track` 事件。
        presence: { enabled: true, key: cloudDeviceId() },
      },
    });
    // track 等 présence join 的 ack 回来再发（发太早服务器还没建好追踪，静默丢——验收臂量过）
    setTimeout(() => {
      if (myEpoch !== epoch || socket !== ws) return;
      send(ws, presenceTopic, "presence", {
        type: "presence",
        event: "track",
        payload: { device_name: cloudDeviceName() },
      });
    }, 400);
    heartbeatTimer = setInterval(() => {
      try {
        send(ws, "phoenix", "heartbeat", {});
      } catch {
        /* 发不出去等 watchdog 判断 */
      }
      // 看门狗只在「没有在等的那一拍」时起表：每隔 30 秒发一拍，60 秒没回＝连丢两拍
      // 才断。每拍都 clear+重起的话，下一拍（30 秒后）会在看门狗（60 秒后）到点前
      // 把它清掉 ⇒ 超时永远不会触发（这个 bug 是生命周期判据抓出来的）。
      if (!heartbeatWatchdog) {
        heartbeatWatchdog = setTimeout(() => {
          console.info("[realtime] 心跳超时（静默停用）");
          teardown("heartbeat-timeout");
        }, HEARTBEAT_TIMEOUT_MS);
      }
    }, HEARTBEAT_MS);
    setState({ state: "live" });
  };

  ws.onmessage = (ev) => {
    if (myEpoch !== epoch) return;
    if (heartbeatWatchdog) {
      clearTimeout(heartbeatWatchdog);
      heartbeatWatchdog = null;
    }
    let msg: { topic?: string; event?: string; payload?: unknown };
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.topic === "phoenix" && msg.event === "phx_reply") return;
    // 真云（裸 phoenix 协议）的事件形状＝`event: "postgres_changes"` 在**顶层**，
    // 载荷在 `payload.data`（官方 SDK 才包成 `payload.postgres_changes` 数组）——两种都认。
    // 载荷内容不消费（大格被截断、filter 又不可用 ⇒ 收到的可能是别人的行）：只是门铃。
    if (msg.event === "postgres_changes") {
      void mergeAll(cfg);
      return;
    }
    const changes = (
      msg.payload as { postgres_changes?: unknown[] } | undefined
    )?.postgres_changes;
    if (Array.isArray(changes) && changes.length > 0) {
      void mergeAll(cfg);
      return;
    }
    // presence 帧（软互踢）：`presence_state`（全量名单）／`presence_diff`（增减）。
    // **真云实测（presence 验收臂）**：全量帧的名单**直接长在 payload 上**
    //（`payload["<deviceId>"] = { metas: [{ device_name }] }`），没有 `.state` 包一层——
    // 按 `.state` 读永远读空，这就是验收臂抓出来的形状错。diff 帧 joins/leaves 照文档。
    // 本地维护全量名单：state 替换、diff 叠加（diff 只带增减，phoenix 无周期性全量）。
    if (
      typeof msg.topic === "string" &&
      msg.topic.startsWith("realtime:anr-presence") &&
      (msg.event === "presence_state" || msg.event === "presence_diff")
    ) {
      const me = cloudDeviceId();
      if (msg.event === "presence_state") {
        const raw = (msg.payload ?? {}) as Record<
          string,
          { metas?: Array<{ device_name?: string }> } | undefined
        >;
        presencePeers = Object.entries(raw)
          .filter(([k]) => k !== me && raw[k]?.metas)
          .map(([k, v]) => ({
            deviceId: k,
            deviceName: v?.metas?.[0]?.device_name || "另一台设备",
          }));
      } else {
        const p = (msg.payload ?? {}) as {
          joins?: Record<string, { metas?: Array<{ device_name?: string }> }>;
          leaves?: Record<string, unknown>;
        };
        if (p.leaves)
          for (const k of Object.keys(p.leaves))
            presencePeers = presencePeers.filter((x) => x.deviceId !== k);
        if (p.joins) {
          for (const [k, v] of Object.entries(p.joins)) {
            if (k === me) continue;
            presencePeers = presencePeers.filter((x) => x.deviceId !== k);
            presencePeers.push({
              deviceId: k,
              deviceName: v?.metas?.[0]?.device_name || "另一台设备",
            });
          }
        }
      }
      applyPresenceList(presencePeers);
      return;
    }
  };

  ws.onerror = () => {
    /* close 事件会跟上来，判定放那边 */
  };
  ws.onclose = () => {
    if (myEpoch !== epoch) return;
    clearConnectTimer();
    stopHeartbeat();
    socket = null;
    // 断线退回「手动按钮兜底」：不自旋重连，慢节奏再试一次（额度超限的第一格表现就是这里）
    setState({ state: "down" });
    scheduleReconnect(epoch, cfg);
  };
}

/** 前置一变（开关／登录／登出）就重摆一次。开着且登录着才连。 */
export async function syncRealtimeWithGate(): Promise<void> {
  try {
    const cfg = await loadCloudConfig();
    if (cfg?.enabled !== true) {
      teardown("cloud-off");
      return;
    }
    const live = await getLiveSession(cfg);
    if (!live.ok || !live.session.userSub) {
      teardown("signed-out");
      return;
    }
    teardown("re-arm");
    epoch += 1;
    connect(epoch, cfg);
  } catch (e) {
    // useRealtime 两处 `void syncRealtimeWithGate()` 都是 fire-and-forget：前置那几只手
    // （loadCloudConfig/getLiveSession）一抛就漏成 unhandled rejection——接住说一声，
    // 这趟不摆，下次 gate 翻动再试（第八轮 P3 深审）。
    console.warn("[realtime] 重摆实时腿那一发抛了:", e);
  }
}

/** 应用退出/登出时显式停（登出那半由 auth 层调） */
export function stopRealtime(): void {
  teardown("stopped");
}

/** 应用装一次：跟着云总开关与会话的前置走（`onCloudGateChanged` 与探针同一只铃） */
export function useRealtime(): void {
  useEffect(() => {
    const off = onCloudGateChanged(() => {
      void syncRealtimeWithGate();
    });
    void syncRealtimeWithGate();
    return off;
  }, []);
}
