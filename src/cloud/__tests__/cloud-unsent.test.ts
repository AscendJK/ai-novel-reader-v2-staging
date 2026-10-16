/**
 * E4：**掉线期间改的那五格，不许静默丢**——推失败要挂账，云恢复了要补得回去。
 *
 * 为什么单独立这一档：那五类（进度／笔记／摘要／地图／图谱）的推送是"数据一变动才发一发"，
 * **失败既不挂账也不说**（2026-10-15 夜实测：断线时改一格 → 恢复后干等一个防抖窗、零重试，
 * 云上那份永远停在掉线前的值；只有"你再改一次"才会发出去）。
 * 书那一档早有「还没上云 N 本」＋「补发」这条出口，这五类一直没有——这就是那一格。
 *
 * 账存**本机**（按用户名分格，与 `retired-books`／`marks` 同一形状）；补发的时机**不挂在 30 秒那一趟**上
 * （那会把那朵免费云的退避刷成一串没用的红）：只挂两处——**开机／登录那一趟**与**那枚「补发」**。
 */
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import { setCurrentUser, getUserDB } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
import { createFakeCloud, FAKE_ACCOUNT } from "../fake-cloud";
import { saveCloudConfig, signInCloud, saveCloudSession } from "../auth";
import { useNovelStore } from "@/stores/novel-store";
import { pushNovelProgress, clearProgressSchedule } from "../progress";
import { pushNovelCell } from "../cell";
import { pushNovelStack } from "../stack";
import { resetCloudSchedules } from "../reset-schedules";
import { flushUnsent, loadUnsent, noteUnsent, UNSENT_KEY } from "../unsent";

const USER = "unsent-user";
const HASH = "c".repeat(64);
let fake: ReturnType<typeof createFakeCloud>;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  fake = createFakeCloud({ books: [] });
  const cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
  await saveCloudConfig(cfg);
  const r = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (r.ok) await saveCloudSession(r.session, USER);
  // 那几叠表要清：不清的话上一条用例留下的笔记会跟着下一条一起被推上去
  // （实测：断言"这一叠只有 1 条"时读到了 2 条）
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.notes, db.summaries, db.maps, db.graphs].map((t) => t.clear()));
  await saveNovel({
    id: "n1", title: "账上书", fileName: "u.txt", fileFormat: "txt", totalChars: 10, createdAt: 1, updatedAt: 1,
    chapters: [{ id: "n1-ch0", novelId: "n1", index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  await setNovelContentHash("n1", HASH);
  clearProgressSchedule();
  resetCloudSchedules();
});

const writeProgress = (chapterIndex: number, updatedAt: number) =>
  useNovelStore.setState({ readingPositions: { n1: { chapterId: `n1-ch${chapterIndex}`, chapterIndex, updatedAt } } });

describe("E4：那五格推失败要挂账、云回来了要补得回去", () => {
  it("推失败 ⇒ 账上多一条（kind＋那一枚 key），界面上才有得说", async () => {
    fake.setOptions({ dataWriteForbidden: true });
    writeProgress(2, 1_700_000_001_000);

    const r = await pushNovelProgress("n1", { cloudFetch: fake.fetchImpl });

    expect(r.status).toBe("failed");
    expect(loadUnsent()).toMatchObject([{ kind: "progress", key: HASH }]);
  });

  it("推成功 ⇒ 那条账销掉（不许挂着一份已经上去的东西）", async () => {
    // 先挂一条账再推成功：不先挂上，这一条会在"账本来空的"那种情形下恒真（假绿）
    noteUnsent("progress", HASH);
    writeProgress(1, 1_700_000_000_000);

    const r = await pushNovelProgress("n1", { cloudFetch: fake.fetchImpl });

    expect(r.status).toBe("pushed");
    expect(loadUnsent()).toEqual([]);
  });

  it("云恢复之后补推一次 ⇒ 那一格真上去、账清空", async () => {
    fake.setOptions({ dataWriteForbidden: true });
    writeProgress(2, 1_700_000_001_000);
    await pushNovelProgress("n1", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    fake.setOptions({ dataWriteForbidden: false });
    const done = await flushUnsent({ cloudFetch: fake.fetchImpl });

    expect(done).toMatchObject({ pushed: 1, still: 0 });
    expect(loadUnsent()).toEqual([]);
    const row = fake.dataRows().find((r) => r.kind === "progress");
    expect((row?.json as { chapterIndex?: number })?.chapterIndex, "补上去的必须是断线时那一格的新值").toBe(2);
  });

  it("云还不通时补推 ⇒ 没成的那条**留在账上**（静默丢是最难查的一种）", async () => {
    noteUnsent("progress", HASH);
    fake.setOptions({ dataWriteForbidden: true });

    const done = await flushUnsent({ cloudFetch: fake.fetchImpl });

    expect(done).toMatchObject({ pushed: 0, still: 1 });
    expect(loadUnsent()).toMatchObject([{ kind: "progress", key: HASH }]);
  });

  /**
   * 这条账**不是只给进度一档挂的**：笔记／摘要／地图／图谱那四档走的是另外两只推手
   * （`cell.ts`／`stack.ts`），它们的失败支各有一处自己的端头（而且各是两处：读本机那一步与
   * 写云那一发）。只钉进度那一支＝另外两处摘掉都不会红（坑 269 那一族：修法自己的端头要列全）。
   */
  it("笔记那一叠推失败也挂账、推成功销账（账不是只给进度一档挂的）", async () => {
    await getUserDB().notes.put({
      id: "note-1", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "一条笔记", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 2,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });

    const bad = await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });

    expect(bad.status).toBe("failed");
    expect(loadUnsent()).toMatchObject([{ kind: "notes", key: HASH }]);

    fake.setOptions({ dataWriteForbidden: false });
    const good = await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });

    expect(good.status).toBe("pushed");
    expect(loadUnsent()).toEqual([]);
  });

  it("地图那一叠推失败也挂账、推成功销账（同一根规矩换一只推手）", async () => {
    await getUserDB().maps.put({ id: "n1", novelId: "n1", data: { places: [] }, createdAt: 1, updatedAt: 3 } as never);
    fake.setOptions({ dataWriteForbidden: true });

    const bad = await pushNovelStack("n1", "maps", { cloudFetch: fake.fetchImpl });

    expect(bad.status).toBe("failed");
    expect(loadUnsent()).toMatchObject([{ kind: "maps", key: HASH }]);

    fake.setOptions({ dataWriteForbidden: false });
    const good = await pushNovelStack("n1", "maps", { cloudFetch: fake.fetchImpl });

    expect(good.status).toBe("pushed");
    expect(loadUnsent()).toEqual([]);
  });

  it("补发那一趟按**那一格自己的类**找对推手（笔记那一类不许当成进度发出去）", async () => {
    await getUserDB().notes.put({
      id: "note-9", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "补发的那条", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 4,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    fake.setOptions({ dataWriteForbidden: false });
    const done = await flushUnsent({ cloudFetch: fake.fetchImpl });

    expect(done).toMatchObject({ pushed: 1, still: 0 });
    expect(loadUnsent()).toEqual([]);
    const row = fake.dataRows().find((r) => r.kind === "notes");
    expect((row?.json as { items?: unknown[] })?.items, "补上去的必须是笔记那一叠，不是进度那一格").toHaveLength(1);
    expect(fake.dataRows().some((r) => r.kind === "progress"), "这一趟不许顺手替它发一条进度").toBe(false);
  });

  /**
   * 换身份那一趟**不许**动这本账。为什么反过来钉这一条：`handleLogin` 是先写 `sync-username`
   * （`useSyncOrchestration.ts:617`）再调 `resetCloudSchedules()`（`:620`），于是"清"的会是**刚登进来这位**
   * 自己那本账——上一位／这一位欠着的那几格在下次开机补发之前就被抹掉，正是 E4 要修的那件事。
   * 账本身按用户名分格（`userKey`），读它的人只读自己那一把键，压根不需要靠"换身份时清"来防串。
   */
  it("换身份那一趟**不许**清掉这本账（清了＝刚登进来这位欠着的那几格永远上不去）", async () => {
    noteUnsent("notes", HASH);

    resetCloudSchedules();

    expect(loadUnsent(), "这几格还没上云，换身份／清内存账都不许把它们抹掉").toHaveLength(1);
  });

  it("删用户那一趟要把它带走（静态：那份名单里的字面量与模块导出的同一枚）", () => {
    // `db/repositories.ts` 顶上那条规矩不许 import `cloud/unsent.ts`（它会 import 库层，起循环依赖）
    // ⇒ 那边是照写的字面量。这一条就是那枚字面量的牙：两边各改一半，这里当场红。
    const src = readFileSync(path.resolve(__dirname, "../../db/repositories.ts"), "utf8");
    expect(src, `deleteUserData 那份名单里少了 \`${UNSENT_KEY}:\${username}\``).toContain(`\`${UNSENT_KEY}:\${username}\``);
  });
});
