/**
 * 「这句话还没说出口」那本账（round 2 批次 1b / R-17 的删除侧，口径 ㊁ 批次 9 扩成两半句）
 *
 * 后端那半句＝`POST /leave`，云上那半句＝按那一枚字节指纹摘我自己名下那五格。
 * **两位各记各的，两半都说完整行才消失**；它记的是"还没送达"，不是"我删过什么"（不许当历史读）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { userKey } from "@/lib/user-utils";
import { setCurrentUser } from "@/db/database";

const apiFetchMock = vi.fn();
vi.mock("@/lib/api-client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

import {
  enqueuePendingLeave,
  getPendingLeaves,
  getPendingCloudHalves,
  getPendingRetreats,
  clearPendingLeave,
  markCloudDelivered,
  flushPendingLeaves,
  cancelPendingRetreats,
} from "../pending-leave";

const KEY = "novel-reader-pending-leave";

beforeEach(() => {
  apiFetchMock.mockReset();
  localStorage.setItem("sync-username", "alice");
  setCurrentUser("alice");
  localStorage.removeItem(userKey(KEY));
});

afterEach(() => {
  localStorage.removeItem(userKey("novel-reader-pending-leave"));
  localStorage.removeItem("sync-username");
});

describe("pending leave 队列", () => {
  it("入队去重并可读回", () => {
    enqueuePendingLeave("n1");
    enqueuePendingLeave("n1");
    enqueuePendingLeave("n2");
    expect(getPendingLeaves()).toEqual(["n1", "n2"]);
  });

  it("网络失败时队列原样保留", async () => {
    enqueuePendingLeave("n1");
    apiFetchMock.mockRejectedValue(new Error("offline"));
    expect(await flushPendingLeaves()).toEqual([]);
    expect(getPendingLeaves()).toEqual(["n1"]);
  });

  it("服务器 404 视为已完成并出队", async () => {
    enqueuePendingLeave("n1");
    apiFetchMock.mockResolvedValue({ ok: false, status: 404 });
    expect(await flushPendingLeaves()).toEqual(["n1"]);
    expect(getPendingLeaves()).toEqual([]);
  });

  it("500 不算完成，留在队列里下次再试", async () => {
    enqueuePendingLeave("n1");
    apiFetchMock.mockResolvedValue({ ok: false, status: 500 });
    expect(await flushPendingLeaves()).toEqual([]);
    expect(getPendingLeaves()).toEqual(["n1"]);
  });

  it("逐个补发，中途断网则已成功的出队、其余保留", async () => {
    enqueuePendingLeave("n1");
    enqueuePendingLeave("n2");
    apiFetchMock
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockRejectedValueOnce(new Error("offline"));
    expect(await flushPendingLeaves()).toEqual(["n1"]);
    expect(getPendingLeaves()).toEqual(["n2"]);
  });

  it("队列按用户隔离，不会把别人的待删清单灌进本账号", async () => {
    enqueuePendingLeave("n1");
    setCurrentUser("bob");
    localStorage.setItem("sync-username", "bob");
    expect(getPendingLeaves()).toEqual([]);
    clearPendingLeave("n1"); // bob 名下不该动到 alice 的条目
    setCurrentUser("alice");
    localStorage.setItem("sync-username", "alice");
    expect(getPendingLeaves()).toEqual(["n1"]);
  });

  it("㊁：一行记两位——带指纹才欠云上那半句，两位都划完整行才消失", () => {
    enqueuePendingLeave("n1", "f".repeat(64));
    expect(getPendingCloudHalves()).toEqual([{ novelId: "n1", contentHash: "f".repeat(64), leaveSent: false, cloudSent: false }]);
    clearPendingLeave("n1");
    expect(getPendingLeaves(), "后端那句说完了").toEqual([]);
    expect(getPendingCloudHalves().map((r) => r.novelId), "云上那句还没说 ⇒ 行必须留着（提前消失＝那五格永远挂在云上）").toEqual(["n1"]);
    markCloudDelivered(["n1"]);
    expect(getPendingRetreats(), "两半都说完了 ⇒ 账上不许留历史").toEqual([]);
  });

  it("㊁：算不出指纹（空串）就没有云上那半句可说 ⇒ 只欠后端那一位", () => {
    enqueuePendingLeave("n9");
    expect(getPendingLeaves()).toEqual(["n9"]);
    expect(getPendingCloudHalves(), "没指纹就不许让补发那一只手去猜一本摘").toEqual([]);
  });

  it("㊁：旧格式那本账（纯 id 数组）读得出来，云上那一位直接算说完", () => {
    localStorage.setItem(userKey(KEY), JSON.stringify(["legacy-1"]));
    expect(getPendingLeaves()).toEqual(["legacy-1"]);
    expect(getPendingCloudHalves()).toEqual([]);
  });

  it("第八轮 P1：重导同书 ⇒ 撤销删除账两半（enqueue 命中旧行不再挡路，补发不再摘刚回来的书）", () => {
    // 首删：后端那半说完了（leaveSent），云上那半欠着 ⇒ 行保留在账上
    enqueuePendingLeave("n1", "f".repeat(64));
    clearPendingLeave("n1");
    expect(getPendingRetreats().map((r) => r.novelId)).toEqual(["n1"]);
    // 用户把书导回来了 ⇒ 两半账一起作废
    cancelPendingRetreats("n1");
    expect(getPendingRetreats(), "重导即撤销：账上不许再留这一行").toEqual([]);
    // 重导后再删一次：enqueue 不许被旧行挡住
    enqueuePendingLeave("n1", "f".repeat(64));
    expect(getPendingLeaves(), "重导后再删，后端那半句必须重新记账").toEqual(["n1"]);
  });
});
