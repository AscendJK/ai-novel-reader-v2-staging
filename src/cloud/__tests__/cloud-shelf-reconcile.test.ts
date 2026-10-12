/**
 * 判据 R7／R8｜㊀-C 云端对账（口径 ㊀，制作人 2026-10-12 深夜拍「比对取代送达」；10-12 夜半「开始云批次，可以动云」）。
 *
 * 这一只手是**整个云端层唯一会删东西的一只**，所以判据的重心全在"射程"上，不在"能不能删"上。
 * 六格各自有一支能红的臂，缺任何一支那一格就靠自觉：
 * 1. 只摘**这台书架外**那些格，在册那一本五类一个字不动（多摘＝把读者正在读的那本从云上打掉）。
 * 2. **`preferences` 不在射程**：那一格不属于任何一本书，按"不在册就摘"会把口味整套清掉。
 * 3. **软删的格也一起摘**（㉝③ 那批日子里写进去的墓碑）——列那一发漏了 `includeDeleted` 就留下一格永远不会再被摘的孤儿。
 * 4. **别人名下那一格一个字不动**（㊀-D 红线）：桩按 `owner_id` 筛，这一臂同时是"那一发的射程真由主键圈住"的证据。
 * 5. **三道护栏各一支**：空书架、书架上有没记指纹的行、闸（开关／没登录＝一发都不出去）。
 * 6. **2xx 不等于删动了**：桩回 `200 []` 而行还留着时，账要记成"没落地"、界面那句要喊出来（坑 81／217）。
 *
 * ⚠ 未判（写清楚，别让"这一档有测试了"盖住）：
 * - **真云上那两臂**（同一账号两台的时序 + 普通账号删池子那一发被拒）由制作人另批，不在这一档。
 * - **挂点**（`BookSelect.scanCloud` 那一发）在这档没有直接判据：界面层那一条要的是"点了『读取云端书库』之后
 *   回执里那句话出来了"，而这一发的绿现在只有静态那两条（`cloud-enable-gate` 的出口清单＋"只有书架一只 import"），
 *   少一只按钮不红、只少一句实话——按坑 93 记成**少牙**，不许当判过。
 * - **桶里那只对象与 `cloud_books` 那一行**在真云上删不删得动，这一档判不了（桩压根拒 DELETE）；
 *   那一格由 `cloud-no-user-facing-delete.test.ts` 钉在源码上。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel, setNovelContentHash } from "@/db/repositories";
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
  type CloudSession,
} from "../client";
import { clearCloudSession, saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import { CLOUD_SHELF_KINDS, purgeCloudBookCells, purgeCloudBookCellsText, reconcileCloudShelf, reconcileCloudShelfText } from "../reconcile";

const USER = "reconcile-user";
const NOW = Date.parse("2026-10-12T10:00:00.000Z");
/** 在册那本（这台书架上有）与不在册那本（删过／这台没要过）——两本的指纹都得是 64 字符那种形状才测得出"按指纹对" */
const HASH_ON = "a".repeat(64);
const HASH_OFF = "b".repeat(64);
/** 另一个账号（㊀-D 那一臂的乙）：假云按 `owner_id` 筛，所以这一枚只要不是 `FAKE_ACCOUNT.sub` 就够 */
const OTHER_SUB = "22222222-2222-2222-2222-222222222222";

let fake: FakeCloud;
let cfg: CloudConfig;
let session: CloudSession;

const deleteCalls = () => fake.calls.filter((c) => c.method === "DELETE");
const cellKeys = (kind: CloudDataKind, owner: string = FAKE_ACCOUNT.sub) =>
  fake.dataRows().filter((r) => r.kind === kind && r.owner_id === owner).map((r) => r.key).sort();

async function seedShelfNovel(novelId: string, contentHash?: string) {
  await saveNovel({
    id: novelId, title: `《${novelId}》`, author: "作者", fileName: `${novelId}.txt`, fileFormat: "txt",
    totalChars: 100, chapterCount: 1, createdAt: NOW, updatedAt: NOW,
    chapters: [{ id: `${novelId}-ch0`, novelId, index: 0, title: "第一章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  if (contentHash) await setNovelContentHash(novelId, contentHash);
}

/** 往云上摆一格（绕网络那一发，直接摆桩里那张表） */
function putCell(kind: CloudDataKind, key: string, owner?: string) {
  fake.putData({ kind, key, json: { items: [] }, owner_id: owner, updated_at: "2026-10-12T09:00:00.000Z" });
}

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const udb = getUserDB();
  await Promise.all([udb.novels.clear(), udb.chapters.clear(), udb.summaries.clear(), udb.notes.clear(), udb.maps.clear(), udb.graphs.clear()]);
  await sharedDB.settings.clear();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 R7｜射程：只摘这台书架外那些格，一格都不许多", () => {
  it("在册那本五类都不动，不在册那本五类各摘一格（五发 DELETE，一发不多）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    for (const kind of CLOUD_SHELF_KINDS) {
      putCell(kind, HASH_ON);
      putCell(kind, HASH_OFF);
    }
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("done");
    expect(s.asked).toBe(5);
    expect(s.dropped).toBe(5);
    for (const kind of CLOUD_SHELF_KINDS) {
      expect(cellKeys(kind), `${kind} 那一类摘多了或摘漏了`).toEqual([HASH_ON]);
    }
    expect(deleteCalls()).toHaveLength(5);
    expect(reconcileCloudShelfText(s)).toContain("云上摘掉 5 格");
  });

  it("`preferences` 那一格不属于任何一本书 ⇒ 压根不在射程里（它的 `key` 是 `global`，按『不在册就摘』会把口味整套清掉）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_PREFERENCES_KIND, CLOUD_PREFS_KEY);
    putCell(CLOUD_PROGRESS_KIND, HASH_OFF);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.dropped).toBe(1);
    expect(cellKeys(CLOUD_PREFERENCES_KIND)).toEqual([CLOUD_PREFS_KEY]);
    expect(deleteCalls().some((c) => decodeURIComponent(c.url).includes(`kind=eq.${CLOUD_PREFERENCES_KIND}`)), "那一类连列都不许列").toBe(false);
  });

  it("在册那一本的那格**即使已经被软删**也不许被摘（它是这台要的那本，摘了就没法换回）；不在册那本的墓碑要一起摘", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_OFF);
    fake.softDeleteData(CLOUD_NOTES_KIND, HASH_ON);
    fake.softDeleteData(CLOUD_NOTES_KIND, HASH_OFF);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("done");
    // 列那一发漏了 `includeDeleted` 就看不见这枚墓碑 ⇒ 它会永远留在云上（㉝③ 那批日子写的那一格）
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH_ON]);
    expect(fake.dataRows().find((r) => r.kind === CLOUD_NOTES_KIND && r.key === HASH_ON)?.deleted).toBe(true);
  });

  it("别人名下那一格一个字不动（㊀-D 红线）：同一枚指纹、同一类，乙那一格照旧留着", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_OFF);
    putCell(CLOUD_NOTES_KIND, HASH_OFF, OTHER_SUB);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.dropped).toBe(1);
    expect(cellKeys(CLOUD_NOTES_KIND, OTHER_SUB)).toEqual([HASH_OFF]);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([]);
  });

  it("25 枚不在册的指纹分两批发（键是 64 字符，一次全塞进查询串会顶到网关那一档）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    const off = Array.from({ length: 25 }, (_, i) => `${i.toString(16).padStart(2, "0")}${HASH_OFF.slice(2)}`);
    for (const key of off) putCell(CLOUD_NOTES_KIND, key);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.dropped).toBe(25);
    expect(deleteCalls().filter((c) => c.url.includes(`kind=eq.${CLOUD_NOTES_KIND}`))).toHaveLength(2);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([]);
  });

  it("那一发只打 `cloud_data`：桶里那只对象与 `cloud_books` 那一行连碰都不碰（㉝／㊀-E 的行为臂，静态那条钉源码）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_SUMMARIES_KIND, HASH_OFF);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.dropped).toBe(1);
    for (const c of deleteCalls()) {
      expect(c.path).toContain("/rest/v1/cloud_data");
      expect(c.path).not.toContain("cloud_books");
      expect(c.path).not.toContain("/storage/v1");
    }
  });

  it("全都在册＝没东西可摘 ⇒ 一发 DELETE 都不发，界面那句话也不说", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_ON);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("done");
    expect(s.asked).toBe(0);
    expect(s.dropped).toBe(0);
    expect(deleteCalls()).toHaveLength(0);
    expect(reconcileCloudShelfText(s)).toBe("");
  });
});

describe("判据 R7B｜三道护栏：宁可这一趟不对账，也不许误摘", () => {
  it("空书架不对账（刚被浏览器清过库的那一趟不许替这台决定「全都不要了」）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_OFF);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("skipped");
    expect(s.why).toBe("empty_shelf");
    expect(deleteCalls()).toHaveLength(0);
    expect(fake.dataRows()).toHaveLength(5);
    expect(reconcileCloudShelfText(s)).toContain("这台书架是空的");
  });

  it("书架上有没记指纹的行 ⇒ 不对账：那本旧版导的书在清单里没有指纹，照清单对账会把这台正在读的那本从云上摘掉", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    await seedShelfNovel("novel-legacy"); // 旧版那一扇门导的那本：有行、没 `contentHash`
    putCell(CLOUD_NOTES_KIND, HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_OFF);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("skipped");
    expect(s.why).toBe("unhashed_shelf");
    expect(s.unhashed).toBe(1);
    expect(s.shelfBooks).toBe(1);
    expect(deleteCalls()).toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH_ON, HASH_OFF]);
    const text = reconcileCloudShelfText(s);
    expect(text).toContain("1 本没记内容指纹");
    // 出路要说出来，不然读者只会看见"以这台为准"却永远对不上账
    expect(text).toContain("指认原文件");
  });

  it("总开关关着／本机没会话 ⇒ 一发请求都不出去（⑩／㉒）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_OFF);
    await saveCloudConfig({ enabled: false });
    const off = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(off.why).toBe("off");
    // 开关关着与没登录那两句界面上都不重复念（`scanCloud` 自己已经喊过一次）
    expect(reconcileCloudShelfText(off)).toBe("");
    await saveCloudConfig({ enabled: true });
    await clearCloudSession();
    const out = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(out.why).toBe("signed_out");
    expect(reconcileCloudShelfText(out)).toBe("");
    expect(deleteCalls()).toHaveLength(0);
  });
});

describe("判据 R7C｜没落地的那种红要说准，不许记成删完了", () => {
  it("云端回 200 而 0 行（行还留着）⇒ 记成「没交回来」，界面那句必须喊出来", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_OFF);
    fake.setOptions({ dataDeleteEmpty: true });
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("done");
    expect(s.asked).toBe(5);
    expect(s.dropped).toBe(0);
    expect(fake.dataRows()).toHaveLength(5); // 一行都没少
    const text = reconcileCloudShelfText(s);
    expect(text).toContain("云端一格都没交回来");
    expect(text).not.toContain("云上摘掉");
  });

  it("策略没配那种红要说准是**哪一类**，而且已经摘掉的那些格数不许藏（五类各走各的，一类红不挡另外四类）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_OFF);
    fake.setOptions({ dataWriteForbidden: true });
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("failed");
    expect(s.failedKind).toBe(CLOUD_PROGRESS_KIND);
    expect(s.reason).toBe("policy_missing");
    expect(s.dropped).toBe(0);
    const text = reconcileCloudShelfText(s);
    expect(text).toContain("进度");
    expect(text).toContain("策略");
  });

  it("这台读不出自己的库 ⇒ 红算在这台头上，云上那几格一个字都不动", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_OFF);
    // 打断的必须是这只手**真读的那一格**（`readShelf` 走的是 `novels.toArray()`），
    // 拿别的表去演＝红的是我的桩打错地方（同 `cloud-cell.test.ts` 那一臂的教训，坑 137）
    const db = getUserDB() as unknown as { novels: { toArray: () => Promise<unknown> } };
    const real = db.novels.toArray.bind(db.novels);
    db.novels.toArray = async () => { throw new Error("这台机器读不出自己的库（台架打断）"); };
    let s;
    try {
      s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    } finally {
      db.novels.toArray = real;
    }
    expect(s.status).toBe("failed");
    expect(s.reason).toBe("local");
    expect(deleteCalls()).toHaveLength(0);
    expect(reconcileCloudShelfText(s)).toContain("这台机器读不出自己的书架");
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH_OFF]);
  });
});

describe("判据 R8｜这只手自己的形状（静态那一族判不了的两格）", () => {
  it("五类里没有 `preferences`，也没有第四期那种新名字（清单就是这一份，多一枚＝射程变宽）", () => {
    expect([...CLOUD_SHELF_KINDS]).toEqual([
      CLOUD_PROGRESS_KIND, CLOUD_NOTES_KIND, CLOUD_SUMMARIES_KIND, CLOUD_MAPS_KIND, CLOUD_GRAPHS_KIND,
    ]);
  });

  it("keys 为空时 `dropCloudCells` 那一发压根不发（护栏走到云端时不许留下一次空 DELETE）", async () => {
    await seedShelfNovel("novel-on", HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_ON);
    const s = await reconcileCloudShelf({ cloudFetch: fake.fetchImpl });
    expect(s.asked).toBe(0);
    expect(deleteCalls()).toHaveLength(0);
  });
});

/**
 * 判据 R9｜**丙**：点『取回』把那本正文放回这台的那一刻，把这一本在云上属于我的那五格一起摘掉
 * （制作人 2026-10-12 午「选丙」）。
 *
 * 为什么比对那一趟不够、要单独补这一只手：`reconcileCloudShelf` 只在"这本**不在**这台书架上"时摘它，
 * 而『取回』干的正是把它放回书架。两趟真云实测（`docs/书架退仓设计.md` §17）量到的形状是
 * 「删掉 → 点『取回』拿到正文 → 下一次『读取云端书库』把笔记／地图／图谱整格当**新增**搬回来」，
 * 连另一台**没动过**的那叠也一样回来。㊀-A 说除池子里那本原文都以这台为准，而这台已经把它删过一回了，
 * 所以那五格要在这本回到架上之前了结，而不是留一条"看你先点哪一下"的缝。
 *
 * 牙的重心全在射程上（与 R7 同一条）：只 `cloud_data` 里我自己名下、`key`＝这本的字节指纹那五格。
 *
 * 刀账（2026-10-12 午，`%TEMP%\anr-cloud-probe\20-丙刀账.mjs`，六把各跑一次、每把都验过还原逐字节相同，
 * 基线与收尾都是 61 条全绿）：摘掉『取回』里那一发 → **红 3**；列的时候不按指纹筛＋删的时候按列回来的所有
 * key 删 → **红 2**；云上没格也照样发 DELETE → **红 1**；列那一发漏 `includeDeleted` → **红 1**；
 * 把"2xx 而 0 行"那句写成成功 → **红 1**；那一发红却一声不吭 → **红 2**。
 * ⚠ **有一把没红**：把 `preferences` 加进这一只手扫的那一圈 ⇒ 61 条全绿。原因不是判据写错了，是
 * 那一格的 `key` 是固定字面 `global`，而这一只手按**那一枚指纹**打，压根打不到它——所以本档那两句
 * "口味那一格不许被带走"在这一只手上是**恒真**（按坑账 178 点名：它不是牙，是形状说明）。
 * preferences 真正的牙在对账那一只手（R7 第 2 条：按书架对账时 `global` 不在册，漏了那道排除就把整套口味摘掉）。
 */
describe("判据 R9｜丙：取回那一发之后把这本那五格摘掉，射程与 ㊀-C 同宽", () => {
  it("五类各摘一格（恰好五发 DELETE，全打 `cloud_data`），别的 key 与 `preferences` 那一格一个字不动", async () => {
    for (const kind of CLOUD_SHELF_KINDS) {
      putCell(kind, HASH_ON);
      putCell(kind, HASH_OFF);
    }
    putCell(CLOUD_PREFERENCES_KIND, CLOUD_PREFS_KEY);
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect({ status: s.status, dropped: s.dropped }).toEqual({ status: "done", dropped: 5 });
    for (const kind of CLOUD_SHELF_KINDS) expect(cellKeys(kind), `${kind} 那一类没摘干净`).not.toContain(HASH_ON);
    expect(cellKeys(CLOUD_NOTES_KIND), "点名摘这一本，不许把另一本也带走").toEqual([HASH_OFF]);
    expect(cellKeys(CLOUD_PREFERENCES_KIND), "口味那一格不属于任何一本书").toEqual([CLOUD_PREFS_KEY]);
    expect(deleteCalls()).toHaveLength(5);
    expect(deleteCalls().every((c) => c.path.includes("/rest/v1/cloud_data"))).toBe(true);
    expect(purgeCloudBookCellsText(s)).toContain("摘掉 5 格");
  });

  it("别人名下同一枚 key 那一格照旧在（㊀-D：那一发的射程由主键圈住，账只数自己交回来的）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH_ON);
    putCell(CLOUD_NOTES_KIND, HASH_ON, OTHER_SUB);
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect(s.dropped, "云端只交回我自己那一格").toBe(1);
    expect(cellKeys(CLOUD_NOTES_KIND, OTHER_SUB)).toEqual([HASH_ON]);
  });

  it("这一本在云上压根没格 ⇒ 一句话都不喊；正控：有格时那句要非空（坑 115）", async () => {
    const none = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect({ dropped: none.dropped, 那句: purgeCloudBookCellsText(none) }).toEqual({ dropped: 0, 那句: "" });
    putCell(CLOUD_MAPS_KIND, HASH_ON);
    const one = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect(one.dropped).toBe(1);
    expect(purgeCloudBookCellsText(one), "上面那条的「空」要有这一条撑着").toContain("摘掉 1 格");
  });

  it("那一格是墓碑（㉝③ 那批日子里写的软删）⇒ 一起摘，不许留下一格永远打不中的孤儿", async () => {
    // `dropCloudCells` 那一发的查询串里没有 `deleted=is.false`（`client.ts:679`），所以摘得动；
    // 但**列**那一发漏了 `includeDeleted` 就压根看不见它 ⇒ `asked=0` ⇒ 那一发压根不发（刀 KP7 红在这一句）
    fake.putData({ kind: CLOUD_NOTES_KIND, key: HASH_ON, json: { items: [] }, deleted: true });
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect(s.dropped, "墓碑也是这台不要这本的一格").toBe(1);
    expect(fake.dataRows().filter((r) => r.key === HASH_ON), "摘完要一行不剩").toEqual([]);
  });

  it("云端回 200 而 0 行 ⇒ 不许写成「已摘」，界面那句要喊「没摘掉」（坑 81／217）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_ON);
    fake.setOptions({ dataDeleteEmpty: true });
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect(s.dropped).toBe(0);
    expect(fake.dataRows(), "一行都没少").toHaveLength(5);
    expect(purgeCloudBookCellsText(s)).toContain("没摘掉");
  });

  it("那一发红了一半 ⇒ 点名是哪一类，而已经摘掉的那几格不许藏（五类各走各的）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) putCell(kind, HASH_ON);
    fake.setOptions({ dataWriteForbidden: true });
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg, session }, HASH_ON);
    expect(s.status).toBe("failed");
    expect(s.failedKind).toBe(CLOUD_PROGRESS_KIND);
    expect(purgeCloudBookCellsText(s)).toContain("没摘掉");
  });

  it("配置不成 ⇒ 一发都不出去，云上那格照旧（这一只手自己也要过 `dropCloudCells` 那道闸）", async () => {
    putCell(CLOUD_NOTES_KIND, HASH_ON);
    const s = await purgeCloudBookCells({ cloudFetch: fake.fetchImpl }, { cfg: { ...cfg, publishableKey: "" }, session }, HASH_ON);
    expect(s.status).toBe("failed");
    expect(deleteCalls()).toHaveLength(0);
    expect(cellKeys(CLOUD_NOTES_KIND)).toEqual([HASH_ON]);
  });
});
