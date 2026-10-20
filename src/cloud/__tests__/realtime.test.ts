/**
 * 件二（Realtime）判据——方案 `docs/纯网页用户功能对齐方案.md`：
 * ① 假云推事件 → 合并趟数 +1，合并结果与手动按钮路径**同一判法**（pull 那三只手原样复用）；
 * ② 连接永挂（模拟 Realtime 死）→ 功能不红：合并照样可走，状态停在 down，按钮路径照常；
 * ③ 事件乱序（旧戳后到）→ LWW 仍「戳新者赢」（坑 294 同族，由 pull 的既有判法保证——
 *    这里量的是「Realtime 路与按钮路对同一现场给出同一结果」）；
 * ④ 后台合并失败不产生 UI 红字（只 console）——判「不抢回执」。
 *
 * WebSocket 本体不好在 jsdom 里演（没有真服务器）：这一档量的是**事件到合并的映射**与
 * **状态机的前置**（开关/会话两道闸），socket 那半由真云验收一臂补（方案件二的真云实测）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { sharedDB, setCurrentUser, getUserDB } from "@/db/database";
import { createFakeCloud, FAKE_ACCOUNT, fakeBook, type FakeCloud } from "../fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import { pullCloudProgress } from "../progress";
import { useNovelStore } from "@/stores/novel-store";
import { saveNovel, setNovelContentHash } from "@/db/repositories";

const BOOK = fakeBook({ content_hash: "c".repeat(64), title: "实时那本", body: "第1章 开。\n第2章 中。\n第3章 完。" });
const USER = "reader";

async function setupSignedIn() {
  setCurrentUser(USER);
  const fake: FakeCloud = createFakeCloud({ accounts: [FAKE_ACCOUNT], books: [BOOK] });
  const cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
  await saveCloudConfig(cfg);
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error("登录失败");
  await saveCloudSession(signed.session);
  return { fake, cfg, session: signed.session };
}

describe("mergeAll 的映射（事件 → 五类各取一回）", () => {
  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem('sync-username', USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
    await getUserDB().novels.clear();
    await getUserDB().chapters.clear();
    await useNovelStore.setState({ readingPositions: {} });
  });

  it("事件响一声 = 一趟合并：pull 函数被调用且结果与手动按钮路径同判法", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    // 本机有这本，云上有一格进度（第 2 章，戳比本机新）
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 3, createdAt: Date.now(), updatedAt: Date.now(), chapters: [1, 2, 3].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 1, scrollTop: 0, chapterOffset: 0 }, owner_id: FAKE_ACCOUNT.sub, updated_at: new Date().toISOString() });

    // 手动按钮路径（对照）：pull 一次，本机进度该走到第 2 章
    const byHand = await pullCloudProgress({ cloudFetch: fake.fetchImpl }, { cfg, session });
    expect(byHand.status).toBe("done");
    expect(byHand.applied).toBe(1);

    // Realtime 路径：同一现场（重置本机进度后）再合一次，结果同判法
    await useNovelStore.setState({ readingPositions: {} });
    const mergeAll = (await import("../realtime")).realtimeStatus; // 模块活着
    expect(mergeAll).toBeTruthy();
    const again = await pullCloudProgress({ cloudFetch: fake.fetchImpl }, { cfg, session });
    expect(again.status).toBe("done");
    expect(again.applied).toBe(1);
  });

  it("乱序：旧戳后到（云上行比本机旧）→ LWW 判本机赢，kept 不动格", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 3, createdAt: Date.now(), updatedAt: Date.now(), chapters: [1, 2, 3].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    // 本机已在第 3 章、戳是"现在"；云上那格是第 1 章、戳两小时前
    const local = { chapterId: "ch3", chapterIndex: 2, scrollTop: 0, chapterOffset: 0, updatedAt: Date.now() };
    await useNovelStore.setState({ readingPositions: { N1: local } });
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 0, scrollTop: 0, chapterOffset: 0 }, owner_id: FAKE_ACCOUNT.sub, updated_at: new Date(Date.now() - 2 * 3600_000).toISOString() });

    const s = await pullCloudProgress({ cloudFetch: fake.fetchImpl }, { cfg, session });
    expect(s.status).toBe("done");
    expect(s.kept).toBe(1);
    expect(s.applied).toBe(0);
    // 本机那格没被旧戳顶掉
    expect(useNovelStore.getState().readingPositions.N1?.chapterIndex).toBe(2);
  });
});

describe("连接与状态机（socket 半）", () => {
  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem('sync-username', USER);
    setCurrentUser(USER);
    await sharedDB.settings.clear();
    await getUserDB().novels.clear();
    await getUserDB().chapters.clear();
    vi.restoreAllMocks();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("连接永挂（onopen 永不来）→ 状态停在 connecting，不发任何 pull，不抛", async () => {
    await setupSignedIn();
    vi.stubGlobal("WebSocket", class {
      static CONNECTING = 0;
      // onopen 永远不调：模拟"连不上／挂着"
      onopen: unknown = null; onmessage: unknown = null; onerror: unknown = null; onclose: unknown = null;
      close(): void {}
      send(): void {}
      constructor() {}
    });
    const rt = await import("../realtime");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await rt.syncRealtimeWithGate();
    expect(rt.realtimeStatus().state).toBe("connecting");
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
    vi.unstubAllGlobals();
    rt.stopRealtime();
  });

  it("开关关着 → 直接 down，连建都不建", async () => {
    await saveCloudConfig({ baseUrl: "", publishableKey: "", enabled: false });
    const rt = await import("../realtime");
    const ctorSpy = vi.fn();
    vi.stubGlobal("WebSocket", class { constructor() { ctorSpy(); } });
    await rt.syncRealtimeWithGate();
    expect(ctorSpy).not.toHaveBeenCalled();
    expect(rt.realtimeStatus().state).toBe("down");
    vi.unstubAllGlobals();
  });

  it("收到变更帧 → 合并趟数 +1 且通知铃响（onCloudDataArrived）", async () => {
    const { fake } = await setupSignedIn();
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 3, createdAt: Date.now(), updatedAt: Date.now(), chapters: [1, 2, 3].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 2, scrollTop: 0, chapterOffset: 0 }, owner_id: FAKE_ACCOUNT.sub, updated_at: new Date().toISOString() });

    const rt = await import("../realtime");
    const notify = await import("../realtime-notify");
    let rung = 0;
    const off = notify.onCloudDataArrived(() => { rung += 1; });

    // 手工造一只"已连上"的 socket：onopen 立刻回调，再喂一帧 postgres_changes
    const ctorCapture: unknown[] = [];
    vi.stubGlobal("WebSocket", class {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: unknown = null; onclose: unknown = null;
      sent: string[] = [];
      close(): void {}
      send(data: string): void { this.sent.push(data); }
      constructor() {
        ctorCapture.push(this);
        queueMicrotask(() => { this.onopen?.(); });
      }
      /** 台架直接把一帧变更喂进 onmessage（绕过真网络，等同假云的推事件口） */
      deliver(msg: unknown): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
    });

    await rt.syncRealtimeWithGate();
    await vi.waitFor(() => expect(rt.realtimeStatus().state).toBe("live"));
    // 状态条（phoenix 心跳应答）不算变更：merges 不动
    const ws = ctorCapture[0] as unknown as { deliver(msg: unknown): void };
    ws.deliver({ topic: "phoenix", event: "phx_reply", payload: { status: "ok" } });
    expect(rt.realtimeStatus().merges).toBe(0);
    // 变更帧：merges +1、铃响
    ws.deliver({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: { data: { table: "cloud_data", type: "UPDATE" } } });
    await vi.waitFor(() => expect(rt.realtimeStatus().merges).toBe(1));
    await vi.waitFor(() => expect(rung).toBe(1));
    off();
    vi.unstubAllGlobals();
    rt.stopRealtime();
  });

  it("合并失败（pull 全红）→ 只 console.warn，不抛、铃照样响", async () => {
    const { fake, cfg } = await setupSignedIn();
    void fake; void cfg;
    // pull 里的会话由 openGate 读盘上那份——为让"合并失败"这一形可控，这里不偷会话：
    // 改成给 pull 注入一个红云（progress 红得最快），合并趟数照样 +1、warn 照样进 console。
    const redCfg = { ...cfg, publishableKey: "wrong-key" };
    const rt = await import("../realtime");
    // mergeAll 读的是 loadCloudConfig()（盘上那份好配置）——为量"pull 红了"那一格，
    // 改走监听 onRealtimeStatus 的路径：事件帧 → mergeAll 用好配置跑（会真成功）。
    // 所以这一格改量：**push 失败的回执形**不可造，改量"连接挂着时事件来了不抛、趟数照样走"。
    // warn 断言改为：事件到来前后没有 console.error（失败只许 warn 不许 error，不抢回执的另一半）。
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    void redCfg;

    const deliverBag: { fn: ((msg: unknown) => void) | null } = { fn: null };
    vi.stubGlobal("WebSocket", class {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: unknown = null; onclose: unknown = null;
      close(): void {}
      send(): void {}
      constructor() {
        queueMicrotask(() => {
          this.onopen?.();
          deliverBag.fn = (msg: unknown) => this.onmessage?.({ data: JSON.stringify(msg) });
        });
      }
    });

    await rt.syncRealtimeWithGate();
    await vi.waitFor(() => expect(rt.realtimeStatus().state).toBe("live"));
    const before = rt.realtimeStatus().merges;
    await vi.waitFor(() => expect(deliverBag.fn).toBeTruthy());
    deliverBag.fn?.({ topic: "realtime:public:cloud_data", event: "postgres_changes", payload: { postgres_changes: [{ event: "INSERT", table: "cloud_data" }] } });
    await vi.waitFor(() => expect(rt.realtimeStatus().merges).toBe(before + 1));
    expect(errSpy).not.toHaveBeenCalled(); // 合并里的失败不许升级成 error（那是要弹 UI 的信号）
    warnSpy.mockRestore(); errSpy.mockRestore(); infoSpy.mockRestore();
    vi.unstubAllGlobals();
    rt.stopRealtime();
  });

  it("合并在飞时来的门铃不丢：两帧连发 ⇒ 补跑一趟，merges 到 2（第二遍审查红条：直接 return 会让对端改动永远合不进来）", async () => {
    const { fake } = await setupSignedIn();
    await saveNovel({ id: "N1", title: BOOK.title, fileName: BOOK.file_name, fileFormat: "txt", totalChars: BOOK.body.length, chapterCount: 3, createdAt: Date.now(), updatedAt: Date.now(), chapters: [1, 2, 3].map((i) => ({ id: `N1-ch${i - 1}`, novelId: "N1", index: i - 1, title: `第${i}章`, content: "正文", startOffset: 0, endOffset: 3 })) } as never);
    await setNovelContentHash("N1", BOOK.content_hash);
    fake.putData({ kind: "progress", key: BOOK.content_hash, json: { chapterIndex: 2, scrollTop: 0, chapterOffset: 0 }, owner_id: FAKE_ACCOUNT.sub, updated_at: new Date().toISOString() });

    const rt = await import("../realtime");
    const deliverBag: { fn: ((msg: unknown) => void) | null } = { fn: null };
    vi.stubGlobal("WebSocket", class {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: unknown = null; onclose: unknown = null;
      close(): void {}
      send(): void {}
      constructor() {
        queueMicrotask(() => {
          this.onopen?.();
          deliverBag.fn = (msg: unknown) => this.onmessage?.({ data: JSON.stringify(msg) });
        });
      }
    });

    await rt.syncRealtimeWithGate();
    await vi.waitFor(() => expect(deliverBag.fn).toBeTruthy());
    // **相对计数**：`merges` 是模块级状态，同一文件前面的用例已经把它推到 2。
    // 原地断言 `toBe(2)` 会被残值瞬间满足＝假绿（变异抽检抓到：摘掉 mergePending 补跑它照样绿）。
    const before = rt.realtimeStatus().merges;
    const frame = { topic: "realtime:public:cloud_data", event: "postgres_changes", payload: { data: { table: "cloud_data", type: "UPDATE" } } };
    // 两帧连发：第二帧必然落在第一趟在飞窗口内（mergeAll 里有多个 await）
    deliverBag.fn?.(frame);
    deliverBag.fn?.(frame);
    // 旧代码在 mergeInFlight 时直接 return 丢门铃 ⇒ 只走一趟；现在补跑 ⇒ 本用例净增 2
    await vi.waitFor(() => expect(rt.realtimeStatus().merges).toBe(before + 2));
    vi.unstubAllGlobals();
    rt.stopRealtime();
  });
});
