/**
 * 六类小数据那张通用表（`public.cloud_data`）的网络原语判据（口径 ①／②／㉛ 在客户端这一侧的形状）。
 *
 * 桩的错误形状照**他真云 2026-10-09 傍晚第 5 步那八臂**抄（文档 §38.4）：
 * 主键是 `(owner_id, kind, key)`、`owner_id` 由云端按登录者盖章、`arrived_at` 由触发器每写一次盖一次，
 * 客户端送进来的 `arrived_at` 不算数。所以这一档判的是**我们送什么、认什么回来**，
 * 不是"假云答应不答应"（坑 81／85：回了 200 与那一行真长在那儿是两件事）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, setCurrentUser } from "@/db/database";
import { createFakeCloud } from "../fake-cloud";
import {
  CLOUD_PROGRESS_KIND,
  CLOUD_TABLE_DATA,
  listCloudData,
  upsertCloudData,
  CloudError,
  type CloudConfig,
  type CloudDataRow,
  type CloudSession,
} from "../client";
import { saveCloudConfig, signInCloud, saveCloudSession } from "../auth";

const USER = "data-writer";

let fake: ReturnType<typeof createFakeCloud>;
let cfg: CloudConfig;
let session: CloudSession;

const rowOf = (key: string, json: unknown = { a: 1 }) => ({
  kind: CLOUD_PROGRESS_KIND,
  key,
  json,
  updated_at: "2026-10-09T10:00:00.000Z",
});

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, "reader@example.org", "hunter2-hunter2", { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 1｜写那一行：按主键去重、把那一行要回来核对", () => {
  it("第一次写落进行，回来的那一行带着云端盖的 owner_id 与 arrived_at", async () => {
    const written = await upsertCloudData(cfg, session, rowOf("hash-1"), { cloudFetch: fake.fetchImpl });
    expect(written.kind).toBe(CLOUD_PROGRESS_KIND);
    expect(written.key).toBe("hash-1");
    expect(written.owner_id).toBeTruthy();
    expect(written.arrived_at).toBeTruthy();
    // 打的是那张表、带去重的那三列（第 5 步 A4 量到的形状）
    const call = fake.calls.find((c) => c.method === "POST");
    expect(call?.path).toContain(`/rest/v1/${CLOUD_TABLE_DATA}`);
    expect(decodeURIComponent(call?.url ?? "")).toContain("on_conflict=owner_id,kind,key");
  });

  it("同一枚 (kind,key) 第二次写不长出第二行（PostgREST 的 merge-duplicates）", async () => {
    await upsertCloudData(cfg, session, rowOf("hash-2", { chapterIndex: 3 }), { cloudFetch: fake.fetchImpl });
    await upsertCloudData(cfg, session, rowOf("hash-2", { chapterIndex: 9 }), { cloudFetch: fake.fetchImpl });
    const rows = await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl });
    expect(rows.filter((r) => r.key === "hash-2")).toHaveLength(1);
    expect((rows.find((r) => r.key === "hash-2")?.json as { chapterIndex: number }).chapterIndex).toBe(9);
  });

  it("云端没把那行还回来时不许当成功（回 200 但载荷为空那种假绿）", async () => {
    fake.setOptions({ dataWriteEmpty: true });
    await expect(upsertCloudData(cfg, session, rowOf("hash-3"), { cloudFetch: fake.fetchImpl }))
      .rejects.toMatchObject({ kind: "server" });
  });

  it("策略没配时归成「那张表的策略还没配」，不许掉到底说成一句泛泛的云端错", async () => {
    fake.setOptions({ dataWriteForbidden: true });
    let caught: CloudError | null = null;
    try {
      await upsertCloudData(cfg, session, rowOf("hash-4"), { cloudFetch: fake.fetchImpl });
    } catch (e) {
      caught = e as CloudError;
    }
    expect(caught?.kind).toBe("policy_missing");
    expect(caught?.message).toContain("访问规则");
  });
});

describe("判据 2｜两把戳：设备那把送出去，云端那把不许客户端填", () => {
  it("送出去的正文里没有 arrived_at（②：那一把归云端）", async () => {
    await upsertCloudData(cfg, session, rowOf("hash-5"), { cloudFetch: fake.fetchImpl });
    const sent = JSON.parse(fake.lastBody("POST")) as Record<string, unknown>;
    expect(Object.keys(sent)).toContain("updated_at");
    expect(Object.keys(sent)).not.toContain("arrived_at");
  });

  it("客户端硬塞 arrived_at 也盖不掉云端那把（桩按真表触发器演：每次写都重盖）", async () => {
    await upsertCloudData(cfg, session, rowOf("hash-6"), { cloudFetch: fake.fetchImpl });
    const first = (await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl }))
      .find((r) => r.key === "hash-6") as CloudDataRow;
    fake.advanceClock(60_000);
    await upsertCloudData(cfg, session, { ...rowOf("hash-6"), arrived_at: "2020-01-01T00:00:00Z" }, { cloudFetch: fake.fetchImpl });
    const again = (await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl }))
      .find((r) => r.key === "hash-6") as CloudDataRow;
    expect(again.arrived_at).not.toBe("2020-01-01T00:00:00Z");
    expect(Date.parse(String(again.arrived_at))).toBeGreaterThan(Date.parse(String(first.arrived_at)));
  });
});

describe("判据 3｜列与过滤：只认这一类，且默认不带回软删掉的那些", () => {
  it("列 progress 这一类只回这一类（kind 是过滤条件，不是靠调用方自己筛）", async () => {
    await upsertCloudData(cfg, session, rowOf("hash-7"), { cloudFetch: fake.fetchImpl });
    await upsertCloudData(cfg, session, { kind: "notes", key: "note-1", json: { x: 1 }, updated_at: "2026-10-09T10:00:00.000Z" }, { cloudFetch: fake.fetchImpl });
    const progressOnly = await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl });
    expect(progressOnly.map((r) => r.kind).filter((k) => k !== CLOUD_PROGRESS_KIND)).toEqual([]);
    expect(progressOnly.some((r) => r.key === "hash-7")).toBe(true);
    const notesOnly = await listCloudData(cfg, session, "notes", { cloudFetch: fake.fetchImpl });
    expect(notesOnly.map((r) => r.key)).toEqual(["note-1"]);
  });

  it("软删掉的那一行默认列不到，`includeDeleted` 才看得见（㉝：行不消失，只翻那一格）", async () => {
    await upsertCloudData(cfg, session, rowOf("hash-8"), { cloudFetch: fake.fetchImpl });
    await patchDeleted("hash-8", true);
    expect((await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl })).some((r) => r.key === "hash-8")).toBe(false);
    const all = await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl, includeDeleted: true });
    const row = all.find((r) => r.key === "hash-8");
    expect(row?.deleted).toBe(true);
  });

  it("kind 不在云端那六枚里时要认云端那一格，不许报成「写成功了」", async () => {
    // 桩按真表那条 CHECK 演（第 5 步 A7：400 `23514 cloud_data_kind_in`），不是靠开关
    await expect(upsertCloudData(cfg, session, { kind: "settings", key: "k", json: {} }, { cloudFetch: fake.fetchImpl }))
      .rejects.toMatchObject({ kind: "bad_kind" });
  });
});

describe("判据 4｜表还没建那种红要说准是哪张表", () => {
  it("cloud_data 缺表说成「那张表还没建」，不许引用成 cloud_books 那一句", async () => {
    fake.setOptions({ dataTableMissing: true });
    let caught: CloudError | null = null;
    try {
      await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl });
    } catch (e) {
      caught = e as CloudError;
    }
    expect(caught?.kind).toBe("data_table_missing");
    expect(caught?.message).toContain("云端存放阅读数据的表还没有建立");
    expect(caught?.message).not.toContain("cloud_books");
  });

  it("表在但角色没被授权时说成授权，不许甩锅给地址或钥匙", async () => {
    fake.setOptions({ dataGrantDenied: true });
    let caught: CloudError | null = null;
    try {
      await listCloudData(cfg, session, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl });
    } catch (e) {
      caught = e as CloudError;
    }
    expect(caught?.kind).toBe("data_grant_missing");
    expect(caught?.message).toContain("没有给这个账号授权");
  });

  it("没会话那一发先被闸住：不发网络请求，红说「云端还没登录」", async () => {
    const before = fake.calls.length;
    await expect(listCloudData(cfg, null, CLOUD_PROGRESS_KIND, { cloudFetch: fake.fetchImpl }))
      .rejects.toMatchObject({ kind: "not_signed_in" });
    expect(fake.calls.length).toBe(before);
  });
});

/** 软删走 PATCH（产品代码里没有 DELETE，㉝ 那一族由静态判据钉着） */
async function patchDeleted(key: string, deleted: boolean): Promise<void> {
  await fake.fetchImpl(`${fake.baseUrl}/rest/v1/${CLOUD_TABLE_DATA}?kind=eq.${CLOUD_PROGRESS_KIND}&key=eq.${key}`, {
    method: "PATCH",
    headers: { apikey: fake.key, "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}`, Prefer: "return=representation" },
    body: JSON.stringify({ deleted }),
  });
}
