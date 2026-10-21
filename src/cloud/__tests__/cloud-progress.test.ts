/**
 * 一期＝进度上云／下云的编排判据（文档 §34 的口径 ①／②／㉛／㉜ 落到客户端这一侧）。
 *
 * 三格最容易写错、也最容易被自己判成假绿的，这里各有一支能红的臂：
 * 1. **`key` 只能用 `content_hash`**。本机的 `novelId` 与 `chapterId` 都是导入那一刻现造的 UUID
 *    （`parsers/utils.ts:17-38`），换一台设备／重导一次就变——拿它们当键，两台的进度会互相看不见，
 *    更糟的是会把别人（自己另一台）的旧位置并到这本书上。所以红要站在"发出去的那一发里有什么"上判。
 * 2. **㉛ 那把钟**：一行自己的两把戳相差超过 24 小时＝那把设备钟不可信，这一格改用云端到达时刻。
 *    两个方向各一支臂，另一臂必须绿，否则这条判据没牙（拿"永远赢"的一侧判＝恒真）。
 * 3. **合并之后不许刷新设备戳**。刷新了会把云端刚拿下来的旧值当成本机最新，再推回去盖掉另一台的新值。
 */
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
import { createFakeCloud } from "../fake-cloud";
import { CLOUD_PROGRESS_KIND, type CloudConfig, type CloudSession } from "../client";
import { saveCloudConfig, signInCloud, saveCloudSession } from "../auth";
import { loadUnsent } from "../unsent";
import { useNovelStore } from "@/stores/novel-store";
import {
  CLOUD_CLOCK_ABSURD_MS,
  decideProgressMerge,
  effectiveProgressTime,
  pullCloudProgress,
  pushNovelProgress,
  scheduleProgressPush,
  clearProgressSchedule,
} from "../progress";

const USER = "progress-user";
const NOW = Date.parse("2026-10-09T10:00:00.000Z");
const DEVICE_ISO = "2026-10-09T09:59:00.000Z";

let fake: ReturnType<typeof createFakeCloud>;
let cfg: CloudConfig;
let session: CloudSession;

const cloudRows = () => fake.dataRows();
const posts = () => fake.calls.filter((c) => c.method === "POST" && (c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer")));

/** 本机有一本：`contentHash` 由写腿那一格落进库（第 3 步） */
async function seedNovel(novelId: string, title: string, chapterCount: number, contentHash?: string) {
  const chapters = Array.from({ length: chapterCount }, (_, i) => ({
    id: `${novelId}-ch${i}`,
    novelId,
    index: i,
    title: `第${i + 1}章`,
    content: `正文${i}`,
    startOffset: 0,
    endOffset: 3,
  }));
  await saveNovel({
    id: novelId, title, fileName: `${title}.txt`, fileFormat: "txt",
    totalChars: 100, createdAt: NOW, updatedAt: NOW, chapters,
  } as never);
  if (contentHash) await setNovelContentHash(novelId, contentHash);
}

function localPos(novelId: string, chapterIndex: number, updatedAt: number) {
  useNovelStore.getState().saveReadingPosition(novelId, `${novelId}-ch${chapterIndex}`, chapterIndex, 100 + chapterIndex, 7);
  // `saveReadingPosition` 自己盖 `Date.now()`；测试里要的是可控的时刻，直接改写那一格
  const positions = { ...useNovelStore.getState().readingPositions };
  positions[novelId] = { ...positions[novelId]!, updatedAt };
  useNovelStore.setState({ readingPositions: positions });
  localStorage.setItem(`novel-reader-positions:${USER}`, JSON.stringify(positions));
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  useNovelStore.setState({ readingPositions: {}, currentNovel: null });
  clearProgressSchedule();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, "reader@example.org", "hunter2-hunter2", { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 P1｜两道闸：开关关着／没登录，一发都不许出去", () => {
  it("开关关着＝零请求，落点说 skipped(off)", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    await saveCloudConfig({ ...cfg, enabled: false });
    const outcome = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "skipped", why: "off" });
    expect(posts()).toHaveLength(0);
  });

  it("没会话＝零网络请求，但这一格要挂账（signed_out），登录后自动补", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    const { clearCloudSession } = await import("../auth");
    await clearCloudSession();
    const outcome = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "failed", reason: "not_signed_in" });
    expect(posts()).toHaveLength(0);
    expect(loadUnsent()).toMatchObject([{ kind: CLOUD_PROGRESS_KIND, key: "hash-A", reason: "signed_out" }]);
  });

  it("这一本没算出指纹＝不发（拿本机 UUID 顶上去会把进度挂错地方）", async () => {
    await seedNovel("N1", "一本", 5);
    localPos("N1", 2, NOW);
    const outcome = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "skipped", why: "no_hash" });
    expect(posts()).toHaveLength(0);
    expect(cloudRows()).toEqual([]);
  });
});

describe("判据 P2｜那一行长什么样：key 认指纹、json 只带索引与滚动", () => {
  it("云上那一行 key＝content_hash，正文里没有本机 novelId 也没有 chapterId", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    const outcome = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(outcome.status).toBe("pushed");
    const row = cloudRows().find((r) => r.kind === CLOUD_PROGRESS_KIND);
    expect(row?.key).toBe("hash-A");
    const json = row!.json as Record<string, unknown>;
    expect(json.chapterIndex).toBe(2);
    expect(JSON.stringify(json)).not.toContain("N1");
    expect(JSON.stringify(json)).not.toContain("N1-ch2");
  });

  it("送出去的正文里不许有 arrived_at（②：那一把归云端盖）", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(fake.lastBody("POST")).not.toContain("arrived_at");
    expect(fake.lastBody("POST")).toContain("p_updated_at");
  });

  it("设备那一把按本机时刻送（不是拿发送那一刻现造）", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW - 5 * 60_000);
    await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    const body = JSON.parse(fake.lastBody("POST")) as { p_updated_at: string };
    expect(Date.parse(body.p_updated_at)).toBe(NOW - 5 * 60_000);
  });
});

describe("判据 P2b｜服务端 CAS：迟到旧写/平局/未来钟/缺函数", () => {
  it("旧写晚到：云上留新章，旧章被判 stale，不覆盖", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 2, NOW + 1000);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW + 1000 })).status).toBe("pushed");
    localPos("N1", 4, NOW + 3000);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW + 3000 })).status).toBe("pushed");
    localPos("N1", 1, NOW + 2000);
    const late = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW + 2000 });
    expect(late.status, "旧写不许假装成功").toBe("stale");
    const row = cloudRows().find((r) => r.kind === CLOUD_PROGRESS_KIND)!;
    expect((row.json as { chapterIndex: number }).chapterIndex).toBe(4);
    expect(Date.parse(row.updated_at!)).toBe(NOW + 3000);
  });

  it("同戳不同内容：平局保留云端已有那一份", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 2, NOW);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("pushed");
    localPos("N1", 5, NOW);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW })).status).toBe("stale");
    const row = cloudRows().find((r) => r.kind === CLOUD_PROGRESS_KIND)!;
    expect((row.json as { chapterIndex: number }).chapterIndex).toBe(2);
  });

  it("2099 的未来钟：服务端钳到到达时刻，之后正常写入还能赢", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    const farFuture = Date.parse("2099-01-01T00:00:00.000Z");
    localPos("N1", 2, farFuture);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl })).status).toBe("pushed");
    const row = cloudRows().find((r) => r.kind === CLOUD_PROGRESS_KIND)!;
    expect(Date.parse(row.updated_at!)).toBeLessThan(Date.parse("2099-01-01T00:00:00.000Z"));
    expect(Date.parse(row.updated_at!)).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);

    localPos("N1", 3, Date.now() + 1000);
    expect((await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl })).status, "钳过之后正常钟必须能覆盖").toBe("pushed");
  });

  it("老库缺 put_cloud_cell_if_newer ⇒ failed(rpc_missing) 并挂账", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 2, NOW);
    fake.setOptions({ casRpcMissing: true });
    const out = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(out).toEqual({ status: "failed", reason: "rpc_missing" });
    expect(loadUnsent()).toMatchObject([{ kind: CLOUD_PROGRESS_KIND, key: "hash-A", reason: "rpc_missing" }]);
  });
});

describe("判据 P3｜幂等：位置没动就不许再发一发", () => {  it("同一本连推两次，第二发一个请求都不发（落点 unchanged）", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    const first = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    const second = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(first.status).toBe("pushed");
    expect(second).toEqual({ status: "unchanged", key: "hash-A" });
    expect(posts()).toHaveLength(1);
  });

  it("章节一挪就再发（幂等不等于「一辈子只发一次」）", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    localPos("N1", 3, NOW + 1000);
    const again = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW + 1000 });
    expect(again.status).toBe("pushed");
    expect(posts()).toHaveLength(2);
    expect((cloudRows()[0]!.json as { chapterIndex: number }).chapterIndex).toBe(3);
  });

  it("挂点那一只手是防抖的：连着点三下只出去一发", async () => {
    await seedNovel("N1", "一本", 5, "hash-A");
    localPos("N1", 2, NOW);
    scheduleProgressPush("N1", 5, { cloudFetch: fake.fetchImpl });
    scheduleProgressPush("N1", 5, { cloudFetch: fake.fetchImpl });
    scheduleProgressPush("N1", 5, { cloudFetch: fake.fetchImpl });
    await new Promise((r) => setTimeout(r, 40));
    expect(posts()).toHaveLength(1);
  });
});

describe("判据 P4｜㉛ 那把钟：平时比设备时刻，差得离谱才用云端到达时刻", () => {
  const row = (updated: string, arrived: string) => ({
    kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 1 },
    updated_at: updated, arrived_at: arrived, deleted: false,
  });

  it("两把戳差得不多＝拿设备那把说事（clock 说 device）", () => {
    const eff = effectiveProgressTime(row(DEVICE_ISO, "2026-10-09T09:59:30.000Z") as never, NOW);
    expect(eff.clock).toBe("device");
    expect(eff.ms).toBe(Date.parse(DEVICE_ISO));
  });

  it("设备那把与云端到达那把差过 24 小时＝那把钟不可信，改用到达时刻（clock 说 arrived）", () => {
    const absurd = effectiveProgressTime(row("2020-01-01T00:00:00.000Z", "2026-10-09T09:00:00.000Z") as never, NOW);
    expect(absurd.clock).toBe("arrived");
    expect(absurd.ms).toBe(Date.parse("2026-10-09T09:00:00.000Z"));
    expect(Math.abs(Date.parse("2020-01-01T00:00:00.000Z") - Date.parse("2026-10-09T09:00:00.000Z"))).toBeGreaterThan(CLOUD_CLOCK_ABSURD_MS);
  });

  it("钟正常那一臂：云端新 ⇒ 云端赢；云端旧 ⇒ 本机留（两侧都得能翻）", () => {
    const remoteNewer = decideProgressMerge({ chapterIndex: 1, updatedAt: NOW - 120_000 }, row(DEVICE_ISO, "2026-10-09T09:59:30.000Z") as never, NOW);
    expect(remoteNewer.winner).toBe("remote");
    expect(remoteNewer.clock).toBe("device");
    const remote = row("2026-10-08T09:00:00.000Z", "2026-10-08T09:00:30.000Z") as never;
    expect(decideProgressMerge({ chapterIndex: 4, updatedAt: NOW }, remote, NOW).winner).toBe("local");
  });

  it("设备钟不可信那一臂：那行的设备时刻看着比本机「更新」也不算——按到达时刻判，本机留", () => {
    const staleClock = row("2099-01-01T00:00:00.000Z", "2026-10-01T08:00:00.000Z");
    const merged = decideProgressMerge({ chapterIndex: 4, updatedAt: Date.parse("2026-10-08T00:00:00.000Z") }, staleClock as never, NOW);
    expect(merged.clock).toBe("arrived");
    expect(merged.winner).toBe("local");
  });

  /**
   * A10（2026-10-21 批次二）：**可信窗之内**那一档从来没被钉过。
   * 旧臂只有两边离谱的（2020／2099＝差过 24 小时），而"对面那台快了 1 小时"落在窗内：
   * ㉛ 说这把钟还算话 ⇒ 它的时间戳就是新的 ⇒ 本机这一刻刚改的那一条判成旧的、被覆盖。
   * 这一条**按现状钉住它**（表征判据），不是承认它对：要不要把窗收窄（例如只信"到达成交几分钟以内"）
   * 是口径问题，要制作人拍；拍了改的那一半要连这条一起改。
   */
  it("【表征·钉现状】对面钟快 1 小时（窗内）⇒ 它算新，本机这一刻的编辑被判成旧的", () => {
    const fast = row(new Date(NOW + 3_600_000).toISOString(), new Date(NOW - 60_000).toISOString()) as never;
    const merged = decideProgressMerge({ chapterIndex: 4, updatedAt: NOW }, fast, NOW);
    expect(merged.clock, "1 小时在 24 小时的可信窗内，这一行照旧按设备那把钟说事").toBe("device");
    expect(merged.winner, "现状：钟快那台赢（这一条钉的就是这格形状，改口径要连它一起改）").toBe("remote");
  });

  it("【表征·窗的边界】未来 23h59m 仍算新；再多一分钟整行作废改用到达时刻", () => {
    const justInside = new Date(NOW + CLOUD_CLOCK_ABSURD_MS - 60_000).toISOString();
    expect(effectiveProgressTime(row(justInside, new Date(NOW - 60_000).toISOString()) as never, NOW).clock).toBe("device");
    const justOutside = new Date(NOW + CLOUD_CLOCK_ABSURD_MS + 60_000).toISOString();
    const outside = effectiveProgressTime(row(justOutside, new Date(NOW - 60_000).toISOString()) as never, NOW);
    expect(outside.clock).toBe("arrived");
    expect(outside.ms, "越窗之后改用云端到达时刻，那把快钟一个字都不许作数").toBe(NOW - 60_000);
  });

  /**
   * 「跑到未来」那一条独立判离谱**只在没有到达时刻时才有活干**（两把戳差过一天那条先咬）：
   * 老库上来的行没有 `arrived_at`，那就只剩"设备戳跑到 24 小时以后"这一条能拦。
   * 这条同时是给那一半代码上牙的刀靶：摘掉 `deviceMs - nowMs > CLOUD_CLOCK_ABSURD_MS` 之后，只有这里会红。
   */
  it("那行没有云端到达时刻（老库上来的）＋设备戳跑到未来一天以上 ⇒ 只靠「未来」那一条拦住，它永远输", () => {
    const noArrived = {
      kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 1 },
      updated_at: new Date(NOW + 30 * CLOUD_CLOCK_ABSURD_MS).toISOString(), arrived_at: "", deleted: false,
    } as never;
    const eff = effectiveProgressTime(noArrived, NOW);
    expect(eff.clock).toBe("arrived");
    expect(eff.ms, "拿不到云端那把 ⇒ 没有比较的基准，让它永远输（跑到未来又永远赢是㉛ 最坏的那种形状）").toBe(0);
    expect(decideProgressMerge({ chapterIndex: 4, updatedAt: NOW - 1000 }, noArrived, NOW).winner).toBe("local");
  });

  /**
   * 窗口的**字面数字**也得有人钉（坑 329 同族）：上面那些臂都是拿 `CLOUD_CLOCK_ABSURD_MS` 相对取数的，
   * 把它从 24 小时改成 1 小时、改成 100 天，那些臂一条都不会红——"改了数字没人知道"就是假绿的形状。
   * 更要紧的是这一把尺现在有**三处**：客户端（这里）、假云（`fake-cloud.ts` 的 `CELL_FUTURE_CEILING_MS`）、
   * 建库脚本 §5b／§5c 的 `interval '24 hours'`。A1 那批把服务端合并腿拉到同一把尺之后，
   * 谁单独改自己那一处，两腿就不再同一把尺 ⇒ 数字与出现次数一起钉住。
   */
  it("㉛ 那把窗的字面数字有人钉：客户端 24 小时＝假云＝建库脚本，三处对齐", () => {
    expect(CLOUD_CLOCK_ABSURD_MS, "客户端这枚常数被人改了：㉛ 的窗从此没人守").toBe(24 * 60 * 60 * 1000);
    const sql = readFileSync(path.resolve(__dirname, "../../../server/cloud-schema.sql"), "utf8");
    const hits = sql.match(/interval\s+'24 hours'/gi) ?? [];
    expect(hits.length, "建库脚本里那三处 `interval '24 hours'`（§5b 条目钳位／§5b 行戳／§5c CAS）不见了或改了数字").toBeGreaterThanOrEqual(3);
    const fakeText = readFileSync(path.resolve(__dirname, "../fake-cloud.ts"), "utf8");
    expect(fakeText, "假云那把钳位尺不在这台上了：判据会与真云各说各话").toContain("const CELL_FUTURE_CEILING_MS = 24 * 60 * 60 * 1000;");
  });
});

describe("判据 P5｜下云：按指纹找本机那一本，按索引换回本机的章节 id", () => {
  it("第 4 章那把落到本机第 4 章的 id 上，并把云上那把设备时刻带回来", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 0, NOW - 3 * 3600_000);
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 4, scrollTop: 777, chapterOffset: 9 }, updated_at: "2026-10-09T09:30:00.000Z", arrived_at: "2026-10-09T09:30:03.000Z" });
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary.status).toBe("done");
    expect(summary.applied).toBe(1);
    const pos = useNovelStore.getState().readingPositions["N1"]!;
    expect(pos.chapterId).toBe("N1-ch4");
    expect(pos.chapterIndex).toBe(4);
    expect(pos.scrollTop).toBe(777);
    expect(pos.updatedAt).toBe(Date.parse("2026-10-09T09:30:00.000Z"));
  });

  it("云上设备戳跑到 2099：本机落有效时刻（arrived），不许把 2099 这颗雷带进来", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 0, NOW - 3 * 3600_000);
    const arrived = "2026-10-09T09:59:30.000Z";
    fake.putData({
      kind: CLOUD_PROGRESS_KIND,
      key: "hash-A",
      json: { chapterIndex: 4, scrollTop: 0, chapterOffset: 0 },
      updated_at: "2099-01-01T00:00:00.000Z",
      arrived_at: arrived,
    });

    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary.applied).toBe(1);
    expect(summary.absurd).toBe(1);
    const pos = useNovelStore.getState().readingPositions["N1"]!;
    expect(pos.updatedAt, "钟离谱那一臂要用 arrived，不是 raw 设备戳").toBe(Date.parse(arrived));
    expect(pos.updatedAt).not.toBe(Date.parse("2099-01-01T00:00:00.000Z"));
  });

  it("合并之后不许刷新设备戳：再推一次是幂等，不许把云端旧值当本机最新盖回去", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 0, NOW - 3 * 3600_000);
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 4 }, updated_at: "2026-10-09T09:30:00.000Z" });
    await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    const postsBefore = posts().length;
    const again = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(again.status).toBe("unchanged");
    expect(posts()).toHaveLength(postsBefore);
  });

  it("索引越界（本机这本书没那么多章）＝不许落，老实数进 unreachable", async () => {
    await seedNovel("N1", "一本", 3, "hash-A");
    localPos("N1", 1, NOW - 3 * 3600_000);
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 99 }, updated_at: "2026-10-09T09:30:00.000Z" });
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary).toMatchObject({ status: "done", applied: 0, unreachable: 1 });
    expect(useNovelStore.getState().readingPositions["N1"]!.chapterIndex).toBe(1);
  });

  it("云上那本本机没有＝不动本机、也不凭空造一行（计数进 kept）", async () => {
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-ORPHAN", json: { chapterIndex: 2 }, updated_at: "2026-10-09T09:30:00.000Z" });
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary).toMatchObject({ status: "done", applied: 0, kept: 1 });
    expect(useNovelStore.getState().readingPositions["N1"]).toBeUndefined();
  });

  it("开关关着时 pull 那一发也不许出去（⑩ 对读腿同样成立）", async () => {
    await saveCloudConfig({ ...cfg, enabled: false });
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary).toMatchObject({ status: "skipped", why: "off" });
    expect(fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data"))).toEqual([]);
  });

  it("云端回列表里带软删那一行时不许把它并进本机（㉝：软删要传播，不能复活）", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 5, NOW);
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 0 }, updated_at: "2026-10-09T09:30:00.000Z" });
    await fake.softDeleteData(CLOUD_PROGRESS_KIND, "hash-A");
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    expect(summary).toMatchObject({ status: "done", applied: 0 });
    expect(useNovelStore.getState().readingPositions["N1"]!.chapterIndex).toBe(5);
  });
});

/**
 * 判据 P6｜这一只手**不许抛出函数外**。
 * 它是搭在「读取云端书库」那一发成功之后的顺带动作：云端已经把目录还回来了，本机列表却读不出
 * （Dexie 被别的标签页锁住／配额炸了，真机上会发生）时，抛出会让调用方的 catch 把目录一起清空——
 * 界面变成"云端回了一个没认出来的错"，可那一发其实好着。这是一句假话，也是一次白掉的可用结果。
 * 句子上怎么说（要说准是**这台机器**没成）在书架那一档判：`BookSelect-cloud-shelf.test.tsx`。
 */
describe("判据 P6｜本机列表读不出时：收成 failed 并说准是谁没成，不许抛", () => {
  it("novels.toArray 炸了 → 拿回一个 summary 而不是一只异常，原因是 local 不是 server", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    fake.calls.length = 0;
    const spy = vi.spyOn(getUserDB().novels, "toArray").mockRejectedValue(new Error("IndexedDB 被别的标签页锁住"));
    const summary = await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    spy.mockRestore();
    expect(summary).toMatchObject({ status: "failed", reason: "local", applied: 0 });
  });

  it("那一次失败不许污染本机那格：位置不动、幂等账也不动，下一次推照样发得出去", async () => {
    await seedNovel("N1", "一本", 6, "hash-A");
    localPos("N1", 2, NOW);
    await fake.putData({ kind: CLOUD_PROGRESS_KIND, key: "hash-A", json: { chapterIndex: 5 }, updated_at: "2026-10-09T09:30:00.000Z" });
    const spy = vi.spyOn(getUserDB().novels, "toArray").mockRejectedValue(new Error("IDB 炸了"));
    await pullCloudProgress({ cloudFetch: fake.fetchImpl, now: NOW });
    spy.mockRestore();
    // 云端那份看着更新，但本机列表压根读不出来 ⇒ 一格都不许动
    expect(useNovelStore.getState().readingPositions["N1"]!.chapterIndex).toBe(2);
    // 幂等账没被这次失败"顺带"写进去：真推的时候照发一发
    const before = posts().length;
    const again = await pushNovelProgress("N1", { cloudFetch: fake.fetchImpl, now: NOW });
    expect(again.status).toBe("pushed");
    expect(posts()).toHaveLength(before + 1);
  });
});
