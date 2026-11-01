/**
 * Realtime 的**生命周期**半边（合并映射之外）：
 *  - 前置三态：云关/未登录不建连，状态要落到 down；
 *  - 状态订阅：connecting → live →（停用）down，退订后不再收；
 *  - 心跳：30 秒发一拍，60 秒没回就静默停用并关 socket；
 *  - 断线：不原地自旋，5 分钟后慢节奏重连一次；
 *  - 旧连接迟到的帧：epoch 对不上必须丢，不许写进新连接的状态；
 *  - teardown 要把软互踢/在线名单一起清掉（登出前最后一帧"有别人"不许残留给下一位）。
 *
 * 并合路径（事件→五类各取一回、在飞门铃补跑）在 `realtime.test.ts`；
 * presence 帧形状在 `soft-kick.test.ts`——这里不重复。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  loadCfg: vi.fn(),
  loadSession: vi.fn(),
  pull: vi.fn(),
  /** 非 null 时 getLiveSession 直接抛（第八轮 P3 深审：fire-and-forget 调用方的接法判据用） */
  liveReject: null as Error | null,
}));

vi.mock("../auth", () => ({
  loadCloudConfig: m.loadCfg,
  loadCloudSession: m.loadSession,
  getLiveSession: vi.fn(async () => {
    if (m.liveReject) throw m.liveReject;
    const session = await m.loadSession();
    return session ? { ok: true, session } : { ok: false, kind: "not_signed_in" };
  }),
}));
vi.mock("../progress", () => ({ pullCloudProgress: m.pull }));
vi.mock("../cell", () => ({ pullCloudCells: m.pull }));
vi.mock("../stack", () => ({ pullCloudStacks: m.pull }));

import { syncRealtimeWithGate, stopRealtime, realtimeStatus, onRealtimeStatus } from "../realtime";
import { applyPresenceList, resetSoftKick, softKickState, cloudDeviceId } from "../soft-kick";

const CFG = { enabled: true, baseUrl: "https://cloud.example.test", publishableKey: "pk" };
const SESSION = { userSub: "user-1", accessToken: "token" };

class FakeWS {
  static instances: FakeWS[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  closed = false;
  url: string;
  constructor(url: string) { this.url = url; FakeWS.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; }
  open() { this.onopen?.(); }
  deliver(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop() { this.onclose?.(); }
}

beforeEach(() => {
  FakeWS.instances = [];
  vi.stubGlobal("WebSocket", FakeWS);
  vi.clearAllMocks();
  m.liveReject = null;
  m.loadCfg.mockResolvedValue(CFG);
  m.loadSession.mockResolvedValue(SESSION);
  m.pull.mockResolvedValue({ status: "done", applied: 0, kept: 0 });
  localStorage.clear();
  resetSoftKick();
  stopRealtime();
});

afterEach(() => {
  stopRealtime();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("前置三态与状态订阅", () => {
  it("云关着 / 未登录 ⇒ 不建连，状态落 down", async () => {
    m.loadCfg.mockResolvedValue({ ...CFG, enabled: false });
    await syncRealtimeWithGate();
    expect(FakeWS.instances).toHaveLength(0);
    expect(realtimeStatus().state).toBe("down");

    m.loadCfg.mockResolvedValue(CFG);
    m.loadSession.mockResolvedValue(null);
    await syncRealtimeWithGate();
    expect(FakeWS.instances).toHaveLength(0);
    expect(realtimeStatus().state).toBe("down");
  });

  it("订阅者能看到 connecting → live → down，退订之后不再收", async () => {
    const seen: string[] = [];
    const off = onRealtimeStatus((s) => seen.push(s.state));

    await syncRealtimeWithGate();
    expect(realtimeStatus().state).toBe("connecting");
    FakeWS.instances[0].open();
    expect(realtimeStatus().state).toBe("live");
    expect(seen).toContain("connecting");
    expect(seen).toContain("live");

    off();
    const before = seen.length;
    stopRealtime();
    expect(seen).toHaveLength(before);
  });

  it("开连之后发的是两发 join（cloud_data + presence），且带同一套凭据", async () => {
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];
    expect(ws.url).toContain("apikey=pk");
    ws.open();

    expect(ws.sent).toHaveLength(2);
    const frames = ws.sent.map((s) => JSON.parse(s));
    expect(frames.map((f) => f.event)).toEqual(["phx_join", "phx_join"]);
    expect(frames.map((f) => f.topic)).toEqual(["realtime:public:cloud_data", "realtime:anr-presence"]);
    expect(frames[1].payload.config.presence.enabled).toBe(true);
  });
});

describe("心跳与断线", () => {
  it("30 秒发一拍心跳；60 秒没回 ⇒ 静默停用并关 socket", async () => {
    vi.useFakeTimers();
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];
    ws.open();
    expect(ws.sent).toHaveLength(2);

    vi.advanceTimersByTime(30_000);
    const heartbeat = JSON.parse(ws.sent.at(-1)!);
    expect(heartbeat.topic).toBe("phoenix");
    expect(heartbeat.event).toBe("heartbeat");

    vi.advanceTimersByTime(59_999);
    expect(realtimeStatus().state, "还没到两拍（60 秒）不许断").toBe("live");
    vi.advanceTimersByTime(1);
    expect(ws.closed).toBe(true);
    expect(realtimeStatus().state).toBe("down");
  });

  it("30 秒那一拍有回包 ⇒ 60 秒不许误杀；下一拍再没回包仍然会超时", async () => {
    vi.useFakeTimers();
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];
    ws.open();

    vi.advanceTimersByTime(30_000);
    ws.deliver({ topic: "phoenix", event: "phx_reply", payload: {} });
    vi.advanceTimersByTime(30_000); // 60 秒：回包已清掉看门狗，不许断
    expect(realtimeStatus().state, "有回包还被当成超时＝health 检查自己杀人").toBe("live");
    expect(ws.closed).toBe(false);

    // 60 秒这一拍没有回包 → 再等 60 秒必须断
    vi.advanceTimersByTime(60_000);
    expect(ws.closed).toBe(true);
    expect(realtimeStatus().state).toBe("down");
  });

  it("onopen 15 秒不来 ⇒ 落 down 并关 socket；5 分钟后只重连一次", async () => {
    vi.useFakeTimers();
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];

    vi.advanceTimersByTime(14_999);
    expect(realtimeStatus().state, "14.999 秒还不许判死").toBe("connecting");
    vi.advanceTimersByTime(1);
    expect(ws.closed, "建连超时要主动关掉挂着的 socket").toBe(true);
    expect(realtimeStatus().state).toBe("down");

    vi.advanceTimersByTime(5 * 60_000);
    expect(FakeWS.instances, "建连超时后走同一条 5 分钟慢重连").toHaveLength(2);
    expect(realtimeStatus().state).toBe("connecting");
    stopRealtime();
  });

  it("正常 open ⇒ 建连超时被清掉，不会在 15 秒后误杀活连接", async () => {
    vi.useFakeTimers();
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];
    ws.open();

    vi.advanceTimersByTime(15_000);
    expect(ws.closed).toBe(false);
    expect(realtimeStatus().state).toBe("live");
    stopRealtime();
  });

  it("断线 ⇒ 先落 down，5 分钟后慢节奏重连一次（不是原地自旋）", async () => {
    vi.useFakeTimers();
    await syncRealtimeWithGate();
    const first = FakeWS.instances[0];
    first.open();
    expect(realtimeStatus().state).toBe("live");

    first.drop();
    expect(realtimeStatus().state).toBe("down");
    expect(FakeWS.instances).toHaveLength(1);

    vi.advanceTimersByTime(5 * 60_000);
    expect(FakeWS.instances).toHaveLength(2);
    expect(realtimeStatus().state).toBe("connecting");
  });

  it("旧连接迟到的变更帧 ⇒ epoch 不符，一趟合并都不许跑", async () => {
    await syncRealtimeWithGate();
    const old = FakeWS.instances[0];
    old.open();

    // 重新摆一次闸：teardown 关掉旧连接、epoch +1，再建新连接
    await syncRealtimeWithGate();
    const fresh = FakeWS.instances[1];
    fresh.open();
    const before = realtimeStatus().merges;

    old.deliver({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(realtimeStatus().merges, "旧连接迟到的帧不许叫醒合并").toBe(before);

    fresh.deliver({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: {} });
    await vi.waitFor(() => expect(realtimeStatus().merges).toBe(before + 1));
  });
});

describe("presence 增减", () => {
  it("第二台加入 ⇒ 让位并记住名字；自己的 join 忽略；重复 join 去重；leave 自动夺回", async () => {
    await syncRealtimeWithGate();
    const ws = FakeWS.instances[0];
    ws.open();
    const me = cloudDeviceId();

    // 自己那一发 join 不许把自己当对手
    ws.deliver({
      topic: "realtime:anr-presence", event: "presence_diff",
      payload: { joins: { [me]: { metas: [{ device_name: "本机" }] } } },
    });
    expect(softKickState()).toMatchObject({ peerOnline: false, yielded: false });

    ws.deliver({
      topic: "realtime:anr-presence", event: "presence_diff",
      payload: { joins: { "other-device": { metas: [{ device_name: "客厅那台" }] } } },
    });
    expect(softKickState()).toMatchObject({ peerOnline: true, yielded: true, peerName: "客厅那台" });

    // 同一台重复 join：只更新名字，不叠加成两个对手
    ws.deliver({
      topic: "realtime:anr-presence", event: "presence_diff",
      payload: { joins: { "other-device": { metas: [{ device_name: "卧室那台" }] } } },
    });
    expect(softKickState()).toMatchObject({ peerOnline: true, yielded: true, peerName: "卧室那台" });

    ws.deliver({
      topic: "realtime:anr-presence", event: "presence_diff",
      payload: { leaves: { "other-device": {} } },
    });
    expect(softKickState(), "对手全下线就自动夺回，不要等用户手点").toMatchObject({
      peerOnline: false, yielded: false, peerName: null,
    });
  });
});

describe("teardown 的清场", () => {
  it("停用会把软互踢与在线名单一起清掉（不许把上一位账号的横幅留给下一位）", async () => {
    applyPresenceList([{ deviceId: "other-device", deviceName: "客厅那台" }]);
    expect(softKickState()).toMatchObject({ peerOnline: true, yielded: true, peerName: "客厅那台" });

    m.loadCfg.mockResolvedValue({ ...CFG, enabled: false });
    await syncRealtimeWithGate();

    expect(softKickState()).toEqual({ peerOnline: false, yielded: false, peerName: null });
  });
});

// ================================================================ fire-and-forget 的接法（第八轮 P3 深审）
describe("重摆腿自己炸要接住（P3 深审）", () => {
  it("getLiveSession 抛 ⇒ syncRealtimeWithGate 落定不抛，warn 说一声（useRealtime 两处 void 不许漏 unhandled rejection）", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    m.liveReject = new Error("清账手炸了");
    await expect(syncRealtimeWithGate()).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[realtime]"), expect.any(Error));
    // 炸的时候不许留下半摆的状态：连一只 socket 都不该建
    expect(FakeWS.instances).toHaveLength(0);
    warnSpy.mockRestore();
  });
});
