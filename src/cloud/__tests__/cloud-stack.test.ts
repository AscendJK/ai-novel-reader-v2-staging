/**
 * 三期＝地图／人物图谱上云／下云（口径 ①／②／㉛／㉝③ ＋ 制作人 2026-10-10 深夜拍的**甲**，文档 §34 与 §57）。
 *
 * 这一批与二期（`cloud-cell.test.ts`）看着像，形状是**反的**：那一层一格装"这本书的这一类整叠条目"、
 * 逐条比戳逐条合；这一层一格装**那一叠本身**（`db.maps`／`db.graphs` 主键就是 `novelId`，一本书一行），
 * 冲突**整叠换**。为什么不能逐条合：地点之间的父子、人物之间的边是互相咬着的，两张图并成一张会造出
 * **两边都不认的半截结构**，那比"谁的新一份整叠赢"坏得多。所以这一档判的是那五格：
 *
 * 1. **整叠换不许静默**（甲第 1 条）：云上那叠赢 ⇒ 本机那份留在行上的 `superseded` 里，
 *    判据同时钉**两份数据都还在**（换新那份 + 留住那份），只钉 `replaced` 计数没牙——计数对了而那份没了，
 *    界面上那句"还留着"就是假话。
 * 2. **一键换回来**（甲第 2 条）：换回来算这台在这一刻的一个决定 ⇒ 时刻刷成"现在"再推上去。
 *    不刷的话对面比戳发现自己的更新，下一轮又把这份换掉，那一记手动按钮白按（S4 那两支钉的就是这个）。
 * 3. **`key` 仍只用 `content_hash`**（㉜）＋**那一列不送**（②）＋**行上那把设备戳＝那一叠自己的时刻**，
 *    不是 `Date.now()`（同二期第 3 条：拿"现在"会把刚从云上取回的旧叠刷成本机最新）。
 * 4. **墓碑跟着走**（㉝③）：本机删掉那一叠 ⇒ 云上那一行翻成软删（行上 `deleted: true`），
 *    对面取回时跟着删。**少了这一格，删掉的地图会在下一次取回时复活。**
 * 5. **形状不认识／指纹对不上 ⇒ 一个字都不动**：宁可说 `unknownShape`／`orphan`，
 *    也不能拿 `{}` 去猜一个空对象把本机那叠判成"云上删光了"。
 *
 * ⚠ 未判（写清楚，别让"这一档有测试了"盖住）：
 * - **真云上的并发写**：同一人两台同时生成地图是**同一行**（主键含 `owner_id`），后写的整叠盖掉前一份——
 *   今天没在真云量过（同 §10.9 那格"未量"）。
 * - **界面上那一行话**（`CloudStackNotice`）的判据在组件那一档；这里只判编排手与它留下的那一格。
 * - **挂点**（什么时候推／什么时候取）由静态那条清单钉（`cloud-stack-hooks-wired.test.ts`）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import type { CloudConfig, CloudSession } from "../client";
import { saveCloudConfig, signInCloud, saveCloudSession, clearCloudSession } from "../auth";
import {
  clearStackSchedule,
  pullCloudStacks,
  pushNovelStack,
  restoreSupersededStack,
  scheduleStackPush,
  stackPullText,
  stackSupersededText,
  type CloudStackKind,
  type StackPullSummary,
} from "../stack";
import { CLOUD_CLOCK_ABSURD_MS } from "../progress";
import { cloudCellMarkOf } from "../marks";

const USER = "stack-user";
const NOW = Date.parse("2026-10-10T10:00:00.000Z");
const ARRIVED_OK = "2026-10-10T09:59:00.000Z";
const HASH = "hash-A";
/** 本机的行 id：送出去的那一发里**不许出现**它（㉜——换设备或重导一次它就变） */
const NOVEL = "N1";

const MAP_DATA = { places: [{ name: "山城", parent: null }], edges: [] };
const MAP_DATA_CLOUD = { places: [{ name: "海边城", parent: null }], edges: [] };

let fake: FakeCloud;
let cfg: CloudConfig;
let session: CloudSession;

const posts = () => fake.calls.filter((c) => c.method === "POST" && (c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer")));
const dataCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer"));
const getCalls = (kind: CloudStackKind) =>
  fake.calls.filter((c) => c.method === "GET" && c.url.includes("/rest/v1/cloud_data") && c.url.includes(`kind=eq.${kind}`));
/** 那一格真正送出去的正文（不是假云造出来的返回值，坑 85）；CAS 体名映射回旧读法 */
const body = () => {
  const raw = JSON.parse(fake.lastBody("POST")) as {
    p_kind?: string; p_key?: string;
    p_json?: { v: number; data: unknown; updatedAt: number; deleted?: number };
    p_updated_at?: string; p_deleted?: boolean; arrived_at?: string;
  };
  return {
    kind: raw.p_kind,
    key: raw.p_key,
    json: raw.p_json!,
    updated_at: raw.p_updated_at!,
    arrived_at: raw.arrived_at,
    deleted: raw.p_deleted,
  };
};
const localMap = () => getUserDB().maps.get(NOVEL);
const localGraph = () => getUserDB().graphs.get(NOVEL);
const rowOf = (kind: CloudStackKind) => fake.dataRows().find((r) => r.kind === kind);

async function seedNovel(contentHash?: string) {
  await saveNovel({
    id: NOVEL, title: "一本", fileName: "一本.txt", fileFormat: "txt",
    totalChars: 100, createdAt: NOW, updatedAt: NOW,
    chapters: [{ id: `${NOVEL}-ch0`, novelId: NOVEL, index: 0, title: "第1章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  if (contentHash) await setNovelContentHash(NOVEL, contentHash);
}

/** 直接摆本机那一叠（`saveMap` 盖的是 `Date.now()`，台架要的是可对拍的常数） */
async function seedLocal(kind: CloudStackKind, updatedAt: number, data: unknown = MAP_DATA, deleted?: number) {
  const rec = { id: NOVEL, novelId: NOVEL, data, createdAt: updatedAt - 1000, updatedAt, ...(deleted ? { deleted } : {}) };
  await (kind === "maps" ? getUserDB().maps : getUserDB().graphs).put(rec as never);
}

/** 往假云上摆那一格（绕开发射手，造"另一台已经写过"那个现场） */
function seedCloud(kind: CloudStackKind, key: string, updatedAt: number, data: unknown = MAP_DATA_CLOUD, over: Record<string, unknown> = {}) {
  fake.putData({
    kind, key,
    json: { v: 1, data, updatedAt, ...over },
    updated_at: new Date(updatedAt).toISOString(),
    arrived_at: ARRIVED_OK,
  } as never);
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  await getUserDB().maps.clear();
  await getUserDB().graphs.clear();
  clearStackSchedule();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 S1｜两道闸与没指纹／空叠：一发都不许出去（⑩／㉞／㉜）", () => {
  it("开关关着＝零请求，落点 skipped(off)", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    await saveCloudConfig({ ...cfg, enabled: false });
    expect(await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "off" });
    expect(fake.calls).toHaveLength(0);
  });

  it("没登录＝零网络请求，但那一叠要挂账（signed_out），登录后自动补", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    await clearCloudSession();
    expect(await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "failed", reason: "not_signed_in" });
    expect(fake.calls).toHaveLength(0);
    const { loadUnsent } = await import("../unsent");
    expect(loadUnsent()).toMatchObject([{ kind: "maps", key: HASH, reason: "signed_out" }]);
  });

  it("这一本没指纹＝不发（拿本机 novelId 顶上去会把地图挂到别本书上）", async () => {
    await seedNovel();
    await seedLocal("maps", NOW);
    expect(await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "no_hash" });
    expect(dataCalls()).toHaveLength(0);
    expect(fake.dataRows()).toEqual([]);
  });

  it("这台从没生成过那一叠＝不发（空叠不去占云上那一格，也不许把对面那份抹掉）", async () => {
    await seedNovel(HASH);
    expect(await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "empty" });
    expect(dataCalls()).toHaveLength(0);
  });

  it("只剩墓碑的那一叠**必须**推得出去（㉝③：判的是有没有那一行，不是有没有可见的那一叠）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW, MAP_DATA, NOW);
    const out = await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out.status).toBe("pushed");
    expect(body().deleted).toBe(true);
  });
});

describe("判据 S2｜那一行长什么样：key 认指纹、整叠一个对象、那一列不送（㉜／②）", () => {
  it("key＝content_hash，json 是 `{v:1,data,updatedAt}`，本机那个行 id 一个字都不出现", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    expect(posts()).toHaveLength(1);
    const sent = body();
    expect(sent.kind).toBe("maps");
    expect(sent.key).toBe(HASH);
    expect(sent.json).toEqual({ v: 1, data: MAP_DATA, updatedAt: NOW });
    expect(JSON.stringify(sent.json)).not.toContain(NOVEL);
    expect(JSON.stringify(sent)).not.toContain("chapterId");
  });

  it("②：`arrived_at` 不在送出去的正文里；③：`updated_at` 是**那一叠自己的**时刻，不是『现在』", async () => {
    await seedNovel(HASH);
    // 那叠是三小时前生成的，台架的"现在"是 NOW ⇒ 送出去必须是三小时前那一把
    await seedLocal("graphs", NOW - 3 * 3600_000);
    await pushNovelStack(NOVEL, "graphs", { cloudFetch: fake.fetchImpl, now: NOW });
    const sent = body();
    expect("arrived_at" in JSON.parse(fake.lastBody("POST"))).toBe(false);
    expect(sent.updated_at).toBe(new Date(NOW - 3 * 3600_000).toISOString());
  });

  it("㉝③：本机删掉那一叠 ⇒ 云上那一行翻成软删，`json.deleted` 也带着那一枚（少一格对面就把旧图发回来复活）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW, MAP_DATA, NOW);
    await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    const sent = body();
    expect(sent.deleted).toBe(true);
    expect(sent.json.deleted).toBe(NOW);
    expect(rowOf("maps")?.deleted).toBe(true);
  });

  it("同一叠推第二次＝unchanged，不再白打第二发（`lastSent` 按指纹记账）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    expect(await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW })).toEqual({ status: "unchanged", key: HASH });
    expect(posts()).toHaveLength(1);
  });
});

describe("判据 S3｜下云整叠落：甲那一记要看得见、也要留得回", () => {
  it("本机没有那一叠 ⇒ 云上那份直接落进来（added，不造 `superseded`）", async () => {
    await seedNovel(HASH);
    seedCloud("maps", HASH, NOW - 1000);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(1);
    expect(s.replaced).toBe(0);
    const row = await localMap();
    expect(row?.data).toEqual(MAP_DATA_CLOUD);
    // 落回来的时刻是**云上那一叠自己的**，不刷成"现在"（刷了＝这台把它当最新，下一发推回去盖掉对面）
    expect(row?.updatedAt).toBe(NOW - 1000);
    expect(row?.superseded).toBeUndefined();
  });

  it("甲：云上那叠比本机新 ⇒ 整叠换，但**被换掉那份留在行上**，两份都在", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 5000, MAP_DATA);
    seedCloud("maps", HASH, NOW - 1000, MAP_DATA_CLOUD);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.replaced).toBe(1);
    expect(s.superseded).toBe(1);
    const row = await localMap();
    expect(row?.data).toEqual(MAP_DATA_CLOUD);
    // 界面那句"还留着"读的是这一格：那份没了 ⇒ 那句话是假话，而按回去的按钮是颗死的
    expect(row?.superseded?.data).toEqual(MAP_DATA);
    expect(row?.superseded?.updatedAt).toBe(NOW - 5000);
    expect(row?.superseded?.from).toBe("cloud");
    expect(stackSupersededText("maps", row)).toContain("被另一台那份换掉了");
  });

  it("本机那叠更新 ⇒ 一个字不改，也不许顺手留一份 `superseded`", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW, MAP_DATA);
    seedCloud("maps", HASH, NOW - 60_000, MAP_DATA_CLOUD);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.kept).toBe(1);
    expect((await localMap())?.data).toEqual(MAP_DATA);
    expect((await localMap())?.superseded).toBeUndefined();
  });

  it("㉛：那一行的设备钟与云端到达时刻差过 24 小时 ⇒ 整叠改用云端那把算赢家", async () => {
    await seedNovel(HASH);
    // 本机这叠"很新"，但对面那台把钟拨到了三天前，云端收到它的时刻才是真的
    await seedLocal("maps", NOW - 3600_000, MAP_DATA);
    fake.putData({
      kind: "maps", key: HASH,
      json: { v: 1, data: MAP_DATA_CLOUD, updatedAt: NOW - 3 * CLOUD_CLOCK_ABSURD_MS },
      updated_at: new Date(NOW - 3 * CLOUD_CLOCK_ABSURD_MS).toISOString(),
      arrived_at: new Date(NOW - 600_000).toISOString(),
    } as never);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.absurd).toBe(1);
    expect(s.replaced).toBe(1);
    expect((await localMap())?.data).toEqual(MAP_DATA_CLOUD);
  });

  // R6A-1：SQL CAS 只钳列戳不钳 json 戳——钟快一年的设备推过图后，列上两戳一致
  // （看着"可信"），叠里那把 2099 却顺着 `remoteMs = stack.updatedAt` 与
  // `rec.updatedAt = stack.updatedAt` 两条缝进来：本机行被盖上 2099，此后这台
  // 对这张图的每次编辑都会在下一轮拉取里被同一行反复盖回（realtime 即拉）。
  it("R6A-1：json 戳跑到未来 24 小时外 ⇒ 比戳与落库都用钳后的有效时刻，不把 2099 写进本机行", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 3600_000, MAP_DATA);
    fake.putData({
      kind: "maps", key: HASH,
      json: { v: 1, data: MAP_DATA_CLOUD, updatedAt: NOW + 365 * 24 * 3600_000 },
      updated_at: new Date(NOW - 600_000).toISOString(),
      arrived_at: new Date(NOW - 600_000).toISOString(),
    } as never);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.replaced).toBe(1);
    const row = await localMap();
    expect(row?.data).toEqual(MAP_DATA_CLOUD);
    expect(row?.updatedAt).toBe(NOW - 600_000);
  });

  it("R6A-1：中毒拉取之后本机的新编辑不再被同一行反复盖回", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 3600_000, MAP_DATA);
    fake.putData({
      kind: "maps", key: HASH,
      json: { v: 1, data: MAP_DATA_CLOUD, updatedAt: NOW + 365 * 24 * 3600_000 },
      updated_at: new Date(NOW - 600_000).toISOString(),
      arrived_at: new Date(NOW - 600_000).toISOString(),
    } as never);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    // 用户在拉取之后编辑了这张图（比云上那一行新）
    await seedLocal("maps", NOW, MAP_DATA);
    const s2 = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s2.kept).toBe(1);
    expect((await localMap())?.data).toEqual(MAP_DATA);
  });

  it("指纹对不上任何一本 ⇒ 一格都不许动（不许把地图并到别本书上）", async () => {
    await seedNovel("hash-OTHER");
    seedCloud("maps", HASH, NOW - 1000);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.orphan).toBe(1);
    expect(await getUserDB().maps.toArray()).toEqual([]);
  });

  it("云上那格形状不认识 ⇒ 一个字都不动（不许拿 `{}` 猜一叠把本机那份换掉）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW, MAP_DATA);
    fake.putData({
      kind: "maps", key: HASH,
      json: { v: 2, data: MAP_DATA_CLOUD, updatedAt: NOW - 1000 },
      updated_at: new Date(NOW - 1000).toISOString(), arrived_at: ARRIVED_OK,
    } as never);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.unknownShape).toBe(1);
    expect(s.replaced).toBe(0);
    expect((await localMap())?.data).toEqual(MAP_DATA);
  });

  it("云上**整格**被本人软删 ⇒ 本机跟着软删，而原来那份还留着能换回来（㉝③＋甲）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 5000, MAP_DATA);
    fake.putData({
      kind: "maps", key: HASH,
      json: { v: 1, data: MAP_DATA_CLOUD, updatedAt: NOW - 1000, deleted: NOW - 1000 },
      updated_at: new Date(NOW - 1000).toISOString(), arrived_at: ARRIVED_OK, deleted: true,
    } as never);
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.deleted).toBe(1);
    const row = await localMap();
    expect(row?.deleted).toBe(NOW - 1000);
    // 删这一下是**那台**做的决定，这台想留回去要有得留
    expect(row?.superseded?.data).toEqual(MAP_DATA);
  });

  it("下云那一发必须把软删的行也读回来（查询串里不许有 `deleted=is.false`，㉝③）", async () => {
    await seedNovel(HASH);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    const gets = getCalls("maps");
    expect(gets).toHaveLength(1);
    expect(gets[0]!.url).toContain("kind=eq.maps");
    expect(gets[0]!.url).not.toContain("deleted=is.false");
  });

  it("图谱走同一只手、落进 `graphs` 那张表（串了表＝地图上冒出一张人物图）", async () => {
    await seedNovel(HASH);
    seedCloud("graphs", HASH, NOW - 1000);
    const s = await pullCloudStacks("graphs", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(1);
    expect((await localGraph())?.data).toEqual(MAP_DATA_CLOUD);
    expect(await getUserDB().maps.toArray()).toEqual([]);
  });

  it("这一只手不许抛：本机读不出库要单独标成 local，不甩锅给云端（坑 136）", async () => {
    await seedNovel(HASH);
    const db = getUserDB() as unknown as { novels: { toArray: unknown } };
    const before = db.novels.toArray;
    db.novels.toArray = () => { throw new Error("IDB 炸了"); };
    try {
      const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
      expect(s.status).toBe("failed");
      expect(s.reason).toBe("local");
    } finally {
      db.novels.toArray = before;
    }
  });

  it("开关关着／没登录 ⇒ 下云也是零请求（⑩ 管读腿这一侧）", async () => {
    await seedNovel(HASH);
    await saveCloudConfig({ ...cfg, enabled: false });
    expect((await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW })).why).toBe("off");
    await saveCloudConfig({ ...cfg, enabled: true });
    await clearCloudSession();
    expect((await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW })).why).toBe("signed_out");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("判据 S3b｜服务端 CAS：迟到旧叠/墓碑复活/缺函数", () => {
  it("旧叠晚到：云上留新的，旧叠被判 stale，不覆盖", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW + 3000, MAP_DATA_CLOUD);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW + 3000 })).status).toBe("pushed");
    await seedLocal("maps", NOW + 2000, MAP_DATA);
    const late = await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW + 2000 });
    expect(late.status).toBe("stale");
    expect((rowOf("maps")?.json as { data: unknown }).data).toEqual(MAP_DATA_CLOUD);
    expect(Date.parse(rowOf("maps")!.updated_at!)).toBe(NOW + 3000);
  });

  it("墓碑之后再用新时刻写回：deleted 必须被显式清掉（复活）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW, MAP_DATA, NOW);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    expect(rowOf("maps")?.deleted).toBe(true);

    await seedLocal("maps", NOW + 1000, MAP_DATA_CLOUD);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW + 1000 })).status).toBe("pushed");
    expect(rowOf("maps")?.deleted, "复活那一发必须写 p_deleted=false").toBe(false);
    expect((rowOf("maps")?.json as { data: unknown }).data).toEqual(MAP_DATA_CLOUD);
  });

  it("老库缺 put_cloud_cell_if_newer ⇒ failed(rpc_missing) 并挂账", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    fake.setOptions({ casRpcMissing: true });
    const out = await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toEqual({ status: "failed", reason: "rpc_missing" });
    const { loadUnsent } = await import("../unsent");
    expect(loadUnsent()).toMatchObject([{ kind: "maps", key: HASH, reason: "rpc_missing" }]);
  });
});

describe("判据 S4｜一键换回那一份：算这台在这一刻的一个决定（甲第 2 条）", () => {
  it("换回来＝两份对调＋时刻刷成『现在』＋那一发真推上云", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 5000, MAP_DATA);
    seedCloud("maps", HASH, NOW - 1000, MAP_DATA_CLOUD);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    fake.calls.length = 0;

    const out = await restoreSupersededStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out.status).toBe("restored");
    const row = await localMap();
    expect(row?.data).toEqual(MAP_DATA);
    // 不刷时刻的话：对面比戳发现自己的更新，下一轮取回又把这一份换掉 ⇒ 那一记手动按钮白按
    expect(row?.updatedAt).toBe(NOW);
    expect(row?.superseded?.data).toEqual(MAP_DATA_CLOUD);
    expect(row?.superseded?.from).toBe("back");
    expect(body().json.data).toEqual(MAP_DATA);
  });

  it("换回那一份按“现在”重新推：比云上那份新 ⇒ 真推上去（CAS 不接受旧时刻）", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 9000, MAP_DATA);
    expect((await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW - 9000 })).status).toBe("pushed");
    seedCloud("maps", HASH, NOW - 1000, MAP_DATA_CLOUD);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });

    const out = await restoreSupersededStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toMatchObject({ status: "restored", pushed: { status: "pushed" } });
    expect(body().json.data).toEqual(MAP_DATA);
    expect(rowOf("maps")?.json).toMatchObject({ data: MAP_DATA, updatedAt: NOW });
  });

  it("云上那一行的时刻比这台的钟快（对面钟不准）⇒ 换回也要赢：时刻取『正在被换下那行 +1』，不许点完没反应", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 5000, MAP_DATA);
    seedCloud("maps", HASH, NOW + 60_000, MAP_DATA_CLOUD);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localMap())?.updatedAt).toBe(NOW + 60_000);
    fake.calls.length = 0;

    const out = await restoreSupersededStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toMatchObject({ status: "restored", pushed: { status: "pushed" } });
    expect((await localMap())?.updatedAt).toBe(NOW + 60_001);
    expect(body().json.data).toEqual(MAP_DATA);
    expect(rowOf("maps")?.json).toMatchObject({ data: MAP_DATA });
  });

  it("本机没有『被换掉那份』＝什么都不做，也不发一发", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    expect(await restoreSupersededStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "nothing" });
    expect(fake.calls).toHaveLength(0);
    expect((await localMap())?.updatedAt).toBe(NOW);
  });

  it("跟着云上删掉之后换回来＝把那一枚墓碑也一起摘掉（不然界面上一张图都不画）", async () => {
    await seedNovel(HASH);
    await seedLocal("graphs", NOW - 5000, MAP_DATA);
    fake.putData({
      kind: "graphs", key: HASH,
      json: { v: 1, data: MAP_DATA_CLOUD, updatedAt: NOW - 1000, deleted: NOW - 1000 },
      updated_at: new Date(NOW - 1000).toISOString(), arrived_at: ARRIVED_OK, deleted: true,
    } as never);
    await pullCloudStacks("graphs", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localGraph())?.deleted).toBeTruthy();
    await restoreSupersededStack(NOVEL, "graphs", { cloudFetch: fake.fetchImpl, now: NOW });
    const row = await localGraph();
    expect(row?.deleted).toBeUndefined();
    expect(row?.data).toEqual(MAP_DATA);
  });
});

describe("判据 S5｜云端水位：GC 靠它决定那枚墓碑能不能物理抹（㉝③）", () => {
  it("推成功＝水位盖到那一叠自己的时刻，不是盖成『现在』", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW - 5000);
    await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    // 盖成 NOW 会把"这枚删除还没上云"判成"已上云"，GC 抹掉墓碑 → 地图在对面上复活
    expect(cloudCellMarkOf("maps", NOVEL)).toBe(NOW - 5000);
  });

  it("取回之后也盖戳：云上那一格装的内容本机已经拿到了", async () => {
    await seedNovel(HASH);
    seedCloud("maps", HASH, NOW - 1000);
    await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cloudCellMarkOf("maps", NOVEL)).toBe(NOW - 1000);
  });

  it("没发出去的那几支（关着／没登录／没指纹／空叠）一律不盖戳", async () => {
    await seedNovel();
    await seedLocal("maps", NOW);
    await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cloudCellMarkOf("maps", NOVEL)).toBeUndefined();
  });
});

describe("判据 S6｜挂点那一只手：防抖、按书与类各记一本账", () => {
  it("同一本同一类连点两次只出去一发，而地图与图谱互不顶掉", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    await seedLocal("graphs", NOW);
    scheduleStackPush(NOVEL, "maps", 5, { cloudFetch: fake.fetchImpl });
    scheduleStackPush(NOVEL, "maps", 5, { cloudFetch: fake.fetchImpl });
    scheduleStackPush(NOVEL, "graphs", 5, { cloudFetch: fake.fetchImpl });
    expect(fake.calls).toHaveLength(0);
    // 真定时器：假定时器会把 fake-indexeddb 自己那发 `setTimeout` 一起冻住（坑 140）
    await new Promise((r) => setTimeout(r, 150));
    expect(posts()).toHaveLength(2);
    expect(fake.dataRows().map((r) => r.kind).sort()).toEqual(["graphs", "maps"]);
  });

  it("摘掉发射手那一支判据不许把闸也摘掉：开关关着时挂点同样零发", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    await saveCloudConfig({ ...cfg, enabled: false });
    scheduleStackPush(NOVEL, "maps", 5, { cloudFetch: fake.fetchImpl });
    await new Promise((r) => setTimeout(r, 150));
    expect(fake.calls).toHaveLength(0);
  });
});

describe("判据 S7｜回执与界面那一行话要说准（文案唯一出处）", () => {
  /** 一只全空的取回小结，只改这一条要的那几格（八个计数少一个都过不了 typecheck） */
  function blankPull(): StackPullSummary {
    return { status: "done", added: 0, replaced: 0, deleted: 0, kept: 0, absurd: 0, orphan: 0, unknownShape: 0, superseded: 0 };
  }
  const pull = (over: Partial<StackPullSummary>): StackPullSummary => ({ ...blankPull(), ...over });

  it("取回与换回那两行话读的是同一张标签表，界面上不另抄一份", () => {
    expect(stackPullText("graphs", pull({ status: "skipped", why: "off" }))).toContain("云端开关没开");
    // 整叠换掉那句要点名"换掉的还留着"——只报"落回几叠"会把那颗按钮藏起来
    expect(stackPullText("maps", pull({ added: 0, replaced: 2 }))).toContain("整叠换掉 2 叠");
  });

  it("整叠换掉那句要点名『换掉那份还留着』，只说『被换掉』＝把那颗按钮藏起来", async () => {
    expect(stackSupersededText("maps", null)).toBe("");
    expect(stackSupersededText("maps", { superseded: { data: {}, updatedAt: NOW, replacedAt: NOW, from: "cloud" } }))
      .toContain("还留着");
    expect(stackSupersededText("graphs", { superseded: { data: {}, updatedAt: NOW, replacedAt: NOW, from: "back" } }))
      .toContain("换回来过");
  });
});

// ================================================================ 出口层的红收成 outcome（第八轮 P3 深审）
// pushNovelStack/pullCloudStacks 的契约是「返回 outcome，不抛」（pull 的注释自己写着「不许抛」），
// 但 openGate（loadCloudConfig＋getLiveSession）排在 try 外——getLiveSession 一抛（sweep fail-closed
// 的同形）契约就被炸穿，防抖调度器两处 void 那里就成了 unhandled rejection。
vi.mock("../auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth")>();
  return { ...actual, getLiveSession: vi.fn(actual.getLiveSession) };
});

describe("出口层的红收成 outcome（P3 深审）", () => {
  it("getLiveSession 抛 ⇒ pushNovelStack 回 failed(server) 并挂账，不许把 rejection 漏给调度器的 void", async () => {
    await seedNovel(HASH);
    await seedLocal("maps", NOW);
    const auth = await import("../auth");
    vi.mocked(auth.getLiveSession).mockRejectedValueOnce(new Error("清账手炸了"));
    const outcome = await pushNovelStack(NOVEL, "maps", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(outcome).toEqual({ status: "failed", reason: "server" });
    // 与 signed_out 同一口径：这一叠要挂账，登录后自动补
    const { loadUnsent } = await import("../unsent");
    expect(loadUnsent()).toMatchObject([{ kind: "maps", key: HASH, reason: "server" }]);
  });

  it("getLiveSession 抛 ⇒ pullCloudStacks 回 failed(server)，守住「这一只手不许抛」的自家注释", async () => {
    const auth = await import("../auth");
    vi.mocked(auth.getLiveSession).mockRejectedValueOnce(new Error("清账手炸了"));
    const s = await pullCloudStacks("maps", { cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("failed");
    expect(s.reason).toBe("server");
  });
});
