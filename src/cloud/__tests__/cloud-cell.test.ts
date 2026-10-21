/**
 * 二期＝笔记／摘要上云／下云（口径 ①／②／㉛／㉜／㉝③，文档 §34 与 §43.5）。
 *
 * 这一批的形状是**一格装这本书的这一类整叠**（制作人 2026-10-09 深夜拍），所以最容易写错的五格都在这里各有一支能红的臂：
 *
 * 1. **`key` 只用 `content_hash`**（㉜）：本机的 `novelId`／`chapterId` 是导入那一刻现造的 UUID，换设备就变。
 *    判据打在**送出去的那一发正文**上（坑 85：只看返回值＝假云自己造的形状说了不算）。
 * 2. **`chapterIndex: null` 是"这一条不挂章"，落回去要各归各的哨兵**：笔记那一条回 `__book__`，
 *    摘要那三条回 `__global__`／`__timeline__`／`__characters__`。一律塞成同一个（或塞成空串）＝
 *    那条在界面上永远找不到家（面板按 `chapterId` 的字面量筛，`SummaryPanel.tsx:241-245`）。
 * 3. **墓碑必须跟着整叠走**（㉝③）：云上那一格是"这本书的这一类"的**全部**，本机软删的那一条也要在里面带着
 *    `deleted`。少了这一格，另一台设备下一次整叠推回来就把删掉的笔记复活了——这正是制作人在拍形状时点名要防的那格。
 * 4. **逐条比两把戳，赢家不许刷新设备戳**（㉛）：条目自己那把设备时刻与它所属那一行的云端到达时刻差过 24 小时
 *    ＝那把钟不可信，改用云端那把。两个方向各一支臂，另一臂必须绿，否则这条判据没牙。
 * 5. **下云不许把云上那条丢掉**：索引在本机对不上（换过文件／重导过）时**照样落**，只是落成"这本书的笔记但没有章"，
 *    并计入 `unmapped` 说出来。静默丢＝云上那本笔记在这台永远看不见，而那恰好是"云端是第三份副本"要防的事。
 *
 * ⚠ 未判（写清楚，别让"这一档有测试了"盖住）：
 * - **`unmapped` 那一条在这台到底看得见吗**：笔记落 `chapterId: ""` 在「全部笔记」里看得见（那一页不按章筛），
 *   摘要落 `""` 在摘要面板里**没有归属的卡片**——数据在库里、回执点名了，但界面这一半没测过，也没修。
 * - **真云上的并发写**没测：两个人同一本同一类同时改是**同一行**（主键含 `owner_id`，所以只有同一人的两台会撞），
 *   那一格要的是"后写的那一发把前一发整叠盖掉"——真云里同一人两台的时序今天没量过（同 §10.9 那格"未量"）。
 * - 挂点（什么时候推／什么时候取）在 `BookSelect`／笔记那一侧，判据另在组件那一档；这里只判这只编排手本身。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel, setNovelContentHash, saveNote, saveSummary, deleteNote } from "@/db/repositories";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import { CLOUD_ERROR_TEXT, mergeCloudCell, type CloudConfig, type CloudSession } from "../client";
import { loadUnsent } from "../unsent";
import { saveCloudConfig, signInCloud, saveCloudSession, clearCloudSession } from "../auth";
import {
  cellPullText,
  clearCellSchedule,
  pullCloudCells,
  pushNovelCell,
  scheduleCellPush,
  type CloudCellKind,
} from "../cell";
import { CLOUD_CLOCK_ABSURD_MS } from "../progress";
import { cloudCellMarkOf } from "../marks";

const USER = "cell-user";
const NOW = Date.parse("2026-10-10T10:00:00.000Z");
/** 行上那把云端到达时刻（假云自己盖的是"真现在"，台架里要的是可对拍的常数） */
const ARRIVED_OK = "2026-10-10T09:59:00.000Z";
const HASH = "hash-A";

let fake: FakeCloud;
let cfg: CloudConfig;
let session: CloudSession;

/** 写那一叠的那一发＝合并 RPC（B 口径之后不再有直写 `cloud_data` 的 POST） */
const posts = () =>
  fake.calls.filter((c) => c.method === "POST" && c.path.includes("/rest/v1/rpc/merge_cloud_cell"));
/** 打到 `cloud_data` 表或合并 RPC 的那些发。`fake.calls` 里还可能有 auth 层续期那一发 `POST /auth/v1/token`（见 no_hash 那一臂） */
const dataCalls = () =>
  fake.calls.filter(
    (c) => c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/merge_cloud_cell"),
  );
/** 下云那一读的**整条 URL**（`c.path` 是剥掉查询的那一半，判"查询串里有没有 `deleted=is.false`"必须看 url） */
const getCalls = (kind: CloudCellKind) =>
  fake.calls.filter((c) => c.method === "GET" && c.url.includes("/rest/v1/cloud_data") && c.url.includes(`kind=eq.${kind}`));
const rowsOf = (kind: CloudCellKind) => fake.dataRows().filter((r) => r.kind === kind);
/** 那一格真正送出去的正文（不是假云造出来的返回值） */
/**
 * 那一格真正送出去的正文（RPC 的参数包成旧判据习惯的形状，断言不用逐条改）：
 * `p_kind/p_key/p_json/p_updated_at` → `kind/key/json/updated_at`。
 * 刻意**不含** `arrived_at`（那一列本来就不该由客户端送）。
 */
const body = () => {
  const raw = JSON.parse(posts().at(-1)?.body ?? "{}") as {
    p_kind?: string;
    p_key?: string;
    p_json?: { v?: number; items: Record<string, unknown>[] };
    p_updated_at?: string;
  };
  return {
    kind: raw.p_kind,
    key: raw.p_key,
    json: raw.p_json as { v: number; items: Record<string, unknown>[] },
    updated_at: raw.p_updated_at,
  };
};
const localNotes = () => getUserDB().notes.toArray();
const localSummaries = () => getUserDB().summaries.toArray();

async function seedNovel(novelId: string, title: string, chapterCount: number, contentHash?: string) {
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    id: `${novelId}-ch${i}`, novelId, index: i, title: `第${i + 1}章`, content: `正文${i}`, startOffset: 0, endOffset: 3,
  }));
  await saveNovel({
    id: novelId, title, fileName: `${title}.txt`, fileFormat: "txt",
    totalChars: 100, createdAt: NOW, updatedAt: NOW, chapters,
  } as never);
  if (contentHash) await setNovelContentHash(novelId, contentHash);
}

function note(novelId: string, id: string, chapterIndex: number, updatedAt: number, content = `笔记${id}`) {
  return {
    id, novelId, chapterId: `${novelId}-ch${chapterIndex}`, chapterTitle: `第${chapterIndex + 1}章`,
    content, source: "user" as const, sourceLabel: "读者", createdAt: updatedAt, updatedAt,
  };
}

function summary(novelId: string, id: string, chapterIndex: number, updatedAt: number, content = `摘要${id}`) {
  return {
    id, novelId, chapterId: `${novelId}-ch${chapterIndex}`, chapterTitle: `第${chapterIndex + 1}章`,
    content, tokensUsed: 42, createdAt: updatedAt, updatedAt, type: "chapter" as const,
  };
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  await getUserDB().notes.clear();
  await getUserDB().summaries.clear();
  clearCellSchedule();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 C1｜两道闸与没指纹：一发都不许出去（⑩／㉞／㉜）", () => {
  it("开关关着＝零请求，落点 skipped(off)", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await saveCloudConfig({ ...cfg, enabled: false });
    expect(await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "off" });
    expect(fake.calls).toHaveLength(0);
  });

  it("没登录＝零网络请求，但这一叠要挂账（signed_out），登录后自动补", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await clearCloudSession();
    expect(await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "failed", reason: "not_signed_in" });
    expect(fake.calls).toHaveLength(0);
    expect(loadUnsent()).toContainEqual({ kind: "notes", key: HASH, reason: "signed_out" });
  });

  it("这一本没指纹＝不发（拿本机 novelId 顶上去会把笔记挂到别本书上）", async () => {
    await seedNovel("N1", "一本", 5);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    expect(await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "no_hash" });
    // 判的是**数据出口**零发。这一臂传的 `now` 比会话到期时刻更晚，auth 层会自己续一发 `POST /auth/v1/token`
    // （量到的就是那一发），它不是往表里写东西；关着／没登录那两臂才许判"总请求＝0"，那两道闸在建会话之前就短路
    expect(dataCalls()).toHaveLength(0);
    expect(fake.calls.every((c) => c.path.includes("/auth/v1/token"))).toBe(true);
    expect(fake.dataRows()).toEqual([]);
  });

  it("这一本这一类一格都没有＝不发（空叠不去占云上那一格）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    expect(await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW }))
      .toEqual({ status: "skipped", why: "empty" });
    expect(dataCalls()).toHaveLength(0);
  });
});

describe("判据 C2｜那一行长什么样：key 认指纹、条目只带索引、那一列不送（㉜／②）", () => {
  it("key＝content_hash，条目里没有 chapterId 也没有 novelId", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 2, NOW) as never);
    const out = await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out.status).toBe("pushed");
    expect(posts()).toHaveLength(1);
    // B 口径：写只走 RPC，不许再有直写 cloud_data 的 POST
    expect(fake.calls.filter((c) => c.method === "POST" && c.path.includes("/rest/v1/cloud_data"))).toHaveLength(0);
    const sent = body();
    expect(sent.kind).toBe("notes");
    expect(sent.key).toBe(HASH);
    expect(sent.json.v).toBe(1);
    expect(sent.json.items).toHaveLength(1);
    const item = sent.json.items[0];
    expect(item.chapterIndex).toBe(2);
    expect(item.chapterTitle).toBe("第3章");
    // 本机会变的两个 UUID 一个字都不许出现在那一发里
    expect(JSON.stringify(sent.json)).not.toContain("N1-ch2");
    expect("chapterId" in item).toBe(false);
    expect("novelId" in item).toBe(false);
  });

  it("②：`arrived_at` 不在送出去的正文里，`updated_at` 是设备那一把", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveSummary(summary("N1", "s1", 0, NOW) as never);
    await pushNovelCell("N1", "summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    const sent = body();
    expect("arrived_at" in sent).toBe(false);
    // 上面那个 `body()` 是自己重建的四列——真加一列它也看不见。这里直接读原始 JSON 的键。
    const raw = JSON.parse(posts().at(-1)?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(["p_json", "p_key", "p_kind", "p_updated_at"]);
    expect(sent.updated_at).toBe(new Date(NOW).toISOString());
  });

  it("全书那条（本机挂在 `__book__`）送出的是 `chapterIndex: null`，不许猜一个 0 把它推到第一章上", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote({ ...note("N1", "b1", 0, NOW), chapterId: "__book__", chapterTitle: "全书笔记" } as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(body().json.items[0]).toMatchObject({ id: "b1", chapterIndex: null, chapterTitle: "全书笔记" });
  });

  it("㉝③：本机软删的那一条要带着 `deleted` 一起进那一叠（不带＝另一台会把删掉的笔记推回来复活）", async () => {    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "keep", 1, NOW) as never);
    await saveNote(note("N1", "gone", 2, NOW - 1000) as never);
    await deleteNote("gone");
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    const items = body().json.items;
    expect(items).toHaveLength(2);
    const tomb = items.find((i) => i.id === "gone");
    expect(typeof tomb?.deleted).toBe("number");
    expect(items.find((i) => i.id === "keep")?.deleted).toBeUndefined();
  });

  it("同一叠第二发不发（内容没变就别白上公网），改一个字之后才发第二发", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("unchanged");
    expect(posts()).toHaveLength(1);
    await saveNote(note("N1", "n2", 3, NOW + 1) as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW + 1 })).status).toBe("pushed");
    expect(posts()).toHaveLength(2);
  });
});

describe("判据 C3｜下云逐条比两把戳：赢家落进本机，云上那条不许丢（㉛／㉜）", () => {
  /**
   * 云上摆一整叠（走假云的 `putData`，绕开发射），落地判据只看本机库里那一行。
   * `v: 1` 与 `pushNovelCell` 真发出去的那一发一致（R2-3 之后读的一侧认这一枚，缺了当"不是我们写的"）。
   */
  async function seedCloudNotes(items: Record<string, unknown>[], arrivedAt: string, updatedAt: string) {
    fake.putData({ kind: "notes", key: HASH, json: { v: 1, items }, updated_at: updatedAt, arrived_at: arrivedAt });
  }

  it("本机没有那条 → 落进来，`chapterId` 由索引换回本机那一章，且**不刷新设备戳**", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await seedCloudNotes([{ id: "c1", chapterIndex: 2, chapterTitle: "第3章", content: "云端那条", source: "user", sourceLabel: "读者", createdAt: NOW - 5000, updatedAt: NOW - 5000 }], ARRIVED_OK, new Date(NOW - 5000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.status).toBe("done");
    expect(s.added).toBe(1);
    const landed = (await localNotes()).find((n) => n.id === "c1");
    expect(landed?.chapterId).toBe("N1-ch2");
    expect(landed?.content).toBe("云端那条");
    // 刷新成"现在"＝把云端刚拿下来的旧值当成本机最新，下一发推回去会盖掉另一台的新值
    expect(landed?.updatedAt).toBe(NOW - 5000);
  });

  it("本机那条更新 → 云端盖不动（kept），正文一个字没改", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "c1", 1, NOW, "本机写的更新的一条") as never);
    await seedCloudNotes([{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "云端旧的一条", source: "user", sourceLabel: "读者", createdAt: NOW - 9000, updatedAt: NOW - 9000 }], ARRIVED_OK, new Date(NOW - 9000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.kept).toBe(1);
    expect(s.added).toBe(0);
    const mine = (await localNotes()).find((n) => n.id === "c1");
    expect(mine?.content).toBe("本机写的更新的一条");
  });

  it("㉝③：云上那条带墓碑 → 本机这一条跟着软删（删掉的笔记不复活，正向那一臂）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "c1", 1, NOW - 8000) as never);
    await seedCloudNotes([{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "被删掉的那条", source: "user", sourceLabel: "读者", createdAt: NOW - 8000, updatedAt: NOW - 2000, deleted: NOW - 2000 }], ARRIVED_OK, new Date(NOW - 2000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.deleted).toBe(1);
    expect(s.applied).toBe(1);
    const mine = (await localNotes()).find((n) => n.id === "c1");
    expect(mine?.deleted).toBe(NOW - 2000);
    // 行没被物理删掉：软删是"翻那一格"，不是把那条抹掉（㉝③）
    expect(mine).toBeTruthy();
  });

  it("对照臂：本机那条是墓碑、云上那条还活着但**云上更旧** → 本机不许复活，一条都不动", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote({ ...note("N1", "c1", 1, NOW, "我在这台删掉的"), deleted: NOW } as never);
    await seedCloudNotes([{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "另一台还没同步的旧正文", source: "user", sourceLabel: "读者", createdAt: NOW - 9000, updatedAt: NOW - 9000 }], ARRIVED_OK, new Date(NOW - 9000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.kept).toBe(1);
    expect(s.deleted).toBe(0);
    const mine = (await localNotes()).find((n) => n.id === "c1");
    expect(mine?.deleted).toBe(NOW);
  });

  it("㉛：条目那把设备钟与云端到达时刻差过 24 小时 → 改用云端那把算赢家", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    // 本机这条" updatedAt 很新"，但那把钟比云端收到的时刻早了两天以上 → 不可信，云端赢
    await saveNote(note("N1", "c1", 1, NOW - 3 * CLOUD_CLOCK_ABSURD_MS, "旧钟写的一条") as never);
    const arrived = NOW + CLOUD_CLOCK_ABSURD_MS;
    await seedCloudNotes([{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "云端那条", source: "user", sourceLabel: "读者", createdAt: NOW - 1000, updatedAt: NOW - 3 * CLOUD_CLOCK_ABSURD_MS }], new Date(arrived).toISOString(), new Date(NOW - 3 * CLOUD_CLOCK_ABSURD_MS).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.absurd).toBe(1);
    expect(s.applied).toBe(1);
    expect((await localNotes()).find((n) => n.id === "c1")?.content).toBe("云端那条");
  });

  /**
   * A10（2026-10-21 批次二）：**可信窗之内**那一档从来没钉过（旧臂只有差过 24 小时的）。
   * 现状是"钟快那台赢"：另一台快了 2 小时（还在窗内，㉛ 说这把钟还算话），本机这一刻刚改的那一条
   * 就被判成旧的、被覆盖。这一条按现状钉住，不是承认它对——要不要把窗收窄是口径问题，要制作人拍；
   * 拍了改的那一半要连这条与 `cloud-progress.test.ts` P4 那两条表征臂一起改。
   */
  it("【表征·钉现状】对面那台钟快 2 小时（窗内）⇒ 它算新，本机这一刻的编辑被盖掉", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "c1", 1, NOW, "本机这一刻刚改的一条") as never);
    const fast = NOW + 2 * 3_600_000;
    await seedCloudNotes(
      [{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "钟快那台写的一条", source: "user", sourceLabel: "读者", createdAt: NOW - 9000, updatedAt: fast }],
      ARRIVED_OK, new Date(fast).toISOString(),
    );

    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });

    expect(s.absurd, "差 2 小时在 24 小时窗内，这一行不许被算成离谱钟").toBe(0);
    expect(s.applied).toBe(1);
    expect((await localNotes()).find((n) => n.id === "c1")?.content, "现状：钟快那台赢（改口径要连这条一起改）").toBe("钟快那台写的一条");
  });

  it("索引在本机对不上（换过文件）→ 照样落进来，落成'这本书的笔记但没有章'，并数进 unmapped", async () => {
    await seedNovel("N1", "一本", 2, HASH);
    await seedCloudNotes([{ id: "c9", chapterIndex: 40, chapterTitle: "第41章", content: "另一台的第41章笔记", source: "user", sourceLabel: "读者", createdAt: NOW - 1000, updatedAt: NOW - 1000 }], ARRIVED_OK, new Date(NOW - 1000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(1);
    expect(s.unmapped).toBe(1);
    const landed = (await localNotes()).find((n) => n.id === "c9");
    expect(landed?.chapterId).toBe("");
    expect(landed?.novelId).toBe("N1");
    expect(landed?.content).toBe("另一台的第41章笔记");
  });

  it("指纹对不上任何一本 → 一格都不许动（不许把笔记并到别本书上）", async () => {
    await seedNovel("N1", "一本", 5, "hash-OTHER");
    await seedCloudNotes([{ id: "c1", chapterIndex: 0, chapterTitle: "第1章", content: "别人的", createdAt: NOW, updatedAt: NOW }], ARRIVED_OK, new Date(NOW).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.orphan).toBe(1);
    expect(await localNotes()).toEqual([]);
  });

  it("开关关着／没登录 → 下云也是零请求（⑩ 管读腿这一侧）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveCloudConfig({ ...cfg, enabled: false });
    expect((await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW })).why).toBe("off");
    await saveCloudConfig({ ...cfg, enabled: true });
    await clearCloudSession();
    expect((await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW })).why).toBe("signed_out");
    expect(fake.calls).toHaveLength(0);
  });

  it("这一只手不许抛：本机库读不出列表要单独标成 local，不甩锅给云端（㉝③／坑 136）", async () => {
    // 打断的本机出口必须是这只手**真读的那一格**（它按 `novels.toArray()` 找指纹对得上哪本书），
    // 拿 `notes.where` 去演＝红的是我的桩打错地方（坑 137）
    const db = getUserDB() as unknown as { novels: { toArray: unknown } };
    const before = db.novels.toArray;
    db.novels.toArray = () => {
      throw new Error("IDB 炸了");
    };
    try {
      const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
      expect(s.status).toBe("failed");
      expect(s.reason).toBe("local");
    } finally {
      db.novels.toArray = before;
    }
  });

  it("㉝③：云上**整格**被本人软删 → 这一行里每一条都跟着删（不然下一次取回又把那叠发回来）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "c1", 1, NOW - 9000) as never);
    await saveNote(note("N1", "c2", 2, NOW - 9000) as never);
    fake.putData({
      kind: "notes",
      key: HASH,
      json: { v: 1, items: [{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "整格删掉的第一条", createdAt: NOW - 9000, updatedAt: NOW - 1000 }] },
      updated_at: new Date(NOW - 1000).toISOString(),
      arrived_at: new Date(NOW - 1000).toISOString(),
      deleted: true,
    });
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.deleted).toBe(1);
    expect((await localNotes()).find((n) => n.id === "c1")?.deleted).toBeTruthy();
    // 云上那一格只说了 c1：本机另一条 c2 不在那一叠里，**不许被顺手删掉**（整格软删传播的是那一行的条目）
    expect((await localNotes()).find((n) => n.id === "c2")?.deleted).toBeUndefined();
  });

  it("云上那条「全书笔记」（`chapterIndex: null`）落回 `__book__`，不是落成一个没有章的 id", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await seedCloudNotes([{ id: "b1", chapterIndex: null, chapterTitle: "全书笔记", content: "云上的全书笔记", source: "user", sourceLabel: "全书笔记", createdAt: NOW - 1000, updatedAt: NOW - 1000 }], ARRIVED_OK, new Date(NOW - 1000).toISOString());
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(1);
    // 落错格＝「全书」那一页永远看不见它（面板按 `chapterId === "__book__"` 筛，SummaryPanel.tsx:244）
    expect((await localNotes()).find((n) => n.id === "b1")?.chapterId).toBe("__book__");
    expect(s.unmapped).toBe(0);
  });

  it("云上那三条「没有章的摘要」各归各的哨兵（全书／时间线／人物关系不是一格）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    fake.putData({
      kind: "summaries",
      key: HASH,
      json: { v: 1, items: [
        { id: "g1", chapterIndex: null, chapterTitle: "全书总结", content: "云上那份全书总结", type: "global", tokensUsed: 9, createdAt: NOW - 1000, updatedAt: NOW - 1000 },
        { id: "t1", chapterIndex: null, chapterTitle: "剧情时间线", content: "云上那份时间线", type: "timeline", tokensUsed: 8, createdAt: NOW - 1000, updatedAt: NOW - 1000 },
        { id: "p1", chapterIndex: null, chapterTitle: "人物关系分析", content: "云上那份人物关系", type: "characters", tokensUsed: 7, createdAt: NOW - 1000, updatedAt: NOW - 1000 },
      ] },
      updated_at: new Date(NOW - 1000).toISOString(),
      arrived_at: ARRIVED_OK,
    });
    const s = await pullCloudCells("summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(3);
    const rows = await localSummaries();
    expect(rows.find((x) => x.id === "g1")?.chapterId).toBe("__global__");
    expect(rows.find((x) => x.id === "t1")?.chapterId).toBe("__timeline__");
    expect(rows.find((x) => x.id === "p1")?.chapterId).toBe("__characters__");
    // 哨兵只是"挂在哪一格"，界面那一栏其实按 `type` 分组（`SummaryPanel.tsx:277-279` 那三组压根不看 chapterId）
    // ⇒ 只钉哨兵不够：丢了 type 时 chapterId 照样对、判据照样绿，而「全书分析」那三张卡一张都不剩（坑 137）
    expect(rows.find((x) => x.id === "g1")?.type).toBe("global");
    expect(rows.find((x) => x.id === "t1")?.type).toBe("timeline");
    expect(rows.find((x) => x.id === "p1")?.type).toBe("characters");
  });

  it("摘要那一叠送出去要带 `type`（这一发丢了＝对面那三条在面板上无家，且回执上一个字都不报）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveSummary({
      ...summary("N1", "g1", 0, NOW), chapterId: "__global__", chapterTitle: "全书总结", type: "global",
    } as never);
    await pushNovelCell("N1", "summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(body().json.items[0]).toMatchObject({ id: "g1", chapterIndex: null, type: "global", tokensUsed: 42 });
  });

  it("下云那一发必须把软删的行也读回来（查询串里不许有 `deleted=is.false`，㉝③）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    const gets = getCalls("notes");
    // 看的是 URL 那一整串：假云记的 `path` 是剥掉查询的那一半，拿它判过滤条件＝判了个恒真（坑 135）
    expect(gets).toHaveLength(1);
    expect(gets[0]!.url).toContain("kind=eq.notes");
    expect(gets[0]!.url).not.toContain("deleted=is.false");
  });

  it("摘要那一类走同一只手，落进 `summaries` 那张表（串了表＝笔记列表里冒出一条摘要）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    fake.putData({
      kind: "summaries",
      key: HASH,
      json: { v: 1, items: [{ id: "s1", chapterIndex: 3, chapterTitle: "第4章", content: "云端那条摘要", type: "chapter", tokensUsed: 7, createdAt: NOW - 1000, updatedAt: NOW - 1000 }] },
      updated_at: new Date(NOW - 1000).toISOString(),
      arrived_at: ARRIVED_OK,
    });
    const s = await pullCloudCells("summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(s.added).toBe(1);
    const landed = (await localSummaries()).find((x) => x.id === "s1");
    expect(landed?.chapterId).toBe("N1-ch3");
    expect(landed?.content).toBe("云端那条摘要");
    expect(await localNotes()).toEqual([]);
  });
});

describe("判据 C4｜挂点那一只手：防抖、按书归类、立刻收口", () => {
  it("同一本连点两次只出去一发（防抖），而换到另一本时上一本那一发照样落", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await seedNovel("N2", "二本", 5, "hash-B");
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await saveNote(note("N2", "n2", 1, NOW) as never);
    // 真定时器＋小延迟（一期 P3 同一形状）：假定时器会把 fake-indexeddb 自己那发 `setTimeout` 一起冻住
    // （实测：整条链停在第一个 Dexie await 上，判据看起来"过"了其实是链路压根没跑完＝没证，坑 140）
    scheduleCellPush("N1", "notes", 5, { cloudFetch: fake.fetchImpl });
    scheduleCellPush("N1", "notes", 5, { cloudFetch: fake.fetchImpl });
    scheduleCellPush("N2", "notes", 5, { cloudFetch: fake.fetchImpl });
    expect(fake.calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(posts()).toHaveLength(2);
    expect(rowsOf("notes").map((r) => r.key).sort()).toEqual(["hash-A", "hash-B"]);
  });

  it("摘掉发射手那一支判据不许把闸也摘掉（开关关着时挂点同样零发）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await saveCloudConfig({ ...cfg, enabled: false });
    scheduleCellPush("N1", "notes", 5, { cloudFetch: fake.fetchImpl });
    await new Promise((r) => setTimeout(r, 120));
    // 这一臂要有牙：闸被摘掉就得看见 `getLiveSession` 那一发续期出去，而不是因为链路没跑完而空过
    expect(fake.calls).toHaveLength(0);
  });
});

describe("判据 C5｜云端水位：推过去／取回来要盖那一枚戳（GC 靠它决定墓碑能不能物理抹，㉝③）", () => {
  it("推成功＝水位盖到「那一叠里最新的一条」，不是盖成「现在」", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW - 5000) as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    // 盖成 `NOW`（现在）会把"这条删除还没上云"判成"已经上云"，GC 就会把墓碑抹掉 → 笔记复活
    expect(cloudCellMarkOf("notes", "N1")).toBe(NOW - 5000);
  });

  it("没发出去的那几支（关着／没登录／没指纹／空叠）一律不盖戳", async () => {
    await seedNovel("N1", "一本", 5);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cloudCellMarkOf("notes", "N1")).toBeUndefined();
  });

  it("取回来也盖：云上那一格装到哪儿，本机就知道哪儿（不然更老的墓碑永远抹不掉）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    fake.putData({
      kind: "notes",
      key: HASH,
      json: { v: 1, items: [{ id: "c1", chapterIndex: 1, chapterTitle: "第2章", content: "云端那条", createdAt: NOW - 4000, updatedAt: NOW - 4000, deleted: NOW - 2000 }] },
      updated_at: new Date(NOW - 2000).toISOString(),
      arrived_at: ARRIVED_OK,
    });
    await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cloudCellMarkOf("notes", "N1")).toBe(NOW - 2000);
  });

  it("两本各盖各的：推 A 不动 B 的水位（并成一枚会让 B 的墓碑被误判成「已上云」）", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await seedNovel("N2", "二本", 5, "hash-B");
    await saveNote(note("N1", "n1", 1, NOW) as never);
    await saveNote(note("N2", "n2", 1, NOW - 7000) as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cloudCellMarkOf("notes", "N1")).toBe(NOW);
    expect(cloudCellMarkOf("notes", "N2")).toBeUndefined();
  });
});

/**
 * 判据 C6｜口径丁（制作人 2026-10-10「就按丁的方案推进」）：**先核章名，核不上再按章名找唯一命中**。
 *
 * 治的是**两台代码版本不同导致的整叠平移**：分章规则一改（比如新版把「引子」单算一章），
 * 云上那句「第几章」回到另一台就整体错一位。旧形状只看索引 ⇒ 索引还在范围内就**静默挂到别一章**，
 * 一句错都不报（比"对不上"更坏）。现在两把锚都用：索引对得上且章名逐字符相同才认；
 * 否则只有**全库唯一命中**那一章才自动挂，命中 0 或 ≥2 一律不挂、进 `unmapped`、由界面上的卡兜住。
 */
describe("判据 C6｜先核章名，对不上再按章名唯一命中（口径丁）", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  /** 章名由台架指定（`seedNovel` 只会造「第N章」，造不出"引子＋第一章＋第二章"那种会平移的形状） */
  async function seedBook(novelId: string, titles: string[], contentHash: string = HASH) {
    await saveNovel({
      id: novelId, title: "一本", fileName: "一本.txt", fileFormat: "txt",
      totalChars: 100, createdAt: NOW, updatedAt: NOW, contentHash,
      chapters: titles.map((t, i) => ({
        id: `${novelId}-ch${i}`, novelId, index: i, title: t, content: `正文${i}`, startOffset: 0, endOffset: 3,
      })),
    } as never);
  }
  // `v: 1` 同 `pushNovelCell` 真发出去的那一发（R2-3 之后读的一侧认这一枚）
  const putCell = (kind: CloudCellKind, items: Record<string, unknown>[]) =>
    fake.putData({ kind, key: HASH, json: { v: 1, items }, updated_at: iso(NOW - 1000), arrived_at: ARRIVED_OK });
  /** 云上那条笔记：`chapterIndex` 是**那台**的索引，`chapterTitle` 是那一章在那台叫什么 */
  const item = (over: Record<string, unknown>) => ({
    id: "c1", chapterIndex: 1, chapterTitle: "第一章", content: "云端那条",
    source: "user", sourceLabel: "读者", createdAt: NOW - 1000, updatedAt: NOW - 1000, ...over,
  });

  it("对照臂：索引与章名都对得上 ⇒ 就挂那一章，`relocated` 与 `unmapped` 都是 0（核对不许把好数据打死）", async () => {
    await seedBook("N1", ["引子", "第一章", "第二章"]);
    putCell("notes", [item({})]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "c1")?.chapterId).toBe("N1-ch1");
    expect(s.relocated).toBe(0);
    expect(s.unmapped).toBe(0);
  });

  it("整叠平移（那台少一章：它说「第二章」是 ch1，而这台的 ch1 是「第一章」）⇒ 按章名挂回第二章，不许静默挂错", async () => {
    await seedBook("N1", ["引子", "第一章", "第二章"]);
    putCell("notes", [item({ id: "c2", chapterIndex: 1, chapterTitle: "第二章" })]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    const landed = (await localNotes()).find((n) => n.id === "c2");
    expect(landed?.chapterId).toBe("N1-ch2");
    expect(s.relocated).toBe(1);
    expect(s.unmapped).toBe(0);
  });

  it("索引在这台越界、但章名全库唯一命中 ⇒ 自动挂上（旧形状这一格是 `unmapped`，人得自己重生成）", async () => {
    await seedBook("N1", ["第一章", "第二章"]);
    putCell("notes", [item({ chapterIndex: 40, chapterTitle: "第二章" })]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "c1")?.chapterId).toBe("N1-ch1");
    expect(s.relocated).toBe(1);
  });

  it("章名在这台有两章同名 ⇒ 不猜（宁可进卡，也不静默挂错一章）", async () => {
    await seedBook("N1", ["第一章", "第一章", "第二章"]);
    putCell("notes", [item({ chapterIndex: 9, chapterTitle: "第一章" })]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "c1")?.chapterId).toBe("");
    expect(s.unmapped).toBe(1);
    expect(s.relocated).toBe(0);
  });

  it("章名在这台一个字都没有（那台被改过标题／本机少一章）⇒ 落成没有章的一条并数进 `unmapped`", async () => {
    await seedBook("N1", ["第一章", "第二章"]);
    putCell("notes", [item({ chapterIndex: 40, chapterTitle: "第四十一章 雪夜" })]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "c1")?.chapterId).toBe("");
    expect(s.unmapped).toBe(1);
  });

  it("云上那条没带章名 ⇒ 索引是唯一可用的锚，照旧按索引挂（不许因为核不到名字就把它判成悬空）", async () => {
    await seedBook("N1", ["第一章", "第二章"]);
    putCell("notes", [item({ chapterIndex: 1, chapterTitle: "" })]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "c1")?.chapterId).toBe("N1-ch1");
    expect(s.unmapped).toBe(0);
  });

  it("摘要那一类走同一只手：平移过的那条摘要按章名挂回它自己的那一章", async () => {
    await seedBook("N1", ["引子", "第一章", "第二章"]);
    putCell("summaries", [{
      id: "s1", chapterIndex: 1, chapterTitle: "第二章", content: "云端那段摘要",
      createdAt: NOW - 1000, updatedAt: NOW - 1000, type: "chapter", tokensUsed: 7,
    }]);
    const s = await pullCloudCells("summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    const landed = (await localSummaries()).find((x) => x.id === "s1");
    expect(landed?.chapterId).toBe("N1-ch2");
    expect(landed?.type).toBe("chapter");
    expect(s.relocated).toBe(1);
  });

  it("回执要说清「按章名挪过去几条」，也要照旧说「对不上几条」", async () => {
    // 这台多一章「引子」⇒ 那台的 ch1（第二章）在这台是 ch2，那一发走 `relocated`；另一发压根没有 ⇒ 走 `unmapped`
    await seedBook("N1", ["引子", "第一章", "第二章"]);
    putCell("notes", [
      item({ id: "ok", chapterIndex: 1, chapterTitle: "第二章" }),
      item({ id: "gone", chapterIndex: 30, chapterTitle: "第三十一章 不存在" }),
    ]);
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    const text = cellPullText("notes", s);
    expect(text).toContain("1 条按章节标题对到了这台的对应章节");
    expect(text).toContain("1 条没有匹配到章节（在「全部笔记」里能读到）");
  });

  it("悬空那一条：笔记说的是「全部笔记」、摘要说的是「全书分析」——两类出口不同，不许共用一句", async () => {
    await seedBook("N1", ["第一章"]);
    putCell("summaries", [{
      id: "s9", chapterIndex: 30, chapterTitle: "第三十一章 不存在", content: "悬空那条",
      createdAt: NOW - 1000, updatedAt: NOW - 1000, type: "chapter", tokensUsed: 7,
    }]);
    const s = await pullCloudCells("summaries", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(cellPullText("summaries", s)).toContain("在「全书分析」底下能读到");
    expect(s.unmapped).toBe(1);
  });
});

/**
 * 判据 C6｜坏载荷与不认识的 `v` 都不许动本机（第二轮代码审查 R2-3）。
 *
 * 文件头第 2 句写着「`v` 是给以后改形状留的钩子：读的时候不认识的值一律当'这格不是我们写的'」，
 * 而三期那一层真做了（`stack.ts` 的 `stackOf`：`raw.v !== 1 → null` ＋ `updatedAt` 必须正整数）。
 * `cell.ts` 的 `itemsOf` 原先**不看 `v`**，也只用一句类型断言（`i is CellItem`，不做任何转换）
 * 把条目收下——于是「只有 id、没有 updatedAt / content」的那一条会在合并循环里
 * `undefined <= local.updatedAt` 落成 false ⇒ 走进覆盖支，把本机那条的正文与时刻写成 `undefined`。
 *
 * 可达性如实记：只有**第三方写入**（未来版本换形状 / 管理页 / 手工 REST）造得出这种条目——
 * 我们自己这一侧 `toItem()` 一定写数值 `updatedAt`。所以这是"第三份副本脏了会反噬本机"的防守缺口。
 */
describe("判据 C6｜坏载荷与不认识的 v：一个字都不许动本机（R2-3）", () => {
  it("云上那条缺 `updatedAt`／`content`（形状不全）⇒ 本机这一条一个字都不许改", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW, "本机写的正文") as never);
    // 只有 id：没有 updatedAt、没有 content（第三方写入才造得出来）
    fake.putData({ kind: "notes", key: HASH, json: { v: 1, items: [{ id: "n1" }] }, updated_at: new Date(NOW + 5000).toISOString(), arrived_at: ARRIVED_OK });
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    const mine = (await localNotes()).find((n) => n.id === "n1");
    expect(mine?.content, "缺 updatedAt 的那条把本机正文覆盖掉了").toBe("本机写的正文");
    expect(mine?.updatedAt).toBe(NOW);
    expect(s.kept).toBe(1);
  });

  it("`v` 不是 1（不是这一层写的形状）⇒ 那一格当没有，一个字都不动", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW, "本机写的正文") as never);
    fake.putData({
      kind: "notes", key: HASH,
      json: { v: 2, items: [{ id: "n1", chapterIndex: 1, chapterTitle: "第2章", content: "别的东西", createdAt: NOW, updatedAt: NOW + 5000 }] },
      updated_at: new Date(NOW + 5000).toISOString(), arrived_at: ARRIVED_OK,
    });
    const s = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect((await localNotes()).find((n) => n.id === "n1")?.content, "不认识的 v 被当成了 v1 合并").toBe("本机写的正文");
    expect(s.orphan, "形状不认识该数进 orphan（与「这本书找不到」同一支）").toBe(1);
  });
});

/**
 * 判据 C7｜两设备往返（同一账号两台，云上共用那一格）。**第二轮代码审查之后补的**：
 * 原来这一族的判据全是单侧的（只判"推出去什么"或"拉回来怎么合"），两台的整圈没人走过。
 *
 * 两台的形状在假云上这样模拟：同一本同一格（`key`＝内容指纹），"换台"＝把本机那两份表清空
 * 再走另一侧的手（真相在云上那一格，这正是"云端是第三份副本"要防的那件事）。
 */
describe("判据 C7｜两设备往返：A 推 → B 拉 → B 加自己那条再推 → A 拉", () => {
  it("一圈回来两条都在：谁都别把对面的条目吞掉", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    // A：写下 n1 并推出去
    await saveNote(note("N1", "n1", 1, NOW - 3000, "A 写的那条") as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");

    // ── 换到 B 那台：本机是空的，拉一次该拿到 A 那条 ──
    await getUserDB().notes.clear();
    const pullB = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(pullB.added).toBe(1);
    const onB = await localNotes();
    expect(onB.map((n) => n.id)).toEqual(["n1"]);
    expect(onB[0].updatedAt, "取回不许把 A 那台写的戳刷成本机的现在（刷了下一发推回去会盖掉对面）").toBe(NOW - 3000);

    // B 自己再加一条，连着 A 那条**整叠**推上去
    await saveNote(note("N1", "n2", 2, NOW - 1000, "B 写的那条") as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    const cell = rowsOf("notes")[0].json as { items: { id: string }[] };
    expect(cell.items.map((i) => i.id).sort(), "B 推上去的是它本机那一整叠（含从 A 拉来的那条）").toEqual(["n1", "n2"]);

    // ── 换回 A 那台再拉：两条都要在 ──
    await getUserDB().notes.clear();
    const pullA = await pullCloudCells("notes", { cloudFetch: fake.fetchImpl, now: NOW + 1000 });
    expect(pullA.added).toBe(2);
    expect((await localNotes()).map((n) => n.id).sort()).toEqual(["n1", "n2"]);
  });

  /**
   * 服务端原子合并（2026-10-21 B 口径）：B 没先拉、本机只有自己那条时，
   * 整叠交给 merge_cloud_cell，服务端按 id＋updatedAt 合并，A 刚推上去的 n1 不会被吞。
   * 旧行为（整叠后写覆盖）的代价原先钉在这条里；换成 RPC 后仍要钉住“两条都在”。
   */
  it("B 没拉就推 ⇒ 服务端合并，云上两条都在", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW - 3000, "A 写的那条") as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });

    await getUserDB().notes.clear(); // B 那台：没拉过，本机只有自己那条
    await saveNote(note("N1", "n2", 2, NOW - 1000, "B 写的那条") as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");

    const cell = rowsOf("notes")[0].json as { items: { id: string }[] };
    expect(cell.items.map((i) => i.id).sort(), "写前读云＋按 id 合并 ⇒ 两条都在").toEqual(["n1", "n2"]);
  });

  it("同 id 冲突仍按 updatedAt：本机新者赢，云上新者不被旧本机盖掉", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    // 云上同 id 更新 ⇒ 本机旧的那条不许盖回去
    fake.putData({
      kind: "notes", key: HASH,
      json: { v: 1, items: [{ id: "n1", chapterIndex: 1, chapterTitle: "第2章", content: "云上新", createdAt: NOW - 10000, updatedAt: NOW }] },
      updated_at: new Date(NOW).toISOString(),
    });
    await saveNote(note("N1", "n1", 1, NOW - 5000, "本机旧") as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW + 1000 });
    let cell = rowsOf("notes")[0].json as { items: Array<{ id: string; content: string }> };
    expect(cell.items.find((i) => i.id === "n1")?.content, "云上新版本被本机旧版本盖掉了").toBe("云上新");

    // 本机同 id 更新 ⇒ 应该盖过云上旧的
    fake.putData({
      kind: "notes", key: HASH,
      json: { v: 1, items: [{ id: "n1", chapterIndex: 1, chapterTitle: "第2章", content: "云上旧", createdAt: NOW - 10000, updatedAt: NOW }] },
      updated_at: new Date(NOW).toISOString(),
    });
    await saveNote(note("N1", "n1", 1, NOW + 5000, "本机新") as never);
    await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW + 6000 });
    cell = rowsOf("notes")[0].json as { items: Array<{ id: string; content: string }> };
    expect(cell.items.find((i) => i.id === "n1")?.content).toBe("本机新");
  });

  it("对面那枚 >24h 的未来戳被合并腿钳掉：本机后来的编辑能赢，那一格不再被毒死", async () => {
    // 2026-10-21 制作人拍「甲」：§5b 与 §5c 用同一把尺。不钳的形状是——那一格谁也改不动
    // （推上去永远比不过 2099，客户端却报"已同步"），而下一趟取回按到达时刻判定"云上更新"，
    // 会把本机这条直接盖掉＝静默丢数据。这里用真表尺（Date.now），因为钳的目标就是"本次到达时刻"。
    await seedNovel("N1", "一本", 5, HASH);
    const real = Date.now();
    const absurd = real + 30 * 24 * 3600_000;
    fake.putData({
      kind: "notes", key: HASH,
      json: { v: 1, items: [{ id: "n1", chapterIndex: 1, chapterTitle: "第2章", content: "对面钟快了那条", createdAt: real - 10000, updatedAt: absurd }] },
      updated_at: new Date(absurd).toISOString(),
    });
    await saveNote(note("N1", "n1", 1, real + 10_000, "本机这条") as never);
    expect((await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: real + 11_000 })).status).toBe("pushed");

    const row = rowsOf("notes")[0];
    const cell = row.json as { items: Array<{ id: string; content: string; updatedAt: number }> };
    expect(cell.items.find((i) => i.id === "n1")?.content, "未来戳没被钳掉：本机这条永远推不上去").toBe("本机这条");
    expect(cell.items.find((i) => i.id === "n1")!.updatedAt, "云上存的还是那枚 2099 那类戳 ⇒ 下一趟取回又会盖人").toBeLessThan(
      real + 24 * 3600_000,
    );
    expect(Date.parse(String(row.updated_at)), "行上那把未来戳还留着").toBeLessThan(real + 24 * 3600_000);
  });

  it("B 口径：云端还是老库（没有 merge_cloud_cell）⇒ failed(rpc_missing)、零落库、挂账，文案点明重跑 SQL", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    fake.setOptions({ mergeRpcMissing: true });

    const out = await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toEqual({ status: "failed", reason: "rpc_missing" });
    expect(rowsOf("notes"), "缺函数时不许偷偷退回旧的整叠写").toHaveLength(0);
    expect(fake.calls.filter((c) => c.method === "POST" && c.path.includes("/rest/v1/cloud_data"))).toHaveLength(0);
    expect(loadUnsent()).toContainEqual({ kind: "notes", key: HASH, reason: "rpc_missing" });
    expect(CLOUD_ERROR_TEXT.rpc_missing).toContain("重新运行");
  });

  it("云上那一格形状不认识 ⇒ RPC 拒绝、本机不盲写、挂账", async () => {
    await seedNovel("N1", "一本", 5, HASH);
    await saveNote(note("N1", "n1", 1, NOW) as never);
    fake.putData({
      kind: "notes",
      key: HASH,
      json: { v: 2, items: [] },
      updated_at: new Date(NOW).toISOString(),
    });
    const before = JSON.stringify(rowsOf("notes"));

    const out = await pushNovelCell("N1", "notes", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toEqual({ status: "failed", reason: "server" });
    expect(JSON.stringify(rowsOf("notes"))).toBe(before);
    expect(loadUnsent()).toContainEqual({ kind: "notes", key: HASH, reason: "server" });
  });

  it("两发 RPC 写同一格（未拉过的两台）：服务端合并后两边条目都在", async () => {
    const item = (id: string, ms: number) => ({
      id, chapterIndex: null, chapterTitle: "", content: id, createdAt: ms, updatedAt: ms,
    });
    await Promise.all([
      mergeCloudCell(
        cfg,
        session,
        { kind: "notes", key: "hash-RACE", json: { v: 1, items: [item("a", NOW)] }, updated_at: new Date(NOW).toISOString() },
        { cloudFetch: fake.fetchImpl },
      ),
      mergeCloudCell(
        cfg,
        session,
        { kind: "notes", key: "hash-RACE", json: { v: 1, items: [item("b", NOW + 1)] }, updated_at: new Date(NOW + 1).toISOString() },
        { cloudFetch: fake.fetchImpl },
      ),
    ]);
    const row = fake.dataRows().find((r) => r.key === "hash-RACE");
    const items = (row?.json as { items: Array<{ id: string }> } | undefined)?.items ?? [];
    expect(items.map((i) => i.id).sort()).toEqual(["a", "b"]);
  });
});
