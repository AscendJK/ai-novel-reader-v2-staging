/**
 * 云端客户端与会话层（方案 §19-D 的第 2、3、6 条落在这里，界面那一半在 e2e 档）。
 *
 * 三条「必须有红臂」的设计：
 * - **未登录时不许发列目录那一发**：判据不看返回值，看假云**收到几发**（`fake.calls.length`）。
 *   只看「回 401」也能绿，但那正是「开了云端却白打公网」的缺陷形状。
 * - **续期只发一发**：假云把令牌判过期后，第二次调用必须改口说「要重新登录」，
 *   而不是自旋重试（`fake.calls` 里那一发 `/auth/v1/token` 最多一条）。
 * - **成功判据落在字节上**，不落在「没报错」上（坑账 85：`error:null` 也可能载荷为空）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB } from "@/db/database";
import {
  CloudError,
  CLOUD_ERROR_TEXT,
  classifyCloudResponse,
  cloudFileFromDownload,
  cloudHeaders,
  fetchCloudObject,
  listCloudBooks,
  normalizeCloudUrl,
  probeCloud,
  type CloudConfig,
} from "../client";
import {
  clearCloudSession,
  getLiveSession,
  loadCloudConfig,
  loadCloudSession,
  saveCloudConfig,
  saveCloudSession,
  sessionFromTokenResponse,
  signInCloud,
} from "../auth";
import { createFakeCloud, fakeBook, type FakeCloud } from "../fake-cloud";

const EMAIL = "reader@example.org";
const PASSWORD = "hunter2-hunter2";
const BOOK_BODY = "第一章 起风了\n\n正文里有一个增补平面字符 😀 收尾。\n\n第二章 落雨了\n\n又一段正文。";

let fake: FakeCloud;
let cfg: CloudConfig;

async function signIn(fakeCloud: FakeCloud, config: CloudConfig) {
  const res = await signInCloud(config, EMAIL, PASSWORD, { cloudFetch: fakeCloud.fetchImpl });
  if (!res.ok) throw new Error(`假云登录失败：${res.kind}`);
  return res.session;
}

const liveSession = { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 60_000, userSub: "s" };

beforeEach(async () => {
  localStorage.removeItem("sync-username");
  await sharedDB.settings.clear();
  fake = createFakeCloud({ books: [fakeBook({ content_hash: "h1", title: "起风了", body: BOOK_BODY })] });
  cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key };
});

describe("㉓ 地址由用户填：规范化那一手", () => {
  it("补协议、去尾斜杠，绝不补端口（补了就等于把请求打到不存在的端口，症状只是「连不上」）", () => {
    expect(normalizeCloudUrl("cloud.invalid")).toBe("https://cloud.invalid");
    expect(normalizeCloudUrl("https://cloud.invalid/")).toBe("https://cloud.invalid");
    expect(normalizeCloudUrl("http://127.0.0.1:59999/cloud")).toBe("http://127.0.0.1:59999/cloud");
    expect(normalizeCloudUrl("cloud.invalid")).not.toMatch(/:(5173|8443)$/);
    expect(normalizeCloudUrl("   ")).toBe("");
  });

  it("发出去的 URL 完全由用户填的那格决定（换成别的地址，请求就打到别的地址）", async () => {
    const urls: string[] = [];
    const spy = async (input: string) => {
      urls.push(String(input));
      return new Response("[]", { status: 200 });
    };
    await listCloudBooks({ baseUrl: "https://other.invalid", publishableKey: "k" }, liveSession, { cloudFetch: spy });
    expect(urls).toHaveLength(1);
    expect(urls[0].startsWith("https://other.invalid/rest/v1/cloud_books?")).toBe(true);
  });
});

describe("S2 隔离在客户端那一侧的形状：列目录", () => {
  it("已登录 → 拿到自己那 1 行，字段按表里的列名落地", async () => {
    const session = await signIn(fake, cfg);
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("起风了");
    expect(rows[0].storage_path).toBe("novels/h1.txt");
    expect(rows[0].size_bytes).toBe(new TextEncoder().encode(BOOK_BODY).length);
  });

  it("没登录 → 分类成「云端还没登录」，不是「库里没书」", async () => {
    await expect(listCloudBooks(cfg, null, { cloudFetch: fake.fetchImpl })).rejects.toMatchObject({ kind: "not_signed_in", status: 401 });
  });

  it("key 不对 → 分类成「地址或 key 不对」（云商家先查 apikey，这一形与没登录必须分开）", async () => {
    await expect(listCloudBooks({ baseUrl: fake.baseUrl, publishableKey: "wrong-ascii-key" }, null, { cloudFetch: fake.fetchImpl }))
      .rejects.toMatchObject({ kind: "key_bad" });
  });

  it("库里真没书 → 200 空数组、不报错（这一形在界面上必须与上面两种红分开）", async () => {
    const session = await signIn(fake, cfg);
    fake.setBooks([]);
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(rows).toEqual([]);
  });

  it("无请求体的 GET 不许带 Content-Type（实测带上去回 400「Body cannot be empty」）", async () => {
    let seen: Record<string, string> = {};
    let seenUrl = "";
    const spy = async (input: string, init?: RequestInit) => {
      seenUrl = input;
      seen = { ...((init?.headers ?? {}) as Record<string, string>) };
      return new Response("[]", { status: 200 });
    };
    await listCloudBooks(cfg, liveSession, { cloudFetch: spy });
    expect(seenUrl).toBe(`${fake.baseUrl}/rest/v1/cloud_books?select=*&order=uploaded_at.desc&status=eq.ok`);
    expect(seen.apikey).toBe(fake.key);
    expect(seen.Authorization).toBe("Bearer t");
    expect(Object.keys(seen)).not.toContain("Content-Type");
  });

  it("没有会话时头里不许出现 Authorization（出现了等于把空令牌发出去）", () => {
    const headers = cloudHeaders({ baseUrl: "https://x.invalid", publishableKey: "k" }, null);
    expect(Object.keys(headers)).not.toContain("Authorization");
  });
});

describe("读腿：取正文那一带的三条", () => {
  it("字节逐字符相等才算成功（「没报错」不是判据，坑账 85）", async () => {
    const session = await signIn(fake, cfg);
    const blob = await fetchCloudObject(cfg, session, "novels/h1.txt", { cloudFetch: fake.fetchImpl });
    expect(await blob.text()).toBe(BOOK_BODY);
  });

  it("云端回 0 字节 → 报错，不许交给导入链变成一本空书", async () => {
    const zeroFetch = async () => new Response("", { status: 200 });
    await expect(fetchCloudObject(cfg, liveSession, "novels/h1.txt", { cloudFetch: zeroFetch })).rejects.toBeInstanceOf(CloudError);
  });

  it("没登录去取文件 → 分类成「云端还没登录」（假云给的是 400 AccessDenied 那一形）", async () => {
    await expect(fetchCloudObject(cfg, null, "novels/h1.txt", { cloudFetch: fake.fetchImpl })).rejects.toMatchObject({ kind: "not_signed_in" });
  });

  it("下载也带超时闸：外部永不触发时内部超时照咬（第二遍审查黄条——全层唯一没闸的云请求）", async () => {
    const session = await signIn(fake, cfg);
    // mock 认 fetch 收到的那枚合成 signal：内部超时一断就 reject
    const never = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      });
    const t0 = Date.now();
    await expect(
      fetchCloudObject(cfg, session, "novels/h1.txt", { cloudFetch: never, timeoutMs: 50 }),
    ).rejects.toMatchObject({ kind: "offline" });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("桥只有一座：云字节包成 File，名字取表里的 file_name，缺了退到路径末段", async () => {
    const row = { content_hash: "h2", title: "落雨", file_format: "txt" as const, storage_path: "novels/h2.txt" };
    const fallback = cloudFileFromDownload({ ...row, file_name: null }, new Blob(["正文"]));
    expect(fallback.name).toBe("h2.txt");
    const named = cloudFileFromDownload({ ...row, file_name: "落雨.txt" }, new Blob(["正文"]));
    expect(named.name).toBe("落雨.txt");
    expect(await named.text()).toBe("正文");
  });
});

describe("「检查」按钮：几种红要分开报", () => {
  it("key 错 → error=key_bad，不许报成没登录", async () => {
    const probe = await probeCloud({ baseUrl: fake.baseUrl, publishableKey: "wrong-ascii-key" }, null, { cloudFetch: fake.fetchImpl });
    expect(probe.readable).toBe(false);
    expect(probe.error).toBe("key_bad");
  });

  it("地址全对但没登录 → error=not_signed_in", async () => {
    const probe = await probeCloud(cfg, null, { cloudFetch: fake.fetchImpl });
    expect(probe.error).toBe("not_signed_in");
  });

  it("全绿 → 报的是行数，不是「有没有内容」这种含糊话", async () => {
    const session = await signIn(fake, cfg);
    const probe = await probeCloud(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(probe).toMatchObject({ reachable: true, signedIn: true, readable: true, rows: 1 });
  });

  it("分类函数认得真云上打回来的那几句原文", () => {
    expect(classifyCloudResponse(401, '{"message":"Invalid API key"}', false)).toBe("key_bad");
    expect(classifyCloudResponse(401, '{"code":"42501","message":"permission denied for table cloud_books"}', false)).toBe("not_signed_in");
    expect(classifyCloudResponse(400, '{"statusCode":"403","message":"Invalid Compact JWS"}', false)).toBe("not_signed_in");
    expect(classifyCloudResponse(400, '{"message":"Object not found","code":"NoSuchKey"}', true)).toBe("not_found");
  });

  it("同一句「Access denied」按我这侧有没有会话分成两种红（实测云商家不区分这两格）", () => {
    const SAME = '{"statusCode":"403","error":"Unauthorized","message":"Access denied","code":"AccessDenied"}';
    expect(classifyCloudResponse(400, SAME, false)).toBe("not_signed_in");
    expect(classifyCloudResponse(400, SAME, true)).toBe("not_owner");
  });
});

describe("㉒ 会话：存哪、什么时候续、续不上怎么说", () => {
  it("配置存进 sharedDB 的按用户键，存的是规范化之后的地址", async () => {
    const saved = await saveCloudConfig({ baseUrl: "cloud.invalid/", publishableKey: "  k1  " });
    expect(saved.baseUrl).toBe("https://cloud.invalid");
    expect(saved.publishableKey).toBe("k1");
    const record = await sharedDB.settings.get("cloud-config:_anonymous");
    expect(record?.value).toEqual(saved);
    expect(await loadCloudConfig()).toEqual(saved);
  });

  it("登录后 expiresAt 落在 3600 秒之后（实测 `exp-iat=3600`，界面「什么时候要重新登录」由它算）", async () => {
    const session = await signIn(fake, cfg);
    expect(session.userSub).toBe("11111111-1111-1111-1111-111111111111");
    const left = (session.expiresAt - Date.now()) / 1000;
    expect(left).toBeGreaterThan(3590);
    expect(left).toBeLessThanOrEqual(3600);
  });

  it("令牌响应缺 access 或缺 refresh 一律当失败（不许存下半份会话）", () => {
    expect(sessionFromTokenResponse({ access_token: "a", expires_in: 60 })).toBeNull();
    expect(sessionFromTokenResponse({ refresh_token: "r", expires_in: 60 })).toBeNull();
  });

  it("邮箱或密码不对 → bad_credentials（界面实话里要带「账号由管理员创建」那一层）", async () => {
    const res = await signInCloud(cfg, EMAIL, "错密码", { cloudFetch: fake.fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe("bad_credentials");
  });

  it("会话还新 → 一发网络都不发", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession(session);
    const callsBefore = fake.calls.length;
    const live = await getLiveSession(cfg, { cloudFetch: fake.fetchImpl });
    expect(live).toMatchObject({ ok: true, refreshed: false });
    expect(fake.calls.length).toBe(callsBefore);
  });

  it("快到期 → 续一发、换新会话、并落盘", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession({ ...session, expiresAt: Date.now() + 30_000 });
    fake.expireTokens();
    const live = await getLiveSession(cfg, { cloudFetch: fake.fetchImpl });
    if (!live.ok) throw new Error("续期这一发本来应当成功，实际红了：看代码");
    expect(live.refreshed).toBe(true);
    expect((await loadCloudSession())?.accessToken).toBe(live.session.accessToken);
    // 只数「续期」那一发（登录那一发也在同一条路径上，按 grant_type 分）
    expect(fake.calls.filter((c) => c.url.includes("grant_type=refresh_token"))).toHaveLength(1);
  });

  it("续不上 → 清掉本机会话并说「云端还没登录」，第二次调用不再发第二发（不许自旋）", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession({ ...session, refreshToken: "revoked", expiresAt: Date.now() + 10_000 });
    const live = await getLiveSession(cfg, { cloudFetch: fake.fetchImpl });
    expect(live).toMatchObject({ ok: false, kind: "not_signed_in" });
    expect(await loadCloudSession()).toBeNull();

    const callsAfterFirst = fake.calls.length;
    const again = await getLiveSession(cfg, { cloudFetch: fake.fetchImpl });
    expect(again).toMatchObject({ ok: false, kind: "not_signed_in" });
    expect(fake.calls.length).toBe(callsAfterFirst);
  });

  it("R6A-3：断网撞上续期窗 ⇒ 会话保留（不清盘），如实说 offline", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession({ ...session, expiresAt: Date.now() + 10_000 });
    const netDown = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("grant_type=refresh_token")) throw new TypeError("fetch failed");
      return fake.fetchImpl(input as never, init);
    };
    const live = await getLiveSession(cfg, { cloudFetch: netDown as never });
    expect(live).toMatchObject({ ok: false, kind: "offline" });
    // 断网是一时性的：会话（含 refresh token）必须还在盘上，下一次云操作自然会再试一发。
    // 清盘等于把一次断网变成"云端要重新登录"——每小时一次的续期窗总有一天撞上断网。
    const kept = await loadCloudSession();
    expect(kept?.refreshToken, "断网把会话清了（用户被静默登出云端）").toBe(session.refreshToken);
  });

  it("登出只删本机那一条记录（能证的是「令牌没留在库里」）", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession(session);
    await clearCloudSession();
    expect(await sharedDB.settings.get("cloud-auth:_anonymous")).toBeUndefined();
  });
});

/**
 * 并发续期与"身份会变"这两格（第二轮代码审查 R2-8／R2-9）。
 *
 * 两只手原先都没有闸：
 * - `getLiveSession` 每个调用各自发一发 refresh。两个云端出口同时认为"该续了"（60 秒窗内）
 *   就会打两发同一枚 refresh token；而**失败那一支无条件 `clearCloudSession()`**——
 *   另一发刚续好并存下的好会话会被它一起删掉，用户被登出。
 * - `cloudScopedKey` 在**每次调用那一刻**现读 `localStorage["sync-username"]`：续期那一发
 *   飞到一半用户换了绑，回来的令牌就写进下一位用户名的键里（`cloud-auth:B`）——
 *   B 一进云端那一段就"已经登录"，实际拿的是 A 的令牌。反过来登出那条会删错键，钥匙留在盘上。
 */
describe("并发续期与换身份（R2-8／R2-9）", () => {
  it("同一刻的两发续期只许出去一发（同一枚 refresh token 不许打两遍）", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession({ ...session, expiresAt: Date.now() + 10_000 });
    fake.calls.length = 0;

    // 第一发飞到一半（卡在闸门上），这时第二发进来——正是不去重就会双发的那个时序
    const gates: Array<() => void> = [];
    const slow = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("grant_type=refresh_token")) {
        await new Promise<void>((r) => gates.push(r));
      }
      return fake.fetchImpl(input as never, init);
    };
    const first = getLiveSession(cfg, { cloudFetch: slow as never });
    for (let i = 0; i < 50 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(gates.length, "续期那一发压根没打出去（这条判据就白跑了）").toBeGreaterThan(0);
    const second = getLiveSession(cfg, { cloudFetch: slow as never });
    await new Promise((r) => setTimeout(r, 0));
    for (const open of gates) open();

    const [a, b] = await Promise.all([first, second]);
    expect(a.ok, "续期这一发本该成功").toBe(true);
    expect(b.ok, "搭同一发的结果就够了").toBe(true);
    expect(
      fake.calls.filter((c) => c.url.includes("grant_type=refresh_token")),
      "同一刻两发续期都出去了（同一枚 refresh token 打两遍）",
    ).toHaveLength(1);
  });

  it("续期失败那一发不许把别人刚存下的好会话删掉", async () => {
    const session = await signIn(fake, cfg);
    await saveCloudSession({ ...session, refreshToken: "revoked", expiresAt: Date.now() + 10_000 });

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowFail = async (input: string | URL | Request, init?: RequestInit) => {
      await gate;
      return fake.fetchImpl(input as never, init);
    };
    const pending = getLiveSession(cfg, { cloudFetch: slowFail as never });
    // 另一处出口抢先续好并落盘（这一发用 revoked 那把必然失败）
    const good = { ...session, accessToken: "fresh-A", refreshToken: "fresh-R", expiresAt: Date.now() + 3600_000 };
    await saveCloudSession(good);
    release();

    const live = await pending;
    // 库里那份已经是别人续好的新会话 ⇒ 这一发该如实说"会话是活的"，不是"没登录"
    expect(live).toMatchObject({ ok: true, refreshed: false });
    expect(
      (await loadCloudSession())?.accessToken,
      "失败那一发把别人刚存下的好会话删掉了（用户会被登出）",
    ).toBe("fresh-A");
  });

  it("续期那一发回来时身份已经换了：令牌只许落在**发起时**那个用户名的键上", async () => {
    localStorage.setItem("sync-username", "user-A");
    const session = await signIn(fake, cfg);
    await saveCloudSession(session);
    expect(await sharedDB.settings.get("cloud-auth:user-A")).toBeTruthy();

    // 快到期那一份 + 这一发回来的同时用户换成了 B
    await saveCloudSession({ ...session, expiresAt: Date.now() + 10_000 });
    const flip = async (input: string | URL | Request, init?: RequestInit) => {
      localStorage.setItem("sync-username", "user-B");
      return fake.fetchImpl(input as never, init);
    };
    const live = await getLiveSession(cfg, { cloudFetch: flip as never });
    expect(live.ok).toBe(true);

    expect(
      await sharedDB.settings.get("cloud-auth:user-B"),
      "A 的令牌写进了 B 的键里（B 一进云端就「已经登录」了，拿的是 A 的会话）",
    ).toBeUndefined();
    expect((await sharedDB.settings.get("cloud-auth:user-A"))?.value).toBeTruthy();
  });
});

describe("key 那格里有非 ASCII 字符 → 拦在发出之前", () => {
  /**
   * HTTP 请求头的值只许 ASCII。用户把 key 连同中文或全角空格一起粘进来时，浏览器在
   * `fetch` 里当场抛（**一发都没出去**），而旧的读数把它报成「连不上云端（网络或地址不通）」——
   * 那是把用户支去查网络，坏的是输入框。这一格由 e2e 的 BC5b 第一次撞出来。
   */
  it("列目录、取正文、「检查」三条都停在同一格，并且假云一条请求都没收到", async () => {
    const bad = { baseUrl: fake.baseUrl, publishableKey: "钥匙里有中文" };
    await expect(listCloudBooks(bad, null, { cloudFetch: fake.fetchImpl })).rejects.toMatchObject({ kind: "illegal_char" });
    await expect(fetchCloudObject(bad, null, "novels/h1.txt", { cloudFetch: fake.fetchImpl })).rejects.toMatchObject({ kind: "illegal_char" });
    const probe = await probeCloud(bad, null, { cloudFetch: fake.fetchImpl });
    expect(probe).toMatchObject({ reachable: false, readable: false, error: "illegal_char" });
    expect(fake.calls, "拦住了就是拦住了：一条都不许出去").toHaveLength(0);
  });

  it("登录那一发也拦在同一格（不许报成 offline）", async () => {
    const bad = { baseUrl: fake.baseUrl, publishableKey: "全角ｘ" };
    const res = await signInCloud(bad, EMAIL, PASSWORD, { cloudFetch: fake.fetchImpl });
    expect(res).toMatchObject({ ok: false, kind: "illegal_char" });
    expect(fake.calls).toHaveLength(0);
  });

  it("半角 ASCII 的长 key 照发不误（这条闸门不许顺手把正常路径也拦了）", async () => {
    const rows = await listCloudBooks(cfg, await signIn(fake, cfg), { cloudFetch: fake.fetchImpl });
    expect(rows).toHaveLength(1);
  });
});

describe("云端那张表还没建（真云实测的 404 PGRST205，见文档 §22）", () => {
  const PGRST205 = '{"code":"PGRST205","details":null,"hint":null,"message":"Could not find the table \'public.cloud_books\' in the schema cache"}';

  it("分类要落在「表还没建」这一格，不许顺手归成「没有这个文件」", () => {
    expect(classifyCloudResponse(404, PGRST205, false)).toBe("table_missing");
    // 对照臂：同一发 404、正文是对象侧的 NoSuchKey ⇒ 那才是"文件没有"
    expect(classifyCloudResponse(404, '{"code":"NoSuchKey","message":"Object not found"}', true)).toBe("not_found");
  });

  it("已登录去列目录 → 报的是表还没建，而且那句话里不许出现「文件」", async () => {
    const noTable = createFakeCloud({ books: [], tableMissing: true });
    const session = await signIn(noTable, { baseUrl: noTable.baseUrl, publishableKey: noTable.key });
    const err = await listCloudBooks({ baseUrl: noTable.baseUrl, publishableKey: noTable.key }, session, { cloudFetch: noTable.fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(CloudError);
    expect((err as CloudError).kind).toBe("table_missing");
    expect((err as CloudError).message).not.toContain("文件");
    expect((err as CloudError).message).toContain("云端书库还没有初始化");
  });

  it("「检查」那一格：第一行仍要说「有回话」（云端答了 404，不是没答）", async () => {
    const noTable = createFakeCloud({ books: [], tableMissing: true });
    const probe = await probeCloud({ baseUrl: noTable.baseUrl, publishableKey: noTable.key }, null, { cloudFetch: noTable.fetchImpl });
    expect(probe.reachable).toBe(true);
    expect(probe.error).toBe("table_missing");
  });
});

/**
 * 2026-10-09 清晨建完表之后在他云上量到的第二格：同一发列表从 404 变成 **401 `42501 permission denied
 * for table cloud_books`**——表在，是"这个登录角色没被授权"。
 *
 * 这一格不许说成「云端地址或钥匙不对」：钥匙确实是对的（不然连不到"哪张表"这一句），照那句去改地址的人
 * 会白折腾半天。云商家那句 hint 更坏——它写「GRANT SELECT … TO anon」，照做等于把那张表对全世界打开。
 */
describe("表在、但登录角色没被授权（真云实测 401 42501，见文档 §25.2／§25.3）", () => {
  const GRANT_DENIED = '{"code":"42501","details":null,"hint":"Grant the required privileges to the current role with: GRANT SELECT ON public.cloud_books TO anon;","message":"permission denied for table cloud_books"}';

  it("有会话的 401 `permission denied` 落在「没授权」那一格，不许归成钥匙不对", () => {
    expect(classifyCloudResponse(401, GRANT_DENIED, true)).toBe("grant_missing");
  });

  it("同一发没会话时仍说「云端还没登录」（新那一格不许把老的那两格挤掉）", () => {
    expect(classifyCloudResponse(401, GRANT_DENIED, false)).toBe("not_signed_in");
    // 对照臂：钥匙真不对时那句原话（云商家先查 apikey）必须还是 key_bad
    expect(classifyCloudResponse(401, '{"message":"Invalid API key"}', true)).toBe("key_bad");
  });

  it("那句话里不许出现「钥匙」，要点名是授权那一格", () => {
    expect(CLOUD_ERROR_TEXT.grant_missing).toContain("授权");
    expect(CLOUD_ERROR_TEXT.grant_missing).not.toContain("钥匙");
  });

  it("已登录去列目录 → 抛的是 grant_missing，界面读到的是同一句实话", async () => {
    const noGrant = createFakeCloud({ books: [], grantDenied: true });
    const config = { baseUrl: noGrant.baseUrl, publishableKey: noGrant.key };
    const session = await signIn(noGrant, config);
    const err = await listCloudBooks(config, session, { cloudFetch: noGrant.fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(CloudError);
    expect((err as CloudError).kind).toBe("grant_missing");
    expect((err as CloudError).message).not.toContain("钥匙");
  });

  it("「检查」那一格：第一行仍许说「有回话」，第三行点名授权那一格", async () => {
    const noGrant = createFakeCloud({ books: [], grantDenied: true });
    const config = { baseUrl: noGrant.baseUrl, publishableKey: noGrant.key };
    const session = await signIn(noGrant, config);
    const probe = await probeCloud(config, session, { cloudFetch: noGrant.fetchImpl });
    // 401 是"答了"，不许降级成「云端没有回话」——那两格在界面上是两句不同的实话
    expect(probe.reachable).toBe(true);
    expect(probe.error).toBe("grant_missing");
  });
});

describe("同路径第二次上传：真云回的是 400，409 只在正文里（见文档 §26）", () => {
  // 2026-10-09 拿制作人的云＋真账号打回来的原话，逐字照抄
  const REAL_DUP = '{"statusCode":"409","error":"Duplicate","message":"The resource already exists","code":"KeyAlreadyExists"}';
  // 同一支里挨着的另外三句真原话：新条款排在最前，不许把它们任何一句吃掉
  const REAL_RLS_DENY = '{"code":"42501","details":null,"hint":null,"message":"new row violates row-level security policy for table \\"cloud_books\\""}';
  const NO_BUCKET = '{"statusCode":"404","error":"not_found","message":"Bucket not found","code":"NoSuchBucket"}';
  const NO_OBJECT = '{"statusCode":"404","error":"not_found","message":"Object not found","code":"NoSuchKey"}';

  it("HTTP 400 里写着「already exists」→ 落「云端已经有这一份原文」那一格", () => {
    expect(classifyCloudResponse(400, REAL_DUP, true)).toBe("object_exists");
  });

  it("对照臂：商家哪天把它挪到真 409 状态码，也还是同一格实话", () => {
    expect(classifyCloudResponse(409, REAL_DUP, true)).toBe("object_exists");
  });

  it("挨着那三句都归自己那一格：策略挡的 403、没桶、没对象各说各的", () => {
    expect(classifyCloudResponse(403, REAL_RLS_DENY, true)).toBe("policy_missing");
    expect(classifyCloudResponse(400, NO_BUCKET, true)).toBe("bucket_missing");
    expect(classifyCloudResponse(400, NO_OBJECT, true)).toBe("not_found");
  });

  it("那句话要说「已经有这一份原文」，不许再说「没认出这个错」", () => {
    expect(CLOUD_ERROR_TEXT.object_exists).toContain("已经有这一份原文");
    expect(CLOUD_ERROR_TEXT.object_exists).not.toContain("没认出来");
  });
});
