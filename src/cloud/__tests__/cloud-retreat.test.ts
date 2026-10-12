/**
 * 判据 R7｜㊁ 退仓那一只手：按**那一枚字节指纹**摘掉 `cloud_data` 里我自己名下那五格
 * （口径 ㊁，制作人 2026-10-12 午「我接受你的全部建议」＋「第一格待办要，第二格新设备自动搬」）。
 *
 * **这一档以前钉的是"对账"（㊀-C 的 `reconcileCloudShelf`），那一只手连同 R7／R7B／R7C 那三条描述
 * 已经整条拆掉了**。拆的理由是读出来的，不是推的：`cloud_data` 的主键是 `(owner_id, kind, key)`
 * （`server/cloud-schema.sql:102`）＝**账号 × 一类 × 一本书只有一格，没有设备这一维**——
 * 于是「这台书架上没有这本」传到云上只剩一种翻译：「这个账号没有这本」。
 * 照那句话对账，**新设备第一次点「读取云端书库」就把老设备写进那五格的东西摘掉**
 * （真云 `18-退仓取回臂` 量到的正是这一形，文档 §17）。⇒ 「这台」永远不能替「这个人」做这个决定，
 * 划卡的唯一入口＝**做删除动作的那台、在删除那一刻**说的那一句。
 *
 * 所以这一档只剩两件事要钉，牙的重心全在**射程**上：
 * 1. 只打那一枚 `key`（多打＝把另一本带走）；只打我自己名下（㊀-D 红线）；只打 `cloud_data`
 *    （池子里那本原文归管理页，静态那条钉源码：`cloud-no-user-facing-delete.test.ts`）。
 * 2. **送不到的那半句攥在本地待办账里**（`src/sync/pending-leave.ts`），下一次同步由 `replayRetreats`
 *    再说一遍——说完即从账上消失。这本账不是"我删过什么"的历史，不许有别的手去读它做判断。
 *
 * ⚠ 不许假称立过红：下面这些条**大多是"新行为锁"**（`retreatCloudBook` 的形状与批次 8 那把 `purgeCloudBookCells`
 * 逐字相同——只改了名，那一批六把刀的刀账（文档 §18，`%TEMP%\anr-cloud-probe\20-丙刀账.mjs`）已经量过它能不能红；
 * `replayRetreats` 与那本账的两位记法是这一批新写的，判别力见 §19 那栏）。本档第 3 条（`preferences`）
 * 和旧档一样要点名成**恒真、不是牙**：这一只手按指纹打，而那格的 `key` 是固定字面 `global`，压根打不到。
 * 它以前真正的牙长在"按书架对账"那只手上——**那只手已经拆了，所以这一格今天没有牙**，只留一条
 * 「没有一发 DELETE 打到 `kind=eq.preferences`」的形状锁。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, setCurrentUser } from "@/db/database";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import {
  CLOUD_GRAPHS_KIND,
  CLOUD_MAPS_KIND,
  CLOUD_NOTES_KIND,
  CLOUD_PREFERENCES_KIND,
  CLOUD_PREFS_KEY,
  CLOUD_PROGRESS_KIND,
  CLOUD_SUMMARIES_KIND,
  type CloudConfig,
  type CloudDataKind,
  type CloudFetch,
  type CloudSession,
} from "../client";
import { clearCloudSession, saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import { CLOUD_SHELF_KIND_LABEL, CLOUD_SHELF_KINDS, replayRetreats, retreatCloudBook, retreatCloudBookText } from "../reconcile";
import { clearPendingLeave, enqueuePendingLeave, getPendingCloudHalves, getPendingRetreats, markCloudDelivered } from "@/sync/pending-leave";

const USER = "retreat-user";
const PENDING_KEY = `novel-reader-pending-leave:${USER}`;
/** 这一本（要退的）与另一本（谁也没提它）——两枚都得是 64 字符那种形状，才测得出"只按这一枚打" */
const HASH = "a".repeat(64);
const HASH_OTHER = "b".repeat(64);
/** 另一个账号（㊀-D 那一臂的乙）：假云按 `owner_id` 筛，所以这一枚只要不是 `FAKE_ACCOUNT.sub` 就够 */
const OTHER_SUB = "22222222-2222-2222-2222-222222222222";

let fake: FakeCloud;
let cfg: CloudConfig;
let session: CloudSession;
let creds: { cfg: CloudConfig; session: CloudSession };

const deleteCalls = () => fake.calls.filter((c) => c.method === "DELETE");
const cellKeys = (kind: CloudDataKind, owner: string = FAKE_ACCOUNT.sub) =>
  fake.dataRows().filter((r) => r.kind === kind && r.owner_id === owner).map((r) => r.key).sort();

/** 往云上摆一格（绕网络那一发，直接摆桩里那张表） */
function putCell(kind: CloudDataKind, key: string, owner?: string) {
  fake.putData({ kind, key, json: { items: [] }, owner_id: owner, updated_at: "2026-10-12T09:00:00.000Z" });
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  creds = { cfg, session };
  fake.calls.length = 0;
});

describe("判据 R7｜退仓那一发：只摘那一枚指纹名下那五格，一格都不许多", () => {
  it("五类各摘一格（恰好五发 DELETE，全打 `cloud_data`），另一枚指纹那本一个字不动", async () => {
    for (const kind of CLOUD_SHELF_KINDS) {
      putCell(kind, HASH);
      putCell(kind, HASH_OTHER);
    }
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect({ status: s.status, asked: s.asked, dropped: s.dropped }).toEqual({ status: "done", asked: 5, dropped: 5 });
    expect(s.key, "回执与日志都要能点名是哪一本").toBe(HASH);
    for (const kind of CLOUD_SHELF_KINDS) {
      expect(cellKeys(kind), `${kind} 那一类摘多了或没摘干净`).toEqual([HASH_OTHER]);
    }
    expect(deleteCalls()).toHaveLength(5);
    expect(deleteCalls().every((c) => c.path.includes("/rest/v1/cloud_data"))).toBe(true);
    expect(retreatCloudBookText(s)).toContain("摘掉 5 格");
  });

  it("别人名下同一枚 key 那一格照旧在（㊀-D：那一发的射程由主键圈住，账只数自己交回来的）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    putCell(CLOUD_NOTES_KIND, HASH, OTHER_SUB);
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.dropped, "云端只交回我自己那一格").toBe(1);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([]);
    expect(cellKeys(CLOUD_NOTES_KIND, OTHER_SUB), "别人的数据＝越界就是事故").toEqual([HASH]);
  });

  it("`preferences` 那一格不在射程（它的 `key` 是固定字面 `global`，按指纹打压根打不到）——⚠ 这条是形状说明，不是牙（坑 178）", async () => {
    putCell(CLOUD_PREFERENCES_KIND, CLOUD_PREFS_KEY);
    putCell(CLOUD_PROGRESS_KIND, HASH);
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.dropped).toBe(1);
    expect(cellKeys(CLOUD_PREFERENCES_KIND), "口味那一格不属于任何一本书").toEqual([CLOUD_PREFS_KEY]);
    expect(deleteCalls().some((c) => decodeURIComponent(c.url).includes(`kind=eq.${CLOUD_PREFERENCES_KIND}`)), "那一类连列都不许列").toBe(false);
  });

  it("云上压根没这一本的格 ⇒ 一句话都不喊、一发 DELETE 都不发；正控：有格时那句要非空（坑 115，不许把「没东西可摘」写成胜利）", async () => {
    const none = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect({ dropped: none.dropped, asked: none.asked, 那句: retreatCloudBookText(none) }).toEqual({ dropped: 0, asked: 0, 那句: "" });
    expect(deleteCalls()).toHaveLength(0);
    putCell(CLOUD_MAPS_KIND, HASH);
    const one = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(one.dropped).toBe(1);
    expect(retreatCloudBookText(one), "上面那条的「空」要有这一条撑着").toContain("摘掉 1 格");
  });

  it("这一本那格是墓碑（㉝③ 那批日子里写的软删）⇒ 一起摘，不许留下一格永远打不中的孤儿", async () => {
    // `dropCloudCells` 的查询串里没有 `deleted=is.false`（`client.ts:679`），所以摘得动；
    // 但**列**那一发漏了 `includeDeleted` 就压根看不见它 ⇒ `asked=0` ⇒ 那一发压根不发
    fake.putData({ kind: CLOUD_NOTES_KIND, key: HASH, json: { items: [] }, deleted: true });
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.dropped, "墓碑也是这一本名下的一格").toBe(1);
    expect(fake.dataRows().filter((r) => r.key === HASH), "摘完要一行不剩").toEqual([]);
  });

  it("这台算不出指纹（`key` 是空串）⇒ 一发都不许出去，云上那格照旧（旧版那一扇门导的那本走这一形）", async () => {
    putCell(CLOUD_NOTES_KIND, "");
    putCell(CLOUD_NOTES_KIND, HASH);
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, "");
    expect({ status: s.status, asked: s.asked, dropped: s.dropped }).toEqual({ status: "done", asked: 0, dropped: 0 });
    expect(fake.calls, "说不出口就不要往云上打一个字").toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual(["", HASH]);
  });

  it("那一发只打 `cloud_data`：桶里那只对象与 `cloud_books` 那一行连碰都不碰（㉝／㊀-E，静态那条钉源码）", async () => {
    putCell(CLOUD_SUMMARIES_KIND, HASH);
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.dropped).toBe(1);
    for (const c of deleteCalls()) {
      expect(c.path).toContain("/rest/v1/cloud_data");
      expect(c.path).not.toContain("cloud_books");
      expect(c.path).not.toContain("/storage/v1");
    }
  });
});

describe("判据 R7B｜没落地与半红要说准，不许记成删完了（界面那句还预告下一趟会说）", () => {
  it("云端回 200 而 0 行（行还留着）⇒ 记成「没交回来」，那句必须喊「没摘掉」而不是「摘掉了」", async () => {
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH);
    fake.setOptions({ dataDeleteEmpty: true });
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.status).toBe("done");
    expect({ asked: s.asked, dropped: s.dropped }).toEqual({ asked: 5, dropped: 0 });
    expect(fake.dataRows(), "一行都没少").toHaveLength(5);
    const text = retreatCloudBookText(s);
    expect(text).toContain("没摘掉");
    expect(text).not.toContain("一并摘掉");
    expect(text, "下一趟同步会说这句要当场说清").toContain("下次同步");
  });

  it("策略没配那种红要说准是**哪一类**，而且已经摘掉的那几格不许藏（五类各走各的，一类红不挡另外四类）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH);
    fake.setOptions({ dataWriteForbidden: true });
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(s.status).toBe("failed");
    expect(s.failedKind).toBe(CLOUD_PROGRESS_KIND);
    expect(s.reason).toBe("policy_missing");
    expect(s.dropped).toBe(0);
    expect(s.askedByKind, "五格都列到了（列那一发没红），所以每一格都欠着").toEqual({ progress: 1, notes: 1, summaries: 1, maps: 1, graphs: 1 });
    const text = retreatCloudBookText(s);
    for (const kind of CLOUD_SHELF_KINDS) expect(text, "挂着的那几类要点全").toContain(CLOUD_SHELF_KIND_LABEL[kind]);
    expect(text).toContain("策略");
    expect(text).toContain("没摘掉");
  });

  /**
   * #355 的**半报**那一形：挂着的是笔记＋地图两格，旧话术只报"第一个红的那一格"（笔记），
   * 地图那一格就这么被写成没事——读者照着查完笔记就以为云上干净了，而那一格会被另一台当"新增"搬回去。
   * ⇒ 牙在 `toContain("地图 1")`：拿 `firstError` 挑类就只点得到笔记。
   */
  it("笔记与地图两格都挂着时两句都要点名，不许只报先红的那一格（#355 半报那一形）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    putCell(CLOUD_MAPS_KIND, HASH);
    fake.setOptions({ dataWriteForbidden: true });
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect({ status: s.status, failedKind: s.failedKind, dropped: s.dropped }).toEqual({
      status: "failed", failedKind: CLOUD_NOTES_KIND, dropped: 0,
    });
    const text = retreatCloudBookText(s);
    expect(text).toContain("笔记 1");
    expect(text).toContain("地图 1");
    expect(text, "云上压根没写过东西的那一格不能算进账里").not.toContain("进度");
    expect(text).toContain("那 2 格没摘掉");
  });

  /**
   * 真云台架 `21-退仓那句读点.mjs` Q5 那一形的靶：网络整趟断，**列**第一发（进度）就红 ⇒ 旧话术永远说
   * 「云上这一本名下那进度那一格没摘掉」，而那本名下挂着的是笔记＋地图，进度那一格这一趟什么都没写过。
   * 这一形没有任何一格被数过（`askedByKind` 全 0）⇒ 新话术**一个类名都不许点**、也不许编格子总数，
   * 但那句仍不许沉默（坑 115：光按 `asked-dropped` 挑类会挑出空集然后闭嘴）。
   */
  it("列都列不成（网络不通）⇒ 不点任何一类的名，只说「那些格没摘掉」，那句仍不许沉默", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    putCell(CLOUD_MAPS_KIND, HASH);
    const down: CloudFetch = async () => { throw new TypeError("fetch failed"); };
    const s = await retreatCloudBook({ cloudFetch: down }, creds, HASH);
    expect({ status: s.status, reason: s.reason, failedKind: s.failedKind, asked: s.asked, dropped: s.dropped }).toEqual({
      status: "failed", reason: "offline", failedKind: CLOUD_PROGRESS_KIND, asked: 0, dropped: 0,
    });
    const text = retreatCloudBookText(s);
    expect(text).toBe("云上这一本名下那些格没摘掉，原因：连不上云端（网络或地址不通），下次同步这台会再说一遍");
    // 原因那段自带括号（`offline` 的文案就是「连不上云端（网络或地址不通）」），拼句时不许再套一层外层括号
    expect(text, "两层括号叠着＝读起来像少了一层").not.toContain("（连不上云端（");
    for (const kind of CLOUD_SHELF_KINDS) expect(text, "没数过的格不能编出类名").not.toContain(CLOUD_SHELF_KIND_LABEL[kind]);
    expect(fake.calls, "网络不通那一趟云上那两格一格都不许少").toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH]);
  });

  /**
   * 审查（10-13）抓到的那一形：**DELETE 回 2xx 却一格都没交回**（`asked>0, dropped=0`）。
   * 旧码只在"抛错"时判 `failed` ⇒ 这一形 `status` 也是 `done` ⇒ 两个调用方据此把账划掉，
   * 而界面那句还承诺"下次同步这台会再说一遍" ⇒ **那句话永远等不到第二次**，云上那五格留着，
   * 下一次任何一台读云端书库都会把它们当"新增"搬回来（正是 ㊁ 要防的"删掉又复活"）。
   * 判据钉在 `landed`（＝`asked === dropped`）这一枚上：`status` 只说"没抛错"，"说完了"要看 `landed`。
   */
  it("云端回 2xx 却一格没交回 ⇒ `landed=false`，补发那一趟必须把它留在账上（#363 审查）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    fake.setOptions({ dataDeleteEmpty: true });
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect({ status: s.status, asked: s.asked, dropped: s.dropped }).toEqual({ status: "done", asked: 1, dropped: 0 });
    expect(s.landed, "没落地就不算说完：账不许划").toBe(false);
    expect(cellKeys(CLOUD_NOTES_KIND), "云上那一格还在（这就是为什么不能划账）").toEqual([HASH]);

    const out = await replayRetreats({ cloudFetch: fake.fetchImpl }, [{ novelId: "n-held", contentHash: HASH }]);
    expect(out.delivered, "没落地不许进 delivered").toEqual([]);
    expect(out.held.map((r) => r.novelId), "要留着下次再说").toEqual(["n-held"]);
  });

  it("正控：`asked===dropped`（真摘掉了／压根没格可摘）才叫说完", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    const ok = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(ok.landed, "真摘成＝说完了").toBe(true);
    const none = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, creds, HASH);
    expect(none.asked, "云上啥都没剩").toBe(0);
    expect(none.landed, "没格可摘也算说完（不然每趟同步白列五发）").toBe(true);
  });

  /** 半红：摘到一格、另一格没交回 ⇒ 整本不算落地（账留着，下次把没落地的那一整套再说一遍） */
  it("半红（摘到 1 格、另 1 格没交回）⇒ landed=false", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    putCell(CLOUD_MAPS_KIND, HASH);
    const halfDrop: CloudFetch = async (input, init) => {
      const method = String((init?.method ?? "GET")).toUpperCase();
      if (method === "DELETE" && decodeURIComponent(String(input)).includes(`kind=eq.${CLOUD_MAPS_KIND}`)) {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } }); // 2xx 但 0 行
      }
      return fake.fetchImpl(input, init);
    };
    const s = await retreatCloudBook({ cloudFetch: halfDrop }, creds, HASH);
    expect({ asked: s.asked, dropped: s.dropped }).toEqual({ asked: 2, dropped: 1 });
    expect(s.landed, "有一格没落地就不算说完").toBe(false);
  });

  /** 半红：摘成的一格不许藏，还挂着的那一格要点名——两句都在 */
  it("摘掉一格、另一格被挡 ⇒ 既报挂着那一格也说清另有一格已摘掉，摘成的那个不再被点名", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    putCell(CLOUD_MAPS_KIND, HASH);
    const onlyNotesRefused: CloudFetch = async (input, init) => {
      const method = String((init?.method ?? "GET")).toUpperCase();
      if (method === "DELETE" && decodeURIComponent(String(input)).includes(`kind=eq.${CLOUD_NOTES_KIND}`)) {
        return new Response(JSON.stringify({ code: "42501", message: 'new row violates row-level security policy for table "cloud_data"' }), {
          status: 403, headers: { "content-type": "application/json" },
        });
      }
      return fake.fetchImpl(input, init);
    };
    const s = await retreatCloudBook({ cloudFetch: onlyNotesRefused }, creds, HASH);
    expect({ status: s.status, failedKind: s.failedKind, dropped: s.dropped, byKindNotes: s.byKind.notes, byKindMaps: s.byKind.maps }).toEqual({
      status: "failed", failedKind: CLOUD_NOTES_KIND, dropped: 1, byKindNotes: 0, byKindMaps: 1,
    });
    const text = retreatCloudBookText(s);
    expect(text).toContain("那 1 格没摘掉（笔记 1，另有 1 格已摘掉）");
    expect(text, "真摘成的那一格不该再被算进挂着的那个").not.toContain("地图");
  });

  it("配置不成 ⇒ 一发都不出去，云上那格照旧（这一只手也过 `dropCloudCells` 那道闸）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    const s = await retreatCloudBook({ cloudFetch: fake.fetchImpl }, { cfg: { ...cfg, publishableKey: "" }, session }, HASH);
    expect(s.status).toBe("failed");
    expect(deleteCalls()).toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH]);
  });

  it("清单就是这五类：`preferences` 不在册，也没多第六枚名字（清单自己变宽＝射程自己变宽）", () => {
    expect([...CLOUD_SHELF_KINDS]).toEqual([
      CLOUD_PROGRESS_KIND, CLOUD_NOTES_KIND, CLOUD_SUMMARIES_KIND, CLOUD_MAPS_KIND, CLOUD_GRAPHS_KIND,
    ]);
  });
});

describe("判据 R7C｜这一只手自己的闸：开关没开／本机没会话 ⇒ 一发都不许出去", () => {
  it("总开关关着 ⇒ `openCloudGate` 挡在门外，`skipped=off`，云上那格一个字不动", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    await saveCloudConfig({ enabled: false });
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, [{ novelId: "n1", contentHash: HASH }]);
    expect(s.skipped).toBe("off");
    expect(fake.calls).toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH]);
  });

  it("开关开着但本机没会话 ⇒ `signed_out`，同样一发都不出去", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    await clearCloudSession();
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, [{ novelId: "n1", contentHash: HASH }]);
    expect(s.skipped).toBe("signed_out");
    expect(fake.calls).toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH]);
  });
});

/**
 * 判据 R7D｜**待办账**（㊁ 第一格批的「攥」，制作人 2026-10-12 午「第一格待办要」）：
 * 云上那半句送不到就留在账上，下一次同步由 `replayRetreats` 再说一遍；**说完即消失**。
 *
 * 这一族的牙在"划账"那一下：错划＝那句话永远说不出口（云上那格活着，下一台读到它就当新增搬回来）；
 * 错留＝每趟同步白打五发、而且账上挂着的是历史而不是待办。
 */
describe("判据 R7D｜待办账：说完的划掉，没说完的留着下次再说", () => {
  it("真摘成 ⇒ 从 `delivered` 里回来，`markCloudDelivered` 之后整行从账上消失（两半句都说完了）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    enqueuePendingLeave("n1", HASH);
    // 后端那半句当场送达（删书那一刻那一发回 2xx）——只划 `leaveSent` 那一位，行还留着
    clearPendingLeave("n1");
    expect(getPendingRetreats().map((r) => r.novelId)).toEqual(["n1"]);
    expect(getPendingCloudHalves()).toHaveLength(1);

    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingCloudHalves(), creds);
    expect(s.delivered.map((r) => r.novelId)).toEqual(["n1"]);
    markCloudDelivered(s.delivered.map((r) => r.novelId));
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([]);
    expect(getPendingRetreats(), "两半句都说完了，这行就该没了——留着它就变成「我删过什么」的存档").toEqual([]);
  });

  it("那一发没摘成（`failed`）⇒ 留在 `held`、账上一行不动，下次同步还要再说一遍", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    fake.setOptions({ dataWriteForbidden: true });
    enqueuePendingLeave("n2", HASH);
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingCloudHalves(), creds);
    expect(s.delivered).toEqual([]);
    expect(s.held.map((r) => r.novelId)).toEqual(["n2"]);
    markCloudDelivered(s.delivered.map((r) => r.novelId));
    expect(getPendingCloudHalves().map((r) => r.novelId), "没送达就不许划账——划了这句话永远没人再说").toEqual(["n2"]);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH]);
  });

  it("云上本来就没这一本的格（`asked=0`）⇒ 算把话说完了，从账上划掉（留着就是每趟同步白列五发）", async () => {
    enqueuePendingLeave("n3", HASH);
    clearPendingLeave("n3");
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingCloudHalves(), creds);
    expect(s.delivered.map((r) => r.novelId)).toEqual(["n3"]);
    expect(deleteCalls(), "没东西可摘时一发 DELETE 都不许发").toHaveLength(0);
    markCloudDelivered(s.delivered.map((r) => r.novelId));
    expect(getPendingRetreats()).toEqual([]);
  });

  it("这台算不出指纹那本（`contentHash` 是空）⇒ 直接划掉：这句话永远说不出口，留在账上只会重试到永远", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    enqueuePendingLeave("n4", "");
    expect(getPendingCloudHalves(), "没有指纹就没有云上那半句可说").toEqual([]);
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingRetreats(), creds);
    expect(s.delivered.map((r) => r.novelId)).toEqual(["n4"]);
    expect(cellKeys(CLOUD_NOTES_KIND), "说不出口 ≠ 替它猜一本摘掉").toEqual([HASH]);
  });

  it("旧格式那本账（`string[]`，只有后端那半句）读出来就能用：云上那半句直接算说完", async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(["legacy-1", "legacy-2"]));
    putCell(CLOUD_NOTES_KIND, HASH);
    expect(getPendingCloudHalves(), "旧行没有指纹，不该被这一只手捡起来").toEqual([]);
    expect(getPendingRetreats().map((r) => r.novelId)).toEqual(["legacy-1", "legacy-2"]);
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingRetreats(), creds);
    expect(s.delivered.map((r) => r.novelId)).toEqual(["legacy-1", "legacy-2"]);
    expect(fake.calls, "旧行一个字都不该发到云上").toHaveLength(0);
  });

  it("闸挡掉那一趟 ⇒ `held` 是整份，账上一行都不许划（那句话只是此刻不能说，不是说完了）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    enqueuePendingLeave("n5", HASH);
    await saveCloudConfig({ enabled: false });
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingCloudHalves());
    expect({ skipped: s.skipped, delivered: s.delivered.length, held: s.held.map((r) => r.novelId) }).toEqual({ skipped: "off", delivered: 0, held: ["n5"] });
    markCloudDelivered(s.delivered.map((r) => r.novelId));
    expect(getPendingRetreats().map((r) => r.novelId)).toEqual(["n5"]);
    expect(fake.calls).toHaveLength(0);
  });

  it("只说完后端那半句 ⇒ 行还留着，而云上那半句照样得补：两位各记各的", async () => {
    putCell(CLOUD_NOTES_KIND, HASH);
    enqueuePendingLeave("n6", HASH);
    clearPendingLeave("n6");
    expect(getPendingRetreats().map((r) => r.novelId), "只划了一半，整行还得留着（云上那句还没说出口）").toEqual(["n6"]);
    expect(JSON.parse(localStorage.getItem(PENDING_KEY) || "[]"), "localStorage 里那一行还在，只是 `leaveSent:true`").toEqual([
      { novelId: "n6", contentHash: HASH, leaveSent: true, cloudSent: false },
    ]);
    expect(getPendingCloudHalves().map((r) => r.novelId)).toEqual(["n6"]);
    const s = await replayRetreats({ cloudFetch: fake.fetchImpl }, getPendingCloudHalves(), creds);
    markCloudDelivered(s.delivered.map((r) => r.novelId));
    expect(getPendingRetreats(), "两位都划完才许消失").toEqual([]);
  });
});
