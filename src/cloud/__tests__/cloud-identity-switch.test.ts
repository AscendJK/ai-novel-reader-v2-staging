/**
 * 第七轮 P1#6：换「云账号」必须总闸清账。
 *
 * saveCloudSession/clearCloudSession 是登录/登出/续期的全部咽喉。三份 `lastSent`
 * （cell/stack/progress）按 `kind|content_hash` 记键、**不带云身份**；GC 水位
 * （marks）只按后端登录名分格、同样不带云身份——旧形状里登出 A 登入 B 之后：
 * ①本机没改过的内容推 B 全部落 unchanged：一发不发、回执说「云端已经是最新的」
 *   假话、E4 待补账被销；②GC 按 A 的水位把 B 从未收过的墓碑物理删掉，从 B 拉取
 * 时已删内容复活。
 *
 * 判据：身份**变了**（含登出到无会话）⇒ 清；同账号续期/重存 ⇒ 照常过；
 * 冷启动首登（无上一份会话可比）⇒ 不清。reset-schedules 三格与 marks 的挂点
 * 各有既有判据（E6 / 退仓族），这里只钉"咽喉在正确的时机拉闸"。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import "fake-indexeddb/auto";

const gates = vi.hoisted(() => ({
  resetCloudSchedules: vi.fn(),
  clearAllCellMarks: vi.fn(),
}));
vi.mock("../reset-schedules", () => ({ resetCloudSchedules: gates.resetCloudSchedules }));
vi.mock("../marks", () => ({ clearAllCellMarks: gates.clearAllCellMarks }));

import { saveCloudSession, clearCloudSession } from "../auth";
import type { CloudSession } from "../client";

const session = (sub: string): CloudSession => ({
  accessToken: `at-${sub}`,
  refreshToken: `rt-${sub}`,
  expiresAt: Date.now() + 3_600_000,
  userSub: sub,
});

beforeEach(() => {
  localStorage.clear();
  gates.resetCloudSchedules.mockClear();
  gates.clearAllCellMarks.mockClear();
});

describe("云账号换绑的总闸（P1#6）", () => {
  it("登出 ⇒ 清；换绑 A→B ⇒ 清；同账号续期 ⇒ 不清；冷启动首登 ⇒ 不清", async () => {
    await saveCloudSession(session("a")); // 冷启动首登：没有上一份会话，无从谈"换"
    expect(gates.resetCloudSchedules, "首登没有上一份账可串").not.toHaveBeenCalled();
    expect(gates.clearAllCellMarks).not.toHaveBeenCalled();

    await saveCloudSession(session("a")); // 续期/重存同一身份
    expect(gates.resetCloudSchedules, "同一身份不许惊动任何账").not.toHaveBeenCalled();
    expect(gates.clearAllCellMarks).not.toHaveBeenCalled();

    await saveCloudSession(session("b")); // 换绑 A→B
    expect(gates.resetCloudSchedules, "换绑必须清三份 lastSent（否则 B 的推送全落 unchanged）").toHaveBeenCalledTimes(1);
    expect(gates.clearAllCellMarks, "换绑必须清 GC 水位（否则 B 名下已删内容复活）").toHaveBeenCalledTimes(1);

    await clearCloudSession(); // 登出 B
    expect(gates.resetCloudSchedules).toHaveBeenCalledTimes(2);
    expect(gates.clearAllCellMarks).toHaveBeenCalledTimes(2);

    await saveCloudSession(session("c")); // 登出之后另登 C：没有上一份会话可比
    expect(gates.resetCloudSchedules, "登出已清过一次，冷状态首登不重复清").toHaveBeenCalledTimes(2);
    expect(gates.clearAllCellMarks).toHaveBeenCalledTimes(2);
  });
});
