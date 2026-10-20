/**
 * 多标签页协作（BroadcastChannel 那一层）：两个标签页＝两个模块实例（各一枚单例、各一枚 tabId）。
 * 钉的是"跨页说话"的五格：①别页消息送达 ②自己发的不回声（否则 logout 自我循环）
 * ③通配符能看到全部 ④取消订阅后不再收 ⑤一个 handler 抛错不影响其他 handler。
 *
 * jsdom 没有 BroadcastChannel：这里用一个进程内小枢纽（真派发、异步 postMessage），
 * 两个实例都挂在同一枢纽上——判的是**协作语义**，不是浏览器实现。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** 进程内 BroadcastChannel 枢纽：同名通道互相投递，不回投给发送者自己 */
function installHub() {
  const channels = new Set<FakeChannel>();
  class FakeChannel {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    readonly name: string;
    closed = false;
    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const c of channels) {
        if (c === this || c.closed || c.name !== this.name) continue;
        // 真 BroadcastChannel 是异步派发；用微任务模拟（同步派发会掩盖"监听先挂"的时序问题）
        queueMicrotask(() => c.onmessage?.({ data }));
      }
    }
    close() {
      this.closed = true;
      channels.delete(this);
    }
  }
  vi.stubGlobal("BroadcastChannel", FakeChannel as never);
  return { channels };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

async function newTab() {
  // 每个标签页一份全新模块图（单例＋tabId 各自独立）
  vi.resetModules();
  const mod = await import("../broadcast");
  return mod.broadcast;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("多标签页协作（broadcast）", () => {
  it("A 页发 sync-complete ⇒ B 页收到；A 页自己不回声", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    expect(tabA.getTabId()).not.toBe(tabB.getTabId()); // 两页身份必须不同

    const rangA = vi.fn();
    const rangB = vi.fn();
    tabA.onSyncComplete(rangA);
    tabB.onSyncComplete(rangB);

    tabA.send("sync-complete");
    await flush();
    expect(rangB, "别的标签页要收到").toHaveBeenCalledTimes(1);
    // 注：BroadcastChannel 规范本就不把消息投回发送频道，产品里那行 `source === tabId`
    // 是为了"万一环境回投"的防御。这条钉的是端到端语义（A 不会自己再收一遍），
    // **不是**那行守卫本身——变异抽检证明摘掉那行这条也不会红（等价变异）。
    expect(rangA, "发送页自己不许回声").not.toHaveBeenCalled();
  });

  it("带载荷的消息原样送到（user-switched 带用户名、data-changed 带 payload）", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    const users: string[] = [];
    const changes: unknown[] = [];
    tabB.onUserSwitched((u) => users.push(u));
    tabB.onDataChanged((p) => changes.push(p));

    tabA.send("user-switched", "乙");
    tabA.send("data-changed", { kind: "notes" });
    await flush();
    expect(users).toEqual(["乙"]);
    expect(changes).toEqual([{ kind: "notes" }]);
  });

  it("通配符收全部类型；按类型的监听只收自己那一类", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    const all: string[] = [];
    const syncOnly = vi.fn();
    tabB.on("*", (m) => all.push(m.type));
    tabB.on("sync-complete", syncOnly);

    tabA.send("sync-complete");
    tabA.send("logout");
    await flush();
    expect(all).toEqual(["sync-complete", "logout"]);
    expect(syncOnly).toHaveBeenCalledTimes(1);
  });

  it("取消订阅后不再收（登出那一路不能留着旧监听）", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    const rang = vi.fn();
    const off = tabB.onSyncComplete(rang);
    tabA.send("sync-complete");
    await flush();
    expect(rang).toHaveBeenCalledTimes(1);
    off();
    tabA.send("sync-complete");
    await flush();
    expect(rang).toHaveBeenCalledTimes(1); // 摘掉之后不再响
  });

  it("一个 handler 抛错不连累其他 handler（错误隔离）", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = vi.fn();
    tabB.on("logout", () => { throw new Error("handler 炸了"); });
    tabB.on("logout", ok);
    tabA.send("logout");
    await flush();
    expect(ok, "前一个 handler 抛错，后一个照样收到").toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalled(); // 不静默
    errSpy.mockRestore();
  });

  it("close 之后 send 不再投递（通道已关不发广播）", async () => {
    installHub();
    const tabA = await newTab();
    const tabB = await newTab();
    const rang = vi.fn();
    tabB.onSyncComplete(rang);
    tabA.close();
    tabA.send("sync-complete");
    await flush();
    expect(rang).not.toHaveBeenCalled();
  });
});
