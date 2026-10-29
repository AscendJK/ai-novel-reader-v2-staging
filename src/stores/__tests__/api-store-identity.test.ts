/**
 * API 凭证按身份分家（B1）。
 *
 * 这一格最贵的错法不是"读不到"，而是"读到上一位的"：loadFromDB 失败时
 * 旧实现只置 loaded=true、不动 providers，新登录的人会直接拿上一位的 key 发请求。
 * 另外换身份时读盘是异步的，读回来要先确认"还是不是同一位"。
 *
 * 注意：这里必须静态 import store 与 sharedDB——用 `vi.resetModules()` 会重建
 * 一份 database 模块，桩打在旧实例上，失败路径压根不会被触发（这条被变异刀抓过）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB } from "@/db/database";
import { useAPIStore } from "../api-store";

const A = "api-user-a";
const B = "api-user-b";
const provider = (id: string) => ({ id, name: id, baseUrl: "https://api.example.test", apiKey: `sk-${id}`, model: "m", format: "openai" as const });

beforeEach(async () => {
  localStorage.clear();
  await sharedDB.settings.clear();
  useAPIStore.setState({ providers: [], activeProviderId: null, loaded: false });
});

describe("R6E-3：写库失败必须有看得见的失败（key 是落下取不回的一类）", () => {
  it("persist 终态失败 ⇒ 回滚内存态＋弹失败 toast，不许界面照常显示、刷新后凭空消失", async () => {
    localStorage.setItem("sync-username", A);
    const putSpy = vi.spyOn(sharedDB.settings, "put").mockRejectedValue(new Error("quota"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    // addProvider 同步先落内存、persist 异步追赶；等它的两连败走完
    useAPIStore.getState().addProvider(provider("doomed"));
    await new Promise((r) => setTimeout(r, 250));
    putSpy.mockRestore();
    // 内存态必须回滚：库里没有这一条，界面却显示着＝刷新后凭空消失
    expect(useAPIStore.getState().providers, "写库失败还留着内存态＝界面假话").toEqual([]);
    expect(useAPIStore.getState().activeProviderId, "active 同样不许留着").toBeNull();
  });
});

describe("API 凭证按身份分家", () => {
  it("换到没有配置的用户 ⇒ 不沿用上一位的 providers", async () => {
    localStorage.setItem("sync-username", A);
    await sharedDB.settings.put({ key: `api-providers:${A}`, value: [provider("a-key")] });
    await sharedDB.settings.put({ key: `api-active-provider:${A}`, value: "a-key" });
    await useAPIStore.getState().loadFromDB();
    expect(useAPIStore.getState().providers.map((p) => p.id)).toEqual(["a-key"]);

    localStorage.setItem("sync-username", B);
    await useAPIStore.getState().loadFromDB();

    expect(useAPIStore.getState().providers, "B 没配置就不许继承 A 的钥匙").toEqual([]);
    expect(useAPIStore.getState().activeProviderId).toBeNull();
  });

  it("读盘失败 ⇒ 清空并置 loaded，不许保留上一位的钥匙", async () => {
    localStorage.setItem("sync-username", A);
    await sharedDB.settings.put({ key: `api-providers:${A}`, value: [provider("a-key")] });
    await sharedDB.settings.put({ key: `api-active-provider:${A}`, value: "a-key" });
    await useAPIStore.getState().loadFromDB();
    expect(useAPIStore.getState().providers).toHaveLength(1);

    localStorage.setItem("sync-username", B);
    const getSpy = vi.spyOn(sharedDB.settings, "get").mockRejectedValue(new Error("quota"));
    await useAPIStore.getState().loadFromDB();
    getSpy.mockRestore();

    expect(useAPIStore.getState().providers, "读失败时保留上一位的 key＝拿别人的凭据发请求").toEqual([]);
    expect(useAPIStore.getState().activeProviderId).toBeNull();
    expect(useAPIStore.getState().loaded).toBe(true);
  });

  it("读盘途中换身份 ⇒ 晚到的那批不许覆盖新身份", async () => {
    localStorage.setItem("sync-username", A);
    await sharedDB.settings.put({ key: `api-providers:${A}`, value: [provider("a-key")] });

    // 让 A 的那次读盘卡住
    let releaseA!: () => void;
    const gate = new Promise<void>((r) => { releaseA = r; });
    const realGet = sharedDB.settings.get.bind(sharedDB.settings);
    const getSpy = vi.spyOn(sharedDB.settings, "get");
    getSpy.mockImplementation((async (key: string) => {
      if (String(key).includes(A)) await gate;
      return realGet(key as never);
    }) as never);

    const loadA = useAPIStore.getState().loadFromDB();
    // 读盘还没回来就切到 B，并由 B 自己那一趟填好
    localStorage.setItem("sync-username", B);
    await useAPIStore.getState().loadFromDB();
    expect(useAPIStore.getState().providers).toEqual([]);

    releaseA();
    await loadA;
    getSpy.mockRestore();

    expect(useAPIStore.getState().providers, "A 的晚到结果不许盖掉已经登录的 B").toEqual([]);
  });
});

// 第七轮 P2：整包写与库内现值按 id 并集。双标签各持一份内存快照且没有任何跨标签刷新
// 路径——先开的那页一次整包 put 会把另一页刚加的 provider（含 key）静默抹掉，而
// IndexedDB 是唯一副本，抹了没有第二来源。并集方向：内存条目按内存算（本页刚编辑的赢），
// 库里多出来的条目保留（别的标签页刚加的）。
describe("第七轮 P2：整包写与库内现值按 id 并集（双标签互抹）", () => {
  it("陈旧标签页的一次整包写不许抹掉另一页刚加的 provider", async () => {
    localStorage.setItem("sync-username", A);
    // 「另一页」直接把新配置写进库（本页内存从未见过它）
    await sharedDB.settings.put({ key: `api-providers:${A}`, value: [provider("added-elsewhere")] });
    // 本页是更早开的：内存里只有自己的旧条目
    useAPIStore.setState({ providers: [provider("mine-old")], activeProviderId: "mine-old", loaded: true });
    useAPIStore.getState().updateProvider("mine-old", { name: "改名" }); // 触发一次整包 persist
    await new Promise((r) => setTimeout(r, 200));
    const stored = (await sharedDB.settings.get(`api-providers:${A}`))?.value as { id: string }[];
    expect(stored.map((p) => p.id).sort(), "另一页刚加的配置不许被整包写抹掉").toEqual(["added-elsewhere", "mine-old"]);
  });
});

// 第八轮 P1：并集把「别的标签页刚加的」与「本页刚删的」混为一谈——removeProvider 传
// 过滤后列表，persist 又把库里同 id 条目并回，整包写把刚删的（含 key）原样写回；
// 当次界面消失、重载后复活，与"钥匙落下取不回"的删除语义相反。
describe("第八轮 P1：删除不许被整包写复活", () => {
  it("removeProvider 之后库与重读都不许再见到刚删的那条", async () => {
    localStorage.setItem("sync-username", A);
    await sharedDB.settings.put({ key: `api-providers:${A}`, value: [provider("p-a"), provider("p-b")] });
    useAPIStore.setState({ providers: [provider("p-a"), provider("p-b")], activeProviderId: "p-a", loaded: true });
    useAPIStore.getState().removeProvider("p-b");
    await new Promise((r) => setTimeout(r, 200));
    const stored = (await sharedDB.settings.get(`api-providers:${A}`))?.value as { id: string }[];
    expect(stored.map((p) => p.id), "刚删的条目不许在整包写里复活").toEqual(["p-a"]);
    useAPIStore.setState({ providers: [], activeProviderId: null, loaded: false });
    await useAPIStore.getState().loadFromDB();
    expect(useAPIStore.getState().providers.map((p) => p.id), "重读后也不许复活").toEqual(["p-a"]);
  });
});
