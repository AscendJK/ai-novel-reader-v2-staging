/**
 * 期末＝偏好上云／下云（口径 ①／②甲（改写 ㉜）／㉛ ＋ 制作人 2026-10-11 拂晓拍的**甲甲甲**，文档 §58）。
 *
 * 形状与三期同格（**一格装一份、冲突整包换**），因为口味本身就是互相咬着的：字号配行距、引擎配音色，
 * 逐格并会拼出一套谁都没挑过的组合。两格不一样：`key` 是固定字面 `global`（不属于任何一本书），
 * 本机那一份在 localStorage 而不是 Dexie（所以这一层没有 `novelId`，也没有墓碑——界面上压根没有
 * 「删除我的口味」那颗按钮，推那一发永远不带 `deleted`）。
 *
 * 这一档判那五格：
 * 1. **两道闸＋空口味**（⑩／㉞／①甲）：开关关着／没登录／这台压根没挑过 ⇒ 一发都不许出去。
 *    第三那一格不只是省一次公网：**空快照推出去会把云上那一格抹成空的**，对面下一次取回就没口味了。
 * 2. **送出去的那一发**（②甲＋㉓＋㊱）：`key=global`、没有 `arrived_at`、没有 `deleted`、
 *    正文里**一个字节都不许有设备级那两枚与凭证那一族**——白名单是结构上的闸，这里按字面量钉它真的拦住了。
 * 3. **整包换不许静默**（甲）：云上那套赢 ⇒ 本机换成云上那套，**同时**被换掉那套留在本机（判据同时钉两份都在）。
 * 4. **取回那一趟不许反推**（§57.6 那条设计事实＋甲第 2 条的前半）：取完不许多一发 POST，
 *    也不许把水位写歪——下一次同内容的推该判成 `unchanged`，否则"取回一次＝把对面顶回去一次"。
 * 5. **形状不认识／那把钟离谱 ⇒ 一个字都不动**：宁可说 `unknownShape`，也不能拿 `{}` 猜一套默认口味盖掉本机。
 *
 * ⚠ 未判（写清楚，别让「这一档有测试了」盖住）：
 * - **屏幕上那个字号真变了**在浏览器档（BC29）；jsdom 这一档只能判到 store 里那一份。
 * - **同人两台并发写同一格**（老账，三期也还没在真云量过）。
 * - **挂点**（谁排队、什么时候取）由 `cloud-prefs-hooks-wired.test.ts` 那份静态清单钉。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { sharedDB } from "@/db/database";
import { prefStorageKey, readPrefsClock, readPrefsFork, readPrefsSnapshot, PREFS_TTS_KEY } from "@/lib/prefs";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import type { CloudConfig, CloudSession } from "../client";
import { clearCloudSession, saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import {
  CLOUD_PREFS_LABEL,
  clearPrefsSchedule,
  prefsForkTakeText,
  prefsForkText,
  prefsPullText,
  prefsRestoreText,
  prefsSupersededText,
  pullCloudPrefs,
  pushPrefs,
  restoreSupersededPrefs,
  takeCloudPrefsFork,
} from "../prefs";

const USER = "prefs-user";
const NOW_A = Date.parse("2026-10-11T01:00:00.000Z");
const NOW_B = Date.parse("2026-10-11T02:00:00.000Z");
const NOW_C = Date.parse("2026-10-11T03:00:00.000Z");
const ARRIVED_OK = "2026-10-11T02:59:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
/** `lib/prefs.ts` 里那把私有的钟键名：这一档要摆"本机这一套是哪一刻挑的"，只能按名写 */
const CLOCK = "novel-reader-prefs-at";
const SUPERSEDED = "novel-reader-prefs-superseded";
/** 并发那一格的两枚本机记录（P-S5）：云上那套的存根＋这台认定"云上装的是哪一套"那枚锚 */
const FORK = "novel-reader-prefs-fork";
const KNOWN = "novel-reader-prefs-known";
const THEME = "novel-reader-theme";
const FONT = "novel-reader-font-size";
const OFFLINE = "novel-reader-offline-mode";
const DEBUG = "novel-reader-debug";

let fake: FakeCloud;
let cfg: CloudConfig;
let session: CloudSession;

const posts = () => fake.calls.filter((c) => c.method === "POST" && c.path.includes("/rest/v1/cloud_data"));
const dataCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data"));
const body = () =>
  JSON.parse(fake.lastBody("POST")) as {
    kind: string; key: string;
    json: { v: number; data: Record<string, string>; updatedAt: number };
    updated_at: string; arrived_at?: string; deleted?: boolean;
  };

/** 摆本机这一套（`writePref` 盖的是 `Date.now()`，台架要的是可对拍的常数 ⇒ 直接按名写再补钟） */
async function seedLocal(data: Record<string, string>, clockMs: number): Promise<void> {
  for (const [key, value] of Object.entries(data)) localStorage.setItem(prefStorageKey(key), value);
  localStorage.setItem(prefStorageKey(CLOCK), String(clockMs));
}

/** 往云上摆那一格（绕开发射手，造"另一台已经写过"那个现场） */
function seedCloud(data: Record<string, string>, updatedAt: number): void {
  fake.putData({
    kind: "preferences", key: "global",
    json: { v: 1, data, updatedAt },
    updated_at: new Date(updatedAt).toISOString(),
    arrived_at: ARRIVED_OK,
  } as never);
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  await sharedDB.settings.clear();
  clearPrefsSchedule();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("判据 P-S1｜两道闸与空口味：一发都不许出去（⑩／㉞／①甲）", () => {
  it("开关关着＝零请求，落点 skipped(off)", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    await saveCloudConfig({ ...cfg, enabled: false });
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "skipped", why: "off" });
    expect(await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).toEqual(expect.objectContaining({ status: "skipped", why: "off" }));
    expect(fake.calls).toHaveLength(0);
  });

  it("没登录＝零请求，落点 skipped(signed_out)", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    await clearCloudSession();
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "skipped", why: "signed_out" });
    expect(await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).toEqual(expect.objectContaining({ status: "skipped", why: "signed_out" }));
    expect(fake.calls).toHaveLength(0);
  });

  it("这台压根没挑过口味＝不推（空快照推出去会把云上那一格抹成空的，对面下次取回就没口味了）", async () => {
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "skipped", why: "empty" });
    expect(dataCalls()).toHaveLength(0);
    expect(fake.dataRows()).toEqual([]);
    // 正向对照臂：同一只假云、同一趟会话，挑过一次就发得出去——上面那两个 0 才是"空"挡的，不是桩坏了
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    expect(posts()).toHaveLength(1);
  });

  it("内容没变不重发；只抬钟（这台下完模型那种写入）也不算新的一套", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "unchanged" });
    localStorage.setItem(prefStorageKey(CLOCK), String(NOW_B));
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl }), "钟一抬就算新的一套 ⇒ 每次 saveSettings 都多发一发公网").toEqual({ status: "unchanged" });
    await seedLocal({ [FONT]: "22" }, NOW_C);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    expect(posts()).toHaveLength(2);
  });
});

describe("判据 P-S2｜送出去的那一发（②甲改写 ㉜＋①甲白名单＋②不许自填到达时刻）", () => {
  it("kind=preferences、key=global（不按书）、json.v=1、行上那把钟＝那一套自己的时刻", async () => {
    await seedLocal({ [THEME]: "dark", [FONT]: "22" }, NOW_A);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    const sent = body();
    expect(sent.kind).toBe("preferences");
    expect(sent.key, "偏好不属于任何一本书：拿书名或指纹当 key 会把一份口味挂到某本书上").toBe("global");
    expect(sent.json.v).toBe(1);
    expect(sent.json.data).toEqual({ [THEME]: "dark", [FONT]: "22" });
    expect(sent.json.updatedAt).toBe(NOW_A);
    expect(Date.parse(sent.updated_at), "行上那把与 json 里那把同源，对面比的就是它").toBe(NOW_A);
    expect("deleted" in sent, "这一类没有要传播的删除：送了那格会把云上那一行翻成墓碑").toBe(false);
    expect("arrived_at" in sent, "②：那一列由云端触发器盖").toBe(false);
  });

  it("设备级那两枚与凭证那一族即便本机有值也不出现在正文里（白名单不是黑名单）", async () => {
    localStorage.setItem(OFFLINE, "true");
    localStorage.setItem(DEBUG, "true");
    localStorage.setItem(`api-providers:${USER}`, JSON.stringify({ apiKey: "sk-绝不上云" }));
    localStorage.setItem(`cloud-config:${USER}`, "https://那朵云.invalid");
    localStorage.setItem(PREFS_TTS_KEY, "不该被读到");
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    const raw = fake.lastBody("POST");
    expect(raw.includes(THEME), "正向对照臂：正文压根是空的＝下面那四条否定判据是假的").toBe(true);
    for (const forbidden of [OFFLINE, DEBUG, "api-providers", "cloud-config", "sk-绝不上云", "那朵云.invalid"]) {
      expect(raw, `${forbidden} 跟着上云了`).not.toContain(forbidden);
    }
  });

  it("朗读那只 blob 里的 modelDownloaded 不在正文里（别的字段照旧在）", async () => {
    await seedLocal({ [PREFS_TTS_KEY]: JSON.stringify({ engine: "zipvoice", modelDownloaded: true }) }, NOW_A);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    const data = body().json.data[PREFS_TTS_KEY];
    expect(JSON.parse(data).engine).toBe("zipvoice");
    expect(fake.lastBody("POST"), "「这台下过模型」跟过去会让对面白等一个大文件").not.toContain("modelDownloaded");
  });
});

describe("判据 P-S3｜取回：整包换不许静默、本机更新盖不动、形状不认识就不动", () => {
  it("云上那套更新 ⇒ 整包落本机，被换掉那套留在本机（两份都得在，甲第 1 条）", async () => {
    await seedLocal({ [THEME]: "light", [FONT]: "18" }, NOW_A);
    seedCloud({ [THEME]: "dark", [FONT]: "30" }, NOW_B);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect(s.status).toBe("done");
    expect(s.applied).toBe(2);
    expect(s.replaced).toBe(1);
    expect(s.superseded).toBe(1);
    expect(readPrefsSnapshot().data).toEqual({ [THEME]: "dark", [FONT]: "30" });
    const back = JSON.parse(String(localStorage.getItem(prefStorageKey(SUPERSEDED)))) as { data: Record<string, string>; from: string };
    expect(back.data, "界面上那句「还留着」要有东西撑着").toEqual({ [THEME]: "light", [FONT]: "18" });
    expect(back.from).toBe("cloud");
    expect(localStorage.getItem(prefStorageKey(CLOCK)), "落回来照云上那一套自己的时刻，刷成现在会把对面顶回去").toBe(String(NOW_B));
  });

  it("本机这一套更新 ⇒ kept，本机一个字不动、也不造留手", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_B);
    seedCloud({ [THEME]: "light" }, NOW_A);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ kept: s.kept, applied: s.applied, superseded: s.superseded }).toEqual({ kept: 1, applied: 0, superseded: 0 });
    expect(localStorage.getItem(prefStorageKey(THEME))).toBe("dark");
    expect(localStorage.getItem(prefStorageKey(SUPERSEDED))).toBeNull();
  });

  it("本机从没挑过 ⇒ 落下来但不算「被换掉」（没东西被换掉，别造一句假话）", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_B);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ applied: s.applied, replaced: s.replaced, superseded: s.superseded }).toEqual({ applied: 1, replaced: 0, superseded: 0 });
    expect(prefsSupersededText()).toBe("");
  });

  it("云上那一行是软删 ⇒ 不取（这一类没有删除要传播，取回走默认过滤）＋正向对照：同一只桩没删的那一行取得到", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_B);
    expect((await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).applied).toBe(1);
    fake.softDeleteData("preferences", "global");
    fake.calls.length = 0;
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect(s.applied).toBe(0);
    expect(fake.calls.filter((c) => c.method === "GET" && c.url.includes("deleted=is.false")), "少了那道过滤＝翻成墓碑的那一行会被取回来").toHaveLength(1);
  });

  it("形状不认识 ⇒ 一个字都不动（不许拿 {} 猜一套默认口味盖掉本机）", async () => {
    await seedLocal({ [THEME]: "light" }, NOW_A);
    fake.putData({ kind: "preferences", key: "global", json: { v: 2, data: { [THEME]: "dark" }, updatedAt: NOW_B }, updated_at: new Date(NOW_B).toISOString(), arrived_at: ARRIVED_OK } as never);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ unknownShape: s.unknownShape, applied: s.applied }).toEqual({ unknownShape: 1, applied: 0 });
    expect(localStorage.getItem(prefStorageKey(THEME))).toBe("light");
    expect(prefsPullText(s)).toContain("形状不认识");
    for (const bad of [{ v: 1, data: [], updatedAt: NOW_B }, { v: 1, updatedAt: NOW_B }, { v: 1, data: { [THEME]: 3 }, updatedAt: NOW_B }, { v: 1, data: { [THEME]: "x" }, updatedAt: 0 }]) {
      fake.putData({ kind: "preferences", key: "global", json: bad, updated_at: new Date(NOW_B).toISOString(), arrived_at: ARRIVED_OK } as never);
      expect((await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).unknownShape).toBe(1);
      expect(localStorage.getItem(prefStorageKey(THEME))).toBe("light");
    }
  });

  it("㉛ 那台设备的钟离谱 ⇒ 按云端到达时刻算，本机不动", async () => {
    // 本机比云端**到达**那一刻还新（02:59），但比那台设备自己声称的（未来三天）旧：
    // 拿那把离谱的钟一比，本机那份会被换掉——这一条钉的就是"离谱的那把不参与比大小"
    await seedLocal({ [THEME]: "light" }, NOW_C);
    // 行上那把跑到未来三天，与到达时刻对不上 ⇒ 整格改用 arrived
    fake.putData({
      kind: "preferences", key: "global",
      json: { v: 1, data: { [THEME]: "dark" }, updatedAt: NOW_A + 3 * DAY },
      updated_at: new Date(NOW_A + 3 * DAY).toISOString(), arrived_at: ARRIVED_OK,
    } as never);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl, now: NOW_C });
    expect({ absurd: s.absurd, kept: s.kept, applied: s.applied }).toEqual({ absurd: 1, kept: 1, applied: 0 });
    expect(localStorage.getItem(prefStorageKey(THEME))).toBe("light");
    expect(prefsPullText(s)).toContain("差得离谱");
  });

  it("取回那一趟不许往云上推，也不许让下一次同内容的推变成第二发", async () => {
    await seedLocal({ [THEME]: "light" }, NOW_A);
    seedCloud({ [THEME]: "dark" }, NOW_B);
    expect((await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).applied).toBe(1);
    expect(posts(), "取回是读腿：多一发 POST＝把对面刚给的那套再推回去一遍").toHaveLength(0);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl }), "取回之后水位没记上＝立刻多发一发顶掉对面").toEqual({ status: "unchanged" });
    expect(posts()).toHaveLength(0);
  });

  it("连取两次：第二趟压根没动什么 ⇒ 书架那一栏不会多出第二句", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_B);
    expect((await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).applied).toBe(1);
    const again = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ applied: again.applied, unknownShape: again.unknownShape }).toEqual({ applied: 0, unknownShape: 0 });
    // `BookSelect.tsx` 那一栏的触发式用的就是这两枚计数（与三期同形：`kept` 不算一句新信息）。
    // 这里判的是**那两枚数**，不是 `prefsPullText` 的返回值——把 `kept` 也算进触发式，第二趟就会盖掉前一句。
    expect(again.status === "done" && again.applied + again.unknownShape > 0).toBe(false);
    // 真没动什么的那一份汇总，文案自己就得是空串（不许靠组件猜）
    expect(prefsPullText({ ...again, status: "done", applied: 0, replaced: 0, kept: 0, absurd: 0, superseded: 0, unknownShape: 0 })).toBe("");
  });
});

describe("判据 P-S4｜一键换回（甲第 2 条：那一记手动决定算这台此刻的新选择）", () => {
  it("换回＝本机回到被换掉那套、钟刷成现在、并真的推上去；留手变成刚才在用那套", async () => {
    await seedLocal({ [THEME]: "light", [FONT]: "18" }, NOW_A);
    seedCloud({ [THEME]: "dark", [FONT]: "30" }, NOW_B);
    await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect(prefsSupersededText()).toContain(CLOUD_PREFS_LABEL);
    fake.calls.length = 0;
    // **不**把 `Date.now()` 钉住：假云的令牌是按真时钟发的，钉成台架那几把常数会当场把会话判成过期，
    // 红落在鉴权那一格而不是"刷没刷时刻"这一格。判"刷成现在"用"晚于这一趟开始的那一刻、且不等于留手那把旧钟"。
    const t0 = Date.now();
    const out = await restoreSupersededPrefs({ cloudFetch: fake.fetchImpl });
    expect(out.status).toBe("restored");
    expect(out.status === "restored" && out.pushed.status).toBe("pushed");
    expect(readPrefsSnapshot().data).toEqual({ [THEME]: "light", [FONT]: "18" });
    const sent = body();
    expect(Date.parse(sent.updated_at), "带着被换掉那套的旧时刻推回去，下一轮对面又把它换掉，那一记按钮白按").toBeGreaterThanOrEqual(t0);
    expect(Date.parse(sent.updated_at)).toBe(readPrefsClock());
    const back = JSON.parse(String(localStorage.getItem(prefStorageKey(SUPERSEDED)))) as { from: string; data: Record<string, string> };
    expect(back.from).toBe("back");
    expect(back.data).toEqual({ [THEME]: "dark", [FONT]: "30" });
    expect(prefsRestoreText(out)).toBe("");
  });

  it("没有留手＝不动本机、不打公网，那句实话得有（不许静默）", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    const out = await restoreSupersededPrefs({ cloudFetch: fake.fetchImpl });
    expect(out).toEqual({ status: "nothing" });
    expect(dataCalls()).toHaveLength(0);
    expect(localStorage.getItem(prefStorageKey(THEME))).toBe("dark");
    expect(prefsRestoreText(out)).toContain(CLOUD_PREFS_LABEL);
  });

  it("换回那一发红了 ⇒ 界面要说「本机换回了、云上还没」，不许静默", async () => {
    await seedLocal({ [THEME]: "light" }, NOW_A);
    seedCloud({ [THEME]: "dark" }, NOW_B);
    await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    await saveCloudConfig({ ...cfg, enabled: false });
    const out = await restoreSupersededPrefs({ cloudFetch: fake.fetchImpl });
    expect(out.status === "restored" && out.pushed.status).toBe("skipped");
    expect(localStorage.getItem(prefStorageKey(THEME)), "本机这一份要真的换回来").toBe("light");
    expect(prefsRestoreText(out)).toContain("云端开关是关的");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 并发那一格（制作人 2026-10-11 凌晨「并发那一格可以改」＝甲：只补可见性与出口，㉛ 那把钟一个字不改）
//
// 真云量到的那一形（文档 §57.5 第③格／§58.7）：同一账号两台各挑一套，两把钟一模一样 ⇒ 取回走 `kept`。
// 甲那句"不许静默"当时只挂在 `applyPrefsSnapshot` 那一条腿上，`kept` 走的恰是反面——症状是三样都没有：
// 留手那一格 absent、设置页那一行话没有、书架回执那句也没有（`BookSelect.tsx:534` 的触发式按
// `applied + unknownShape` 算，`kept` 天生不进那两枚）。于是那两台**永久分叉且零提示零出口**。
//
// `kept` 有两种模样，只看钟分不出来：
// - **云上那套就是这台自己上一次推上去的**（正常：我这台又改了两下还没推）⇒ 不许喊，喊了是假话；
// - **云上那套是别人放的**（真分叉）⇒ 要喊，还要给一只手能把云上那套换上本机。
// 分得开它们的只有 `known` 那一枚锚＝「这台认定云上那一格装的是哪一套」（推上去／取回来／换上云端那一份都刷它）。
//
// 两头都有臂：那条「不喊」是**负向**判据，它的正向对照是第一条（同一只桩、同一趟会话，换个现场就喊）——
// 只留「不喊」那一条，`prefsForkText()` 恒回空串也能绿（坑 115／155）。
// ─────────────────────────────────────────────────────────────────────────────

describe("判据 P-S5｜并发分叉要看得见、要有出口，而自己的旧版本在云上时不许乱喊", () => {
  it("云上那套不是这台放的 ⇒ 记下那一套、本机不动、零请求，那一行话不是空的", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_A);
    await seedLocal({ [THEME]: "light" }, NOW_A);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ kept: s.kept, applied: s.applied }).toEqual({ kept: 1, applied: 0 });
    expect(localStorage.getItem(prefStorageKey(THEME)), "㉛ 没改：这一支还是本机那份赢").toBe("light");
    expect(localStorage.getItem(prefStorageKey(SUPERSEDED)), "这一支压根没东西被换掉，不许造留手").toBeNull();
    const rec = JSON.parse(String(localStorage.getItem(prefStorageKey(FORK)))) as { data: Record<string, string>; updatedAt: number };
    expect(rec.data, "那一行话与那颗按钮都要有东西撑着").toEqual({ [THEME]: "dark" });
    expect(rec.updatedAt).toBe(NOW_A);
    expect(localStorage.getItem(FORK), "③甲：这一格也按用户一把，不许回写裸键").toBeNull();
    expect(prefsForkText()).toContain(CLOUD_PREFS_LABEL);
    expect(prefsSupersededText(), "「被换掉了」那一行不能提前出现（这一支没被换）").toBe("");
    expect(posts(), "看见≠动手：这一趟一发都不许出去").toHaveLength(0);
  });

  it("云上那套就是这台自己上一次推的 ⇒ 一个字都不喊（否则每次取回都喊一句假话）", async () => {
    // 这一臂要的是"设备那把戳可信"。`㉛` 那把钟是拿**这一行自己的两把戳**对表的（差过一天就当设备那把不可信，改拿云端盖的那把，
    // `src/cloud/progress.ts:184`），而假云的 `arrived_at` 走真实"现在" ⇒ 这两把戳必须钉在同一个钟上：
    // 写死日期会随墙钟漂——10-11 那两组常数在起跑十分钟后就还活着、第二天早上同一刻起就翻成 `clock:"arrived"` 而 `kept` 归 0（10-12 实测到的红）。
    const ownA = Date.now() - 2 * 3_600_000;
    const ownB = ownA + 3_600_000;
    await seedLocal({ [THEME]: "dark" }, ownA);
    expect(await pushPrefs({ cloudFetch: fake.fetchImpl })).toEqual({ status: "pushed" });
    // 这台又改了两下、那一发还在 8 秒防抖里：钟与内容都比云上那格新 ⇒ kept，而云上那格是**自己的旧版本**
    await seedLocal({ [THEME]: "light", [FONT]: "20" }, ownB);
    const s = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect(s.kept, "正向对照：现场压根没走到 kept，下面那条「不喊」就是空的（坑 115）").toBe(1);
    expect(prefsForkText(), "把自己上一次推的那一套喊成另一台挑的＝假话").toBe("");
    const anchor = JSON.parse(String(localStorage.getItem(prefStorageKey(KNOWN)))) as { sig: string; updatedAt: number };
    expect(anchor.updatedAt, "那一枚锚记的是内容＋时刻两样：只比内容会把「我这台又改了还没推」当成对面").toBe(ownA);
    expect(anchor.sig.length, "签名是内容本身拼出来的（不是常量哈希，长得很）").toBeGreaterThan(40);
    expect(localStorage.getItem(prefStorageKey(FORK))).toBeNull();
    expect(localStorage.getItem(prefStorageKey(SUPERSEDED))).toBeNull();
  });

  it("按「换成云端那一份」⇒ 本机换成云上那套、钟照它的、刚才那套变留手，且这一只手一发都不出", async () => {
    seedCloud({ [THEME]: "dark", [FONT]: "30" }, NOW_A);
    await seedLocal({ [THEME]: "light", [FONT]: "18" }, NOW_A);
    await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    fake.calls.length = 0;
    expect(takeCloudPrefsFork()).toEqual({ status: "taken", applied: 2 });
    expect(readPrefsSnapshot().data).toEqual({ [THEME]: "dark", [FONT]: "30" });
    expect(localStorage.getItem(prefStorageKey(CLOCK)), "换上云端那一份要照它自己的时刻：刷成「现在」就把对面那台顶回去了").toBe(String(NOW_A));
    expect(prefsForkText(), "换完了还喊＝那一行话赖在设置页上不走").toBe("");
    expect(posts(), "云上那格装的本来就是这一套：这一只手不需要发公网").toHaveLength(0);
    expect(prefsSupersededText()).toContain("被另一台那份换掉了");
    // 出口接在既有那条腿上：按错了还能换回来，而换回算这台的新决定 ⇒ 那一发要真出去
    const out = await restoreSupersededPrefs({ cloudFetch: fake.fetchImpl });
    expect(out.status).toBe("restored");
    expect(readPrefsSnapshot().data).toEqual({ [THEME]: "light", [FONT]: "18" });
    expect(posts()).toHaveLength(1);
  });

  it("没有那一套可换＝不动本机、不打公网，那句实话得有（不许静默）", async () => {
    await seedLocal({ [THEME]: "dark" }, NOW_A);
    expect(takeCloudPrefsFork()).toEqual({ status: "nothing" });
    expect(dataCalls()).toHaveLength(0);
    expect(localStorage.getItem(prefStorageKey(THEME))).toBe("dark");
    expect(prefsForkTakeText({ status: "nothing" })).toContain(CLOUD_PREFS_LABEL);
  });

  it("云上那一格没了 ⇒ 那一行话跟着没（不许留一句过期话在设置页上）", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_A);
    await seedLocal({ [THEME]: "light" }, NOW_A);
    await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect(prefsForkText()).not.toBe("");
    fake.softDeleteData("preferences", "global");
    fake.calls.length = 0;
    const again = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ kept: again.kept, applied: again.applied }).toEqual({ kept: 0, applied: 0 });
    expect(prefsForkText(), "云上压根没有那一套了还喊＝读者按下去换回来一堆旧字节").toBe("");
    // 判"那一格没了"走**读它的那只手**，不走裸字符串：抹掉一格在 jsdom 读回 null、在真浏览器读回 ""
    expect(readPrefsFork()).toBeNull();
  });

  it("云上那格多塞白名单外那两枚 ⇒ 既不落本机也不落进那一格（白名单是唯一那道闸，新路也一样）", async () => {
    seedCloud({ [THEME]: "dark", [OFFLINE]: "true", [DEBUG]: "true" }, NOW_A);
    await seedLocal({ [THEME]: "light" }, NOW_A);
    await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    const rec = JSON.parse(String(localStorage.getItem(prefStorageKey(FORK)))) as { data: Record<string, string> };
    expect(Object.keys(rec.data), "把设备级那一枚存进那一格，下一趟落本机时它就顺着漏进来了").toEqual([THEME]);
    takeCloudPrefsFork();
    expect(localStorage.getItem(prefStorageKey(OFFLINE)), "离线模式跟过来＝这台自己关不掉云了（⑩）").toBeNull();
    expect(localStorage.getItem(OFFLINE)).toBeNull();
  });

  it("整包换那一路会把锚刷成云上那一套 ⇒ 第二次取回不再喊分叉", async () => {
    seedCloud({ [THEME]: "dark" }, NOW_B);
    await seedLocal({ [THEME]: "light" }, NOW_A);
    expect((await pullCloudPrefs({ cloudFetch: fake.fetchImpl })).applied).toBe(1);
    const again = await pullCloudPrefs({ cloudFetch: fake.fetchImpl });
    expect({ kept: again.kept, applied: again.applied }).toEqual({ kept: 1, applied: 0 });
    expect(prefsForkText(), "云上那套刚落到本机，第二次取回就喊分叉＝自己跟自己分叉").toBe("");
    expect(takeCloudPrefsFork(), "那颗新手也不该还有东西可换").toEqual({ status: "nothing" });
  });
});
