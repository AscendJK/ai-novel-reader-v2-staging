/**
 * 第七轮 P1#5 的发送端半格：响应别页 sync-complete 的那一趟**不许再广播**。
 *
 * 乒乓的三个半边各在一处：AppLayout 收到就 pushNow（接收端）、push 成功就广播
 * `sync-client.ts` 的 syncOnce 尾部（发送端）、空载荷也照发。接收端带 `silent:true`
 * 之后，A 推→广播→B 静默交换（不再广播）→ 链条终止；本判据钉的是"silent 趟
 * 不广播、正常趟照旧广播"，两臂成对（只钉一半挡不住有人把两处一起改坏）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("@/lib/broadcast", () => ({
  broadcast: { send, onSyncComplete: vi.fn(() => () => {}), onUserSwitched: vi.fn(() => () => {}), onLogout: vi.fn(() => () => {}), on: vi.fn(() => () => {}) },
}));
vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ merged: true, data: {} }) })),
}));

import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";
import type { SyncData } from "../types";

const USER = "quiet-peer-user";
const SYNC_TIME_KEY = `novel-reader-last-sync-time:${USER}`;

function newClient() {
  localStorage.setItem("sync-username", USER);
  localStorage.setItem("sync-clientId", "device-1");
  localStorage.setItem(SYNC_TIME_KEY, "0");
  const client = new SyncClient();
  client.start({
    gatherChanges: async (): Promise<GatherResult> => ({
      data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<SyncData>,
      hasMore: false,
      maxUpdatedAt: 5_000,
    }),
    applyData: async () => {},
    isAiRunning: () => false,
    onKicked: () => {},
  });
  return client;
}

beforeEach(() => {
  localStorage.clear();
  send.mockClear();
});

describe("sync-complete 广播的静默闸（P1#5）", () => {
  it("正常 push 成功 ⇒ 照旧广播（别的标签页靠它立刻拿到新数据）", async () => {
    const client = newClient();
    expect(await client.pushNow()).toBe(true);
    expect(send, "正常趟必须广播").toHaveBeenCalledWith("sync-complete");
    client.stop();
  });

  it("silent 趟（响应别页的交换）成功 ⇒ 不许再广播，否则两标签无限乒乓", async () => {
    const client = newClient();
    expect(await client.pushNow({ silent: true })).toBe(true);
    expect(send, "静默趟广播了＝乒乓没断").not.toHaveBeenCalled();
    client.stop();
  });
});
