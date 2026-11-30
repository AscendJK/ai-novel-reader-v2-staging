/**
 * refreshSession：给非同步链路（AI 代理）用的会话续期入口。
 *
 * 后端会话在内存 Map 里，重启即全灭；此时 localStorage 还留着旧 token，
 * 于是"看着登录着、每个要登录的请求都 401"。同步链路自己会重注册，AI 链路
 * 需要同一个能力——但必须单飞：一次生成会并发发好几个请求，各自 401 后统统去
 * 重注册，就会变成注册风暴。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import { SyncClient } from "../sync-client";
import type { GatherResult } from "../sync-bridge";
import type { SyncData } from "../types";

const mockFetch = vi.mocked(apiFetch);

function scriptRegister(tokenPrefix = "tok") {
  let calls = 0;
  mockFetch.mockImplementation(async (path: string) => {
    if (String(path).includes("/register")) {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return {
        ok: true,
        status: 200,
        json: async () => ({ clientId: "device-1", token: `${tokenPrefix}-${calls}`, activeCount: 1 }),
      } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  });
  return () => calls;
}

beforeEach(() => {
  localStorage.clear();
  mockFetch.mockReset();
});

describe("SyncClient.refreshSession", () => {
  it("未登录（无 username）时直接 false，不发任何请求", async () => {
    expect(await new SyncClient().refreshSession()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("并发续期只重注册一次，且两路都拿到成功", async () => {
    localStorage.setItem("sync-username", "session-user");
    localStorage.setItem("sync-clientId", "device-1");
    const registerCalls = scriptRegister();
    const client = new SyncClient();

    const [a, b] = await Promise.all([client.refreshSession(), client.refreshSession()]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(registerCalls()).toBe(1);
    expect(localStorage.getItem("sync-token")).toBe("tok-1");
  });

  it("注册失败时返回 false（调用方据此报「会话失效」，不能谎报成功）", async () => {
    localStorage.setItem("sync-username", "session-user");
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);

    expect(await new SyncClient().refreshSession()).toBe(false);
  });
});

/**
 * E9（`docs/三端同步情形总表.md` §E 第 9 行）：**后端 token 失效（会话丢了）⇒ 同步那一发自己重注册再补打**。
 *
 * 为什么单钉：线上最常见的形状是"后端重启过 ⇒ 内存里的会话全灭 ⇒ 本机还留着旧 token ⇒
 * 每个要登录的请求都 401"。上面那三条判的是 `refreshSession` **自己**怎么做，AI 链那半也有判据
 * （`providers-proxy-session`／`proxy-session-direct`），而**同步链路这条分支一条都没有**——
 * `sync-client.ts` 的 401/403 分支（`tryReRegister` ⇒ 拿新 token 补打一发 push）此前只能靠读码相信。
 * 三条边界：①不是被踢的 401 才重注册（被踢要走 `handleKicked`，去重注册＝把那台踢了又抢回来）；
 * ②重注册没成就不许拿旧 token 再打一发（那是白刷）也不许顺势登出；③补打又红就到此为止（不许在 401 上打转）。
 */
describe("E9｜同步那一发拿到 401 ⇒ 自动重注册、拿新 token 补打一发", () => {
  const USER = "reauth-user";
  const GATHER = async (): Promise<GatherResult> => ({
    data: { summaries: [{ id: "s1", novelId: "n1", updatedAt: 5_000 }] } as Partial<SyncData>,
    hasMore: false,
    maxUpdatedAt: 5_000,
  });

  function clientWith(onKicked = vi.fn()) {
    localStorage.setItem("sync-username", USER);
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem(`novel-reader-last-sync-time:${USER}`, "0");
    const client = new SyncClient();
    client.start({ gatherChanges: GATHER, applyData: async () => {}, isAiRunning: () => false, onKicked });
    return { client, onKicked };
  }

  /** push 逐发按 `pushSteps` 回（不够就重复最后一步），register 一律回 `registerResult` */
  type Step = number | { status: number; body?: unknown };
  function scriptWire(pushSteps: Step[], registerResult: Response) {
    const pushBodies: Array<{ token?: string }> = [];
    let registers = 0;
    mockFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      const p = String(path);
      if (p.includes("/api/sync/register")) {
        registers += 1;
        return registerResult;
      }
      if (p.includes("/api/sync/push")) {
        pushBodies.push(JSON.parse(String(init?.body ?? "{}")));
        const raw = pushSteps[Math.min(pushBodies.length - 1, pushSteps.length - 1)];
        const step = typeof raw === "number" ? { status: raw } : raw;
        return {
          ok: step.status < 400,
          status: step.status,
          json: async () => step.body ?? { merged: true, data: {} },
          // 真实回包有 text()：补打失败那一支会读它（少了它走的是"我的桩有洞"那条 catch，不是真路）
          text: async () => JSON.stringify(step.body ?? {}),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    });
    return { pushBodies, registerCalls: () => registers };
  }

  const okRegister = {
    ok: true, status: 200,
    json: async () => ({ clientId: "device-1", token: "new-token", activeCount: 1 }),
    text: async () => "",
  } as unknown as Response;
  const deadRegister = { ok: false, status: 500, json: async () => ({}), text: async () => "" } as unknown as Response;

  it("401（不是被踢）⇒ 注册一发、拿**新** token 补打一发；旧 token 只出现在第一发里", async () => {
    localStorage.setItem("sync-token", "stale-token");
    const wire = scriptWire([401, 200], okRegister);
    const { client, onKicked } = clientWith();

    expect(await client.syncOnce({ force: true })).toBe(true);

    expect(wire.registerCalls(), "会话死了就得重建一次").toBe(1);
    expect(wire.pushBodies).toHaveLength(2);
    expect(wire.pushBodies[0].token, "第一发带的是本机那把旧 token").toBe("stale-token");
    expect(wire.pushBodies[1].token, "补打那一发还带旧 token＝这一发注定还是 401，等于没重试").toBe("new-token");
    expect(localStorage.getItem("sync-token")).toBe("new-token");
    expect(onKicked, "这条路不是被踢（只有 kicked 才走 handleKicked）").not.toHaveBeenCalled();
    client.stop();
  });

  it("对照臂：403 ＋ kicked ⇒ 走被踢那条路，**一发都不重注册**", async () => {
    localStorage.setItem("sync-token", "stale-token");
    const wire = scriptWire([{ status: 403, body: { kicked: true } }], deadRegister);
    const { client, onKicked } = clientWith();

    expect(await client.syncOnce({ force: true })).toBe(false);

    expect(onKicked).toHaveBeenCalledTimes(1);
    expect(onKicked, "被踢这一路的原因必须是 kicked（界面照此说「已在另一设备登录」）").toHaveBeenCalledWith(expect.any(String), "kicked");
    expect(wire.registerCalls(), "被别的设备踢掉了还去重注册＝把那台踢了又抢回来").toBe(0);
    expect(wire.pushBodies).toHaveLength(1);
    client.stop();
  });

  it("重注册也失败 ⇒ 返回 false、**不拿旧 token 补第二发**、也不清本机会话（下次心跳再试）", async () => {
    localStorage.setItem("sync-token", "stale-token");
    const wire = scriptWire([401], deadRegister);
    const { client } = clientWith();

    expect(await client.syncOnce({ force: true })).toBe(false);

    expect(wire.pushBodies, "注册没成，第二发拿旧 token 打也是 401——那是白刷").toHaveLength(1);
    expect(localStorage.getItem("sync-username"), "服务器可能只是短暂不可达，不许顺势把人登出").toBe(USER);
    client.stop();
  });

  it("补打那一发又红 ⇒ 返回 false 且到此为止（只重注册一次，不许在 401 上打转）", async () => {
    localStorage.setItem("sync-token", "stale-token");
    const wire = scriptWire([401, 401], okRegister);
    const { client } = clientWith();

    expect(await client.syncOnce({ force: true })).toBe(false);

    expect(wire.registerCalls(), "每失败一次就再注册一发＝注册风暴").toBe(1);
    expect(wire.pushBodies).toHaveLength(2);
    client.stop();
  });
});

/**
 * 第八轮 P1：管理端删号后，在线设备的**自愈注册**不得把账号重建回来。
 * 旧形状 join 404 立即 create——删号撤会话后心跳 401 → reRegister → 404 → create，
 * users 行重建、H9 再把本机四表全量推回，删号被完整撤销。
 * 拍板（制作人 2026-10-29）：自愈只 join；join 404＝账号不存在（被删），
 * 就地清会话登出。create 只属于登录页的显式「创建新用户」。
 */
describe("第八轮 P1｜自愈注册 join 404（账号已被删）⇒ 登出，绝不 create", () => {
  it("join 404 ⇒ 只发一发 join、不发 create、清本机会话并通知登出", async () => {
    localStorage.setItem("sync-username", "deleted-user");
    localStorage.setItem("sync-clientId", "device-1");
    localStorage.setItem("sync-token", "stale-token");
    const registerBodies: Array<{ mode?: string }> = [];
    mockFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).includes("/api/sync/register")) {
        registerBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return { ok: false, status: 404, json: async () => ({}), text: async () => "" } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
    });
    const onKicked = vi.fn();
    const client = new SyncClient();
    client.start({
      gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }),
      applyData: async () => {},
      isAiRunning: () => false,
      onKicked,
    });

    expect(await client.refreshSession()).toBe(false);

    expect(registerBodies.map((b) => b.mode), "join 404 后不许再发 create 重建账号").toEqual(["join"]);
    expect(onKicked, "账号已被删＝这台的会话已死，必须登出").toHaveBeenCalledTimes(1);
    expect(onKicked, "join 404 的原因必须是 join_404——界面不许说成「已在另一设备登录」（2026-11-30 UX 缺口）")
      .toHaveBeenCalledWith(expect.any(String), "join_404");
    expect(localStorage.getItem("sync-username"), "本机会话必须清掉").toBeNull();
    client.stop();
  });

  it("对照臂：join 500（服务器只是不可达）⇒ 不登出，本机会话保留等下次心跳", async () => {
    localStorage.setItem("sync-username", "alive-user");
    localStorage.setItem("sync-clientId", "device-1");
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}), text: async () => "" } as unknown as Response);
    const onKicked = vi.fn();
    const client = new SyncClient();
    client.start({
      gatherChanges: async () => ({ data: {}, hasMore: false, maxUpdatedAt: 0 }),
      applyData: async () => {},
      isAiRunning: () => false,
      onKicked,
    });

    expect(await client.refreshSession()).toBe(false);

    expect(onKicked, "服务器不可达不是账号被删，不许顺势登出").not.toHaveBeenCalled();
    expect(localStorage.getItem("sync-username")).toBe("alive-user");
    client.stop();
  });
});
