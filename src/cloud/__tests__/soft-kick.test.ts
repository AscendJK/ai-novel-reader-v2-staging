/**
 * 软互踢（甲方案）判据：
 * ① deviceId 按 profile 持久化（两次调用同一枚；生成一次落 localStorage）；
 * ② applyPresenceList：名单里有别台 ⇒ 让位（yielded=true）；全下线 ⇒ 自动夺回；
 * ③ 自己的 deviceId 不触发让位（同 profile 双标签页不互踢）；
 * ④ requestTakeover 手动夺回；shouldYieldMerge 是 mergeAll 的闸；
 * ⑤ 真实 WebSocket 帧（presence_state/diff）走 realtime.ts 的 onmessage 判定——
 *    presence_state 带别台 ⇒ yielded；leave 唯一对手 ⇒ 自动夺回。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB, setCurrentUser } from "@/db/database";
import { createFakeCloud, FAKE_ACCOUNT } from "../fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "../auth";

const USER = "reader";

async function setupSignedIn() {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  const fake = createFakeCloud({ accounts: [FAKE_ACCOUNT], books: [] });
  const cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
  await saveCloudConfig(cfg);
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error("登录失败");
  await saveCloudSession(signed.session);
  return { fake, cfg };
}

describe("deviceId（profile 持久化）", () => {
  it("两次调用同一枚；落 localStorage", async () => {
    localStorage.removeItem("novel-reader-cloud-device");
    const { cloudDeviceId } = await import("../soft-kick");
    const a = cloudDeviceId();
    const b = cloudDeviceId();
    expect(a).toBe(b);
    expect(localStorage.getItem("novel-reader-cloud-device")).toBe(a);
  });
});

describe("applyPresenceList（让位判定）", () => {
  beforeEach(async () => {
    localStorage.removeItem("novel-reader-cloud-device");
    await sharedDB.settings.clear();
  });

  it("名单里有别台 ⇒ 让位＋记录对面名字", async () => {
    const sk = await import("../soft-kick");
    sk.applyPresenceList([{ deviceId: "other-device", deviceName: "测试机" }]);
    expect(sk.softKickState()).toMatchObject({ peerOnline: true, yielded: true, peerName: "测试机" });
  });

  it("名单里只有自己 ⇒ 不让位（同 profile 双标签页不互踢）", async () => {
    const sk = await import("../soft-kick");
    const me = sk.cloudDeviceId();
    sk.applyPresenceList([{ deviceId: me, deviceName: "自己" }]);
    expect(sk.softKickState().yielded).toBe(false);
  });

  it("对手下线 ⇒ 自动夺回（yielded 回 false）", async () => {
    const sk = await import("../soft-kick");
    sk.applyPresenceList([{ deviceId: "other", deviceName: "对手" }]);
    expect(sk.softKickState().yielded).toBe(true);
    sk.applyPresenceList([]);
    expect(sk.softKickState().yielded).toBe(false);
  });

  it("requestTakeover 手动夺回（对手还在也放行——用户的决定）", async () => {
    const sk = await import("../soft-kick");
    sk.applyPresenceList([{ deviceId: "other", deviceName: "对手" }]);
    sk.requestTakeover();
    expect(sk.softKickState().yielded).toBe(false);
    expect(sk.softKickState().peerOnline).toBe(true); // 对手还在，横幅语义保留
  });
});

describe("realtime presence 帧判定（真实 WebSocket 形状）", () => {
  beforeEach(async () => {
    localStorage.removeItem("novel-reader-cloud-device");
    await sharedDB.settings.clear();
  });

  it("presence_state 带别台 ⇒ 让位；presence_diff leaves 唯一对手 ⇒ 自动夺回", async () => {
    const { fake } = await setupSignedIn();
    const rt = await import("../realtime");
    const sk = await import("../soft-kick");

    const deliverBag: { fn: ((msg: unknown) => void) | null } = { fn: null };
    vi.stubGlobal("WebSocket", class {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: unknown = null; onclose: unknown = null;
      close(): void {}
      send(): void {}
      constructor() {
        queueMicrotask(() => { this.onopen?.(); });
        queueMicrotask(() => { deliverBag.fn = (msg: unknown) => this.onmessage?.({ data: JSON.stringify(msg) }); });
      }
    });

    await rt.syncRealtimeWithGate();
    await vi.waitFor(() => expect(rt.realtimeStatus().state).toBe("live"));
    expect(sk.shouldYieldMerge()).toBe(false);

    // presence_state：名单里有别台
    await vi.waitFor(() => expect(deliverBag.fn).toBeTruthy());
    deliverBag.fn?.({ topic: "realtime:anr-presence:x", event: "presence_state", payload: { "other-device-1": { metas: [{ device_name: "测试机" }] }, [sk.cloudDeviceId()]: { metas: [{ device_name: "本机" }] } } });
    expect(sk.softKickState().yielded).toBe(true);
    // 让位期间 postgres_changes 事件来了：mergeAll 闸挡住（merges 不涨）
    const before = rt.realtimeStatus().merges;
    deliverBag.fn?.({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: { data: { table: "cloud_data" } } });
    expect(rt.realtimeStatus().merges).toBe(before);
    // 唯一对手下线 ⇒ 自动夺回
    deliverBag.fn?.({ topic: "realtime:anr-presence:x", event: "presence_diff", payload: { leaves: { "other-device-1": {} } } });
    expect(sk.softKickState().yielded).toBe(false);
    // 夺回后事件照常合并
    deliverBag.fn?.({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: { data: { table: "cloud_data" } } });
    await vi.waitFor(() => expect(rt.realtimeStatus().merges).toBe(before + 1));
    vi.unstubAllGlobals();
    rt.stopRealtime();
    void fake;
  });
});
