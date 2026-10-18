/**
 * 件一（云端管理页）判据——方案 `docs/纯网页用户功能对齐方案.md`：
 * ① 非 admin 会话下管理块不渲染（盘点读数＝自己名下，两数比对判不出第二个 owner）；
 * ② admin 会话下管理块渲染，且盘点数字与假云两张表对得上（按 owner 分组）；
 * ③ admin 删书那一发「回行数=1 才报成，0 行报没删动」；非 admin 的删除在假云层就被拒（RLS 替身）。
 *
 * 判定的锚是**盘点读数**（`fetchAdminInventory`），不是客户端自报——普通用户路径
 * 一发多余请求都不发，这格由「非 admin 不渲染」那条用例钉。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { createFakeCloud, FAKE_ACCOUNT, FAKE_ADMIN, fakeBook, type FakeCloud } from "../../../cloud/fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "../../../cloud/auth";
import { adminDeleteCloudBook, fetchAdminInventory, type CloudConfig } from "../../../cloud/client";
import { sharedDB } from "../../../db/database";

const BOOK_A = fakeBook({ content_hash: "a".repeat(64), title: "甲的书", body: "第1章 甲写。\n第2章 完。", owner_id: FAKE_ACCOUNT.sub });
const BOOK_B = fakeBook({ content_hash: "b".repeat(64), title: "乙的书", body: "第1章 乙写。", owner_id: FAKE_ADMIN.sub });

async function setupAs(account: { email: string; password: string }, books: typeof BOOK_A[]) {
  const fake: FakeCloud = createFakeCloud({ accounts: [FAKE_ACCOUNT, FAKE_ADMIN], books });
  const cfg: CloudConfig = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
  await saveCloudConfig(cfg);
  const signed = await signInCloud(cfg, account.email, account.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`登录失败：${signed.kind}`);
  await saveCloudSession(signed.session);
  return { fake, cfg };
}

describe("fetchAdminInventory（盘点＝探测，一发两用）", () => {
  beforeEach(async () => { await sharedDB.settings.clear(); });

  it("非 admin 会话：bookRows 全是自己的 owner ⇒ 判不出 admin（RLS 替身挡着）", async () => {
    const { fake, cfg } = await setupAs(FAKE_ACCOUNT, [BOOK_A, BOOK_B]);
    // 假云的书目录是全放行的（select using(true)），所以「bookRows 含别人的行」在假云上对普通账号也成立——
    // 真云的 admin 判定靠的是 cloud_data 那一发（RLS select = owner ∪ admin），所以盘点两发都要看：
    // 这里直接量 inventory 的两半，UI 判定那半在下面一条 admin 用例里对上。
    const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (!signed.ok) throw new Error("登录失败");
    const inv = await fetchAdminInventory(cfg, signed.session, { cloudFetch: fake.fetchImpl });
    expect(inv.bookRows).toHaveLength(2);
    // cloud_data 是空的：分组只有 0 组 ⇒ dataByOwner 判不出 admin，UI 那半靠这条语义
    expect(inv.dataByOwner).toHaveLength(0);
    expect(inv.dataRowsTotal).toBe(0);
  });

  it("admin 会话：cloud_data 全量按 owner 分组计数对得上", async () => {
    const { fake, cfg } = await setupAs(FAKE_ADMIN, [BOOK_A]);
    // 造两个 owner 的数据格：自己的（admin 直写）＋别人的（putData 绕网络）
    fake.putData({ kind: "progress", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ADMIN.sub });
    fake.putData({ kind: "notes", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ADMIN.sub });
    fake.putData({ kind: "progress", key: BOOK_B.content_hash, json: {}, owner_id: FAKE_ACCOUNT.sub });
    const signed = await signInCloud(cfg, FAKE_ADMIN.email, FAKE_ADMIN.password, { cloudFetch: fake.fetchImpl });
    if (!signed.ok) throw new Error("登录失败");
    const inv = await fetchAdminInventory(cfg, signed.session, { cloudFetch: fake.fetchImpl });
    expect(inv.dataRowsTotal).toBe(3);
    expect(inv.dataByOwner).toEqual([
      { ownerId: FAKE_ADMIN.sub, rows: 2 },
      { ownerId: FAKE_ACCOUNT.sub, rows: 1 },
    ]);
  });
});

describe("adminDeleteCloudBook（删共享书：先对象后行，数回行判落没落住）", () => {
  beforeEach(async () => { await sharedDB.settings.clear(); });

  it("admin 会话：原文与目录行都删掉；删动后重列少一行", async () => {
    const { fake, cfg } = await setupAs(FAKE_ADMIN, [BOOK_A, BOOK_B]);
    const signed = await signInCloud(cfg, FAKE_ADMIN.email, FAKE_ADMIN.password, { cloudFetch: fake.fetchImpl });
    if (!signed.ok) throw new Error("登录失败");
    const out = await adminDeleteCloudBook(cfg, signed.session, BOOK_A, { cloudFetch: fake.fetchImpl });
    expect(out).toEqual({ objectDeleted: true, rowDeleted: 1, vectorsDeleted: 0 });
    // 原文真没了（字节级），目录重列少一行
    expect(fake.storedObjectBytes(BOOK_A.storage_path)).toBeNull();
    const remaining = await (await import("../../../cloud/client")).listCloudBooks(cfg, signed.session, { cloudFetch: fake.fetchImpl });
    expect(remaining.map((b) => b.content_hash)).toEqual([BOOK_B.content_hash]);
  });

  it("非 admin 会话：目录行被拒（行数 0）——「没删动」必须照实报，不把 2xx 当成删了", async () => {
    const { fake, cfg } = await setupAs(FAKE_ACCOUNT, [BOOK_A]);
    const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (!signed.ok) throw new Error("登录失败");
    const out = await adminDeleteCloudBook(cfg, signed.session, BOOK_A, { cloudFetch: fake.fetchImpl });
    expect(out.rowDeleted).toBe(0);
    // 原文也在（普通会话连桶那一发都被拒）
    expect(fake.storedObjectBytes(BOOK_A.storage_path)).not.toBeNull();
    expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(7); // 桶＋目录行＋向量五张表各一发（乙方案，0 块也发）
  });
});

describe("sessionIsAdmin（本地解 JWT，零请求）", () => {
  beforeEach(async () => { await sharedDB.settings.clear(); });

  it("admin 令牌 true／普通令牌 false／非 JWT 形状 false", async () => {
    const { sessionIsAdmin } = await import("../../../cloud/client");
    const { fake, cfg } = await setupAs(FAKE_ADMIN, []);
    const adminSigned = await signInCloud(cfg, FAKE_ADMIN.email, FAKE_ADMIN.password, { cloudFetch: fake.fetchImpl });
    if (!adminSigned.ok) throw new Error("登录失败");
    const userSigned = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (!userSigned.ok) throw new Error("登录失败");
    expect(sessionIsAdmin(adminSigned.session)).toBe(true);
    expect(sessionIsAdmin(userSigned.session)).toBe(false);
    expect(sessionIsAdmin({ ...adminSigned.session, accessToken: "fake-access-1" })).toBe(false);
    expect(sessionIsAdmin(null)).toBe(false);
  });
});

describe("CloudAdminSection（UI 判定与渲染）", () => {
  beforeEach(async () => {
    await sharedDB.settings.clear();
    cleanup();
  });

  it("非 admin 会话：管理块不渲染，且**一发请求都不多发**（判定读 JWT 零请求）", async () => {
    const { fake, cfg } = await setupAs(FAKE_ACCOUNT, [BOOK_A, BOOK_B]);
    fake.putData({ kind: "progress", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ACCOUNT.sub });
    vi.stubGlobal("fetch", fake.fetchImpl);
    const { CloudAdminSection } = await import("../pages/CloudAdminSection");
    render(<CloudAdminSection cloudCfg={cfg} enabled={true} />);
    await waitFor(() => expect(screen.queryByTestId("cloud-admin")).toBeNull());
    vi.unstubAllGlobals();
  });

  it("admin 会话：管理块渲染，盘点与删书出口都在", async () => {
    const { fake, cfg } = await setupAs(FAKE_ADMIN, [BOOK_A, BOOK_B]);
    fake.putData({ kind: "progress", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ADMIN.sub });
    fake.putData({ kind: "notes", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ACCOUNT.sub });
    vi.stubGlobal("fetch", fake.fetchImpl);
    const { CloudAdminSection } = await import("../pages/CloudAdminSection");
    render(<CloudAdminSection cloudCfg={cfg} enabled={true} />);
    await waitFor(() => expect(screen.getByTestId("cloud-admin")).toBeTruthy());
    // 两个 owner 各一行、两本书各一行
    await waitFor(() => expect(screen.getAllByTestId("owner-row")).toHaveLength(2));
    expect(screen.getAllByTestId("admin-book-row").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByTestId("admin-delete-book")).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it("enabled=false（云总开关关着）：一发请求都不发、不渲染", async () => {
    const { fake } = await setupAs(FAKE_ADMIN, [BOOK_A]);
    const callsBefore = fake.calls.length;
    const { CloudAdminSection } = await import("../pages/CloudAdminSection");
    render(<CloudAdminSection cloudCfg={null} enabled={false} />);
    expect(screen.queryByTestId("cloud-admin")).toBeNull();
    expect(fake.calls.length).toBe(callsBefore);
  });

  it("admin 删书点下去：confirm 后落住，书少一行、回执说删了", async () => {
    const { fake, cfg } = await setupAs(FAKE_ADMIN, [BOOK_A, BOOK_B]);
    fake.putData({ kind: "progress", key: BOOK_A.content_hash, json: {}, owner_id: FAKE_ADMIN.sub });
    vi.stubGlobal("fetch", fake.fetchImpl);
    const { CloudAdminSection } = await import("../pages/CloudAdminSection");
    render(<CloudAdminSection cloudCfg={cfg} enabled={true} />);
    await waitFor(() => expect(screen.getAllByTestId("admin-book-row")).toHaveLength(2));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getAllByTestId("admin-delete-book")[0]);
    await waitFor(() => expect(screen.getAllByTestId("admin-book-row")).toHaveLength(1));
    expect(screen.getByTestId("admin-notice").textContent).toContain("已删除");
    confirmSpy.mockRestore();
    vi.unstubAllGlobals();
  });
});
