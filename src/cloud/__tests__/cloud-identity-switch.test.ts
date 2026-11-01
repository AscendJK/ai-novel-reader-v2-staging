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

/** 跨标签广播的桩：记 send、收注册，测试里手动投递（第八轮 P2 的两臂用） */
const bc = vi.hoisted(() => ({
  sends: [] as string[],
  handlers: new Map<string, Array<(m: unknown) => void>>(),
}));
vi.mock("@/lib/broadcast", () => ({
  broadcast: {
    send: (type: string) => { bc.sends.push(type); },
    on: (type: string, handler: (m: unknown) => void) => {
      const list = bc.handlers.get(type) ?? [];
      list.push(handler);
      bc.handlers.set(type, list);
      return () => {};
    },
  },
}));

import { saveCloudSession, clearCloudSession } from "../auth";
import { onCloudGateChanged } from "../status";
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
  bc.sends.length = 0;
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

/**
 * 第八轮 P2：总闸是每标签内存态——同标签那一趟上面钉着，跨标签那一半在这里：
 * 别的页换绑/登出时，本页的账本同样按内容记键、同样不带云身份，收到广播必须跟着收掉，
 * 并把显示层的探针踹醒（gate 不用等 3 分钟周期探针）。
 */
describe("云账号换绑的跨标签广播", () => {
  // 用独立的 user 作用域：上面那个 describe 已往默认键里写过会话（c），别让跨 describe
  // 的库状态把"冷启动首登"变成"换绑"
  it("换绑/登出要广播，同账号续期与冷启动首登不许发", async () => {
    await saveCloudSession(session("a"), "tag-bc");
    expect(bc.sends, "冷启动首登不广播").toEqual([]);

    await saveCloudSession(session("a"), "tag-bc");
    expect(bc.sends, "同账号续期不广播").toEqual([]);

    await saveCloudSession(session("b"), "tag-bc");
    expect(bc.sends, "换绑 A→B 要广播（别的页的 lastSent 同样串身份）").toEqual(["cloud-identity-changed"]);

    await clearCloudSession("tag-bc");
    expect(bc.sends, "登出也要广播").toEqual(["cloud-identity-changed", "cloud-identity-changed"]);
  });

  it("接收臂：别的页换绑，本页收账本＋踹醒探针", async () => {
    const probed = vi.fn();
    const off = onCloudGateChanged(probed);

    const handlers = bc.handlers.get("cloud-identity-changed") ?? [];
    expect(handlers.length, "auth 模块要在挂载时订阅广播").toBeGreaterThan(0);
    for (const h of handlers) h({ type: "cloud-identity-changed" });

    // 接收手是 async（动态 import 清账手），等它落定
    await vi.waitFor(() => {
      expect(gates.resetCloudSchedules, "本页的三份 lastSent 要跟着收掉").toHaveBeenCalled();
    });
    expect(gates.clearAllCellMarks, "本页的 GC 水位要跟着收掉").toHaveBeenCalled();
    expect(probed, "探针要被踹醒（立刻重探 gate）").toHaveBeenCalled();
    off();
  });

  it("接收手自己炸（清账手抛错／发版后 chunk 404 的同形）：接住说一声，不许落成 unhandled rejection，踹探针照常", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    gates.resetCloudSchedules.mockImplementationOnce(() => {
      throw new Error("清账手炸了");
    });
    const probed = vi.fn();
    const off = onCloudGateChanged(probed);

    const handlers = bc.handlers.get("cloud-identity-changed") ?? [];
    for (const h of handlers) h({ type: "cloud-identity-changed" });

    // fire-and-forget 那一发的 rejection 必须有人接：接住的形状是 warn 说一声
    // （裸 void 会落成 unhandled rejection——第八轮复审记档的那格）
    await vi.waitFor(() => {
      expect(warnSpy, "炸了要被接住并说出来，不许无声落进 unhandled rejection").toHaveBeenCalledWith(
        expect.stringContaining("[cloud]"),
        expect.any(Error),
      );
    });
    expect(probed, "清账那一发炸不炸，探针那一腿都照常踹").toHaveBeenCalled();
    off();
    warnSpy.mockRestore();
  });
});
