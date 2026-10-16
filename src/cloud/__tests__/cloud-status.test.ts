/**
 * 云那一格（顶栏两条腿里的"云"）的读数：状态机 ＋ `pingCloud` 那一发的形状。
 *
 * 这一档判的是 2026-10-16 制作人拍的三条：**3 分钟一发**、**连着 2 次失败才算离线**、
 * 以及"关着云／没登录"根本不进"通不通"这一格（那是另外两格）。探针的时序在
 * `useCloudStatusProbe.test.tsx` 里判，这里判纯逻辑与那一发的形状。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CLOUD_FAIL_STREAK_TO_DEGRADED, isBlipKind, noteCloudFail, noteCloudOk, resetCloudStatus, setCloudGate,
  useCloudStatusStore,
} from "@/cloud/status";
import { pingCloud } from "@/cloud/client";

const CFG = { baseUrl: "https://probe.example.test", publishableKey: "pk_probe_only", enabled: true };
const SESSION = { accessToken: "token-a", refreshToken: "refresh-a", expiresAt: Date.now() + 3_600_000, userSub: "sub-a" };

beforeEach(() => { resetCloudStatus(); });

describe("云那一格的状态机", () => {
  it("网络类：**一发不翻、两发才翻**（防抖），成功即回绿并把计数清零", () => {
    setCloudGate("ready", 0);
    noteCloudFail("offline");
    expect(useCloudStatusStore.getState().leg, "一发抖不代表掉线——这一下就该判成 offline 的话，探针抖一次全站就闪红").toBe("unknown");
    expect(useCloudStatusStore.getState().failStreak).toBe(1);

    noteCloudFail("offline");
    expect(useCloudStatusStore.getState().leg).toBe("degraded");
    expect(useCloudStatusStore.getState().reason).toBe("offline");

    noteCloudOk(1_700_000_000_000);
    expect(useCloudStatusStore.getState()).toMatchObject({ leg: "online", reason: null, lastOkAt: 1_700_000_000_000, failStreak: 0 });
  });

  it("语义类（钥匙坏／没授权／表没建）**一次就翻**，不等第二轮", () => {
    setCloudGate("ready", 0);
    noteCloudFail("key_bad");
    expect(useCloudStatusStore.getState()).toMatchObject({ leg: "degraded", reason: "key_bad" });
  });

  it("对照臂：一次抖动之后来一次成功 ⇒ 计数清零（下一次抖动**不**直接翻牌，显示停在「在线」）", () => {
    setCloudGate("ready", 0);
    noteCloudFail("offline");
    noteCloudOk();
    noteCloudFail("offline");
    expect(useCloudStatusStore.getState(), "上一次那发抖要是留在计数里，两次不相邻的抖动就能凑成一次掉线")
      .toMatchObject({ leg: "online", failStreak: 1 });
  });

  it("闸门三格与「那条腿的结论」是两件事：关云／退出登录既不进结论、也不留下上一次的结论", () => {
    setCloudGate("ready", 2);
    noteCloudFail("offline");
    noteCloudFail("offline");
    expect(useCloudStatusStore.getState().leg).toBe("degraded");

    resetCloudStatus();
    expect(useCloudStatusStore.getState(), "换用户那一刻要把整格清干净（别把上一位的结论留给下一位）")
      .toMatchObject({ gate: "loading", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 });
  });

  it("哪几类算「抖动」（要连败）：只有 offline／server", () => {
    expect(isBlipKind("offline")).toBe(true);
    expect(isBlipKind("server")).toBe(true);
    for (const k of ["key_bad", "grant_missing", "table_missing", "bucket_missing", "policy_missing", "data_table_missing", "no_config", "not_signed_in"] as const) {
      expect(isBlipKind(k), `${k} 是"配置/授权真坏了"，不该等第二轮`).toBe(false);
    }
    expect(CLOUD_FAIL_STREAK_TO_DEGRADED).toBe(2);
  });
});

describe("pingCloud：一发极小的只读，错类与别处同一口径", () => {
  const fetchOk = (body = "[]", status = 200) => vi.fn(async () => new Response(body, { status }));

  it("200 ⇒ ok；且那一发**只问一列一行**（不列目录、不读五格）", async () => {
    const cloudFetch = fetchOk();
    const r = await pingCloud(CFG, SESSION, { cloudFetch });
    expect(r).toEqual({ ok: true });
    expect(cloudFetch).toHaveBeenCalledTimes(1);
    const url = String((cloudFetch.mock.calls[0] as unknown as [string])[0]);
    expect(url, "探针要的就是这一发最小读").toContain("/rest/v1/cloud_books?select=content_hash&limit=1");
  });

  it("401 permission denied ⇒ grant_missing（**不是** key_bad：那句提示要人跑授权 SQL，不是换钥匙）", async () => {
    const cloudFetch = vi.fn(async () => new Response('{"code":"42501","message":"permission denied for table cloud_books"}', { status: 401 }));
    expect(await pingCloud(CFG, SESSION, { cloudFetch })).toEqual({ ok: false, kind: "grant_missing" });
  });

  it("连不上（fetch 抛）⇒ offline（＝「没收到过回话」，与 `listCloudBooks` 同一口径）", async () => {
    const cloudFetch = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    expect(await pingCloud(CFG, SESSION, { cloudFetch })).toEqual({ ok: false, kind: "offline" });
  });

  it("对照臂：没配地址／钥匙 ⇒ no_config，且**一发都不发**", async () => {
    const cloudFetch = fetchOk();
    expect(await pingCloud({ ...CFG, baseUrl: "" }, SESSION, { cloudFetch })).toEqual({ ok: false, kind: "no_config" });
    expect(cloudFetch, "地址都没配就不该打公网").not.toHaveBeenCalled();
  });
});
