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
const OTHER_USER = "unsent-刚登进来的那位";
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

  /**
   * B1（2026-10-21 批次二·真路径那一半）：补发这一只手横跨"读账 → 读书架 → 逐格推 → 写回"好几个 await，
   * 而身份写在 `localStorage` 的 `sync-username` 上，中途会被换掉（登出、被踢 `handleKicked` 清身份后 reload、
   * 另一个人登进来）。以前写回那一步现算 `userKey` ⇒ 读的是上一位的账、写进新一位那格。
   * 现在整趟只认开头那一把键。这两条用的是真推手（`pushNovelCell` 走假云），不是桩出来的调用序。
   */
  it("补发在飞的 await 之间换了身份 ⇒ 真推上去的那一格销在开头那一格，刚登进来那位什么也没拿到", async () => {
    await getUserDB().notes.put({
      id: "note-b1", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "断线时写的那条", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 5,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    fake.setOptions({ dataWriteForbidden: false });
    let flipped = false;
    const cloudFetch = async (input: string, init?: RequestInit) => {
      if (!flipped) { flipped = true; localStorage.setItem("sync-username", OTHER_USER); } // 这一发还在飞的时候换了人
      return fake.fetchImpl(input, init);
    };

    const out = await flushUnsent({ cloudFetch });

    expect(out).toMatchObject({ pushed: 1, still: 0 });
    expect(localStorage.getItem(`${UNSENT_KEY}:${USER}`), "销账销错了格子 ⇒ 上一位那行「有 1 处没上云」永远挂着，下次开机再白推一发").toBeNull();
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER_USER}`), "上一位的账不许搬进刚登进来那位那格").toBeNull();
  });

  /**
   * B1 另半（2026-10-26 低强度区方案一）：推手自己那处记账（progress/cell/stack 共 15 处）
   * 也要按补发开头的那把键落格。在飞换身份时推手挂的失败账记到**当时**那位名下＝
   * 一条指向别人书的假账（他一开机补发会因"本机没那本书"当场销掉，但界面上那行
   * 「有 N 处没上云」对他是假的）。修法把 `flushUnsent` 开头算好的键经 deps 穿透进推手。
   *
   * 判据造形的三个刻意处（2026-10-26 三轮实测钉出来的，别"简化"）：
   * ① **两条账**（notes＋progress）：推手入口那句 `deps.ledgerKey ?? userKey(...)` 同步就算好，
   *    单条账时算在翻转之前，摘穿透刀不红。
   * ② **新身份要有自己的云配置＋会话**（真换人时另一位也开着云的形状）：翻转后入口的
   *    第二条推手，`loadCloudConfig` 按当下身份读键——新身份没配置时闸门 `off` 早退、
   *    根本走不到记账（第一轮刀不红的根因）；有配置才放行、推失败才挂账，穿透腿才承力。
   * ③ **翻转落在第一发的在飞窗里**：第二条推手入口在翻转之后，才用得上"现算 vs 穿透"的分歧。
   */
  it("补发在飞换身份 ⇒ 推手挂的失败账落在开头那位名下（新进来那位那格必须空）", async () => {
    await getUserDB().notes.put({
      id: "note-b1-bad", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "断线时写的另一条", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 6,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    writeProgress(2, 1_700_000_001_000);
    await pushNovelProgress("n1", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(2);

    // 新进来那位自己也开着云（同一朵假云、同一个账号）：他名下的 config/session 预置好，
    // 翻转后第二条推手的闸门放行——没穿透时他会用**自己的会话**推**别人的账**，失败还记到自己名下
    const otherCfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
    localStorage.setItem("sync-username", OTHER_USER);
    await saveCloudConfig(otherCfg);
    const otherSignIn = await signInCloud(otherCfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (otherSignIn.ok) await saveCloudSession(otherSignIn.session, OTHER_USER);
    localStorage.setItem("sync-username", USER);

    let flipped = false;
    const flipFetch = async (input: string, init?: RequestInit) => {
      if (!flipped) { flipped = true; localStorage.setItem("sync-username", OTHER_USER); } // 第一发在飞时换人
      return fake.fetchImpl(input, init); // 云仍不写 ⇒ 两发都失败，各走推手自己的记账
    };

    const out = await flushUnsent({ cloudFetch: flipFetch });

    expect(out).toMatchObject({ pushed: 0, still: 2 });
    const opener = JSON.parse(localStorage.getItem(`${UNSENT_KEY}:${USER}`) || "[]");
    expect(opener, "开头那位那格：两条欠账都得还在（E4 不许静默丢）").toHaveLength(2);
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER_USER}`), "第二条的推手在翻转后才入账，不许把失败记到刚登进来那位名下").toBeNull();
  });

  it("对照臂：不换身份的普通补发，失败账照常落在自己名下（穿透不许改坏正常路）", async () => {
    await getUserDB().notes.put({
      id: "note-b1-plain", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "普通补发", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 9,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    const out = await flushUnsent({ cloudFetch: fake.fetchImpl });

    expect(out).toMatchObject({ pushed: 0, still: 1 });
    const mine = JSON.parse(localStorage.getItem(`${UNSENT_KEY}:${USER}`) || "[]");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "notes", key: HASH });
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER_USER}`)).toBeNull();
  });

  it("对照臂：进度那一档在飞换身份，推手挂的账同样落在开头那把键上", async () => {
    fake.setOptions({ dataWriteForbidden: true });
    writeProgress(2, 1_700_000_001_000);
    await pushNovelProgress("n1", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    // 与主判据同款造形：新那位名下预置云配置＋会话，翻转后**这条账自己的那一发**
    // 就落在新身份的闸门放行区——没穿透时失败账记到新那位名下（刀 2 红 1 的腿）
    const otherCfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true };
    localStorage.setItem("sync-username", OTHER_USER);
    await saveCloudConfig(otherCfg);
    const otherSignIn = await signInCloud(otherCfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
    if (otherSignIn.ok) await saveCloudSession(otherSignIn.session, OTHER_USER);
    localStorage.setItem("sync-username", USER);

    let flipped = false;
    const cloudFetch = async (input: string, init?: RequestInit) => {
      if (!flipped) { flipped = true; localStorage.setItem("sync-username", OTHER_USER); }
      return fake.fetchImpl(input, init);
    };

    const out = await flushUnsent({ cloudFetch });

    expect(out).toMatchObject({ pushed: 0, still: 1 });
    expect(JSON.parse(localStorage.getItem(`${UNSENT_KEY}:${USER}`) || "[]"), "开头那位那格要留着这条进度账").toMatchObject([{ kind: "progress", key: HASH }]);
    expect(localStorage.getItem(`${UNSENT_KEY}:${OTHER_USER}`), "新进来那位那格必须空").toBeNull();
  });

  it("删用户那一趟要把它带走（静态：那份名单里的字面量与模块导出的同一枚）", () => {
    // `db/repositories.ts` 顶上那条规矩不许 import `cloud/unsent.ts`（它会 import 库层，起循环依赖）
    // ⇒ 那边是照写的字面量。这一条就是那枚字面量的牙：两边各改一半，这里当场红。
    const src = readFileSync(path.resolve(__dirname, "../../db/repositories.ts"), "utf8");
    expect(src, `deleteUserData 那份名单里少了 \`${UNSENT_KEY}:\${username}\``).toContain(`\`${UNSENT_KEY}:\${username}\``);
  });
});

/**
 * R6A-5（第六轮复审）：flushUnsent 收尾 `writeAt(ledgerKey, kept)` **整份重写**——
 * 补发在飞期间 `noteUnsent` 挂上的**新账**（另一本书推失败的）被开头快照的 kept 盖掉
 * ＝E4 同族静默丢。修法口径：收尾逐条对账，盘上现值优先。
 */
describe("R6A-5：补发收尾不许盖掉在飞期间挂上的新账", () => {
  it("补发在飞期间另一格推失败挂了新账 ⇒ 收尾后两条都在（新账不被开头快照盖掉）", async () => {
    // 开头账上有一条：notes 失败（dataWriteForbidden 让推手自己挂账）
    await getUserDB().notes.put({
      id: "note-r6a5", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "补发要补的那条", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 7,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    // 放开写禁令：这一趟 flushUnsent 里 notes 会推成功；但在它推的**间隙**，
    // 进度腿失败挂一条新账（另一格、同一本书的 progress 档）
    fake.setOptions({ dataWriteForbidden: false });
    let noteHooked = false;
    const cloudFetch = async (input: string, init?: RequestInit) => {
      const r = await fake.fetchImpl(input, init);
      // 第一发（notes 的列目录）回来之后挂新账：此刻旧账还在、notes 推还没落定，
      // flushUnsent 收尾无论用开头快照还是整写都会把这一条盖掉/保留——钉的就是收尾形状
      if (!noteHooked) {
        noteHooked = true;
        noteUnsent("progress", HASH, "server");
      }
      return r;
    };

    const out = await flushUnsent({ cloudFetch });

    expect(out.pushed, "notes 那一格要照常推上去").toBe(1);
    const after = loadUnsent();
    expect(after, "在飞期间挂上的 progress 新账不许被收尾盖掉（E4 同族静默丢）").toHaveLength(1);
    expect(after[0]).toMatchObject({ kind: "progress", key: HASH });
  });

  it("对照臂：没有并发新账时收尾照旧清干净（不许为了保新账把已成功的账留成僵尸）", async () => {
    await getUserDB().notes.put({
      id: "note-r6a5b", novelId: "n1", chapterId: "n1-ch0", chapterTitle: "第一章",
      content: "另一条要补的", source: "user", sourceLabel: "", createdAt: 1, updatedAt: 8,
    } as never);
    fake.setOptions({ dataWriteForbidden: true });
    await pushNovelCell("n1", "notes", { cloudFetch: fake.fetchImpl });
    expect(loadUnsent()).toHaveLength(1);

    fake.setOptions({ dataWriteForbidden: false });
    const out = await flushUnsent({ cloudFetch: fake.fetchImpl });

    expect(out).toMatchObject({ pushed: 1, still: 0 });
    expect(loadUnsent(), "推成功 ⇒ 账清空（对照臂）").toHaveLength(0);
  });
});
