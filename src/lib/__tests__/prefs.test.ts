/**
 * 期末（偏好上云）**本机那一层**的判据（制作人 2026-10-11 拂晓三格都拍「甲」，文档 §58）。
 * 网络那一半在 `src/cloud/__tests__/cloud-prefs.test.ts`；这一档只管五件事：
 *
 * 1. **按用户一份**（③甲）：三个家人共用一台电脑，取回只该影响登录那一个。老那一份（不带用户名的键）
 *    **首次读到就地迁一次**，而且**不覆盖已有**、**不动老键**（老键是那台机器上别人的现场）。
 * 2. **白名单**（①甲）：云上多塞一格（哪怕是 `novel-reader-offline-mode`）也一个字不落本机；
 *    朗读那只 blob 里 `modelDownloaded` 永远留本机那一格——那是「**这台**下过模型」的设备事实。
 * 3. **整份落回来不许喊「本机改过」**：取回一次若触发一次推，就把对面那台刚挑的那套原样顶回去了。
 * 4. **时刻**：写一次抬一次；从云上落回来照它自己的时刻（不刷成「现在」）；本机有值却没钟（升级前那批）
 *    要补一把「现在」，否则推出去是一枚 1970 年的戳，对面一比就把自己那份当最新的。
 * 5. **活着的界面跟着重读**：落回来之后 store 里那个字号当场变——这一格在 jsdom 里能判，
 *    「屏幕上真变了」仍归浏览器档（BC29）。
 *
 * ⚠ 未判（写清楚，别让「这一档有测试了」盖住）：
 * - **payload 出门时长什么样、取回怎么比戳**在 `cloud-prefs.test.ts`；**屏幕上真变了**在浏览器档（BC29）。
 * - `localStorage` 被隐私模式抛异常那一路走的是 `lib/storage` 自己的判据（`storage.test.ts` 已钉），这里不重钉。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  PREFS_NEVER_SYNCED,
  PREFS_NEVER_SYNCED_FIELDS,
  PREFS_SYNCED_KEYS,
  PREFS_TTS_KEY,
  applyPrefsSnapshot,
  onPrefsApplied,
  onPrefsChanged,
  prefStorageKey,
  prefsSig,
  readPref,
  readPrefsClock,
  readPrefsSnapshot,
  readPrefsSuperseded,
  restorePrefsSnapshot,
  writePref,
  writePrefsSuperseded,
} from "../prefs";
import { isSensitiveSettingKey } from "../user-utils";

const USER = "偏好甲";
const OTHER = "偏好乙";
const NOW_A = Date.parse("2026-10-11T01:00:00.000Z");
const NOW_B = Date.parse("2026-10-11T02:00:00.000Z");
const THEME = "novel-reader-theme";
const FONT = "novel-reader-font-size";
const OFFLINE = "novel-reader-offline-mode";
const DEBUG = "novel-reader-debug";
const SUPERSEDED = "novel-reader-prefs-superseded";
const BLOB = (o: Record<string, unknown>) => JSON.stringify(o);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * 把 `Date.now()` 钉成给定的那几把，**每调一次往后走一格**（停在最后一把）。
 * 不这么设计就测不出「写一次抬一次」：两次写落在同一毫秒里，读回来的钟看不出抬没抬。
 */
function stubNow(...values: number[]): void {
  let i = 0;
  vi.spyOn(Date, "now").mockImplementation(() => {
    const v = values[Math.min(i, values.length - 1)];
    i += 1;
    return v;
  });
}

describe("判据 P1｜按用户一份（③甲）：老那一份迁一次、不覆盖、不动老键", () => {
  it("同一条字号两个家人各读各的：乙那边压根没挑过＝没有，不是「甲的那一份」", () => {
    writePref(FONT, "26");
    localStorage.setItem("sync-username", OTHER);
    expect(readPref(FONT), "换到乙就看见甲的字号＝③甲要堵的那一格").toBeNull();
    localStorage.setItem("sync-username", USER);
    expect(readPref(FONT)).toBe("26");
  });

  it("老那一份（不带用户名）首次读到就地迁一次：迁完两把都在，老键一个字没改", () => {
    localStorage.setItem(FONT, "20");
    localStorage.setItem("sync-username", OTHER);
    expect(readPref(FONT), "读到的是老那一份（本机升级前挑的）").toBe("20");
    expect(localStorage.getItem(prefStorageKey(FONT)), "抄到按用户那把").toBe("20");
    expect(localStorage.getItem(FONT), "老键不许动——那还是这台机器上别人的现场").toBe("20");
  });

  it("已有按用户那一份＝老键盖不动它（升级后各人挑的不能被判成旧数据）", () => {
    localStorage.setItem(FONT, "20");
    localStorage.setItem(prefStorageKey(FONT), "24");
    expect(readPref(FONT)).toBe("24");
  });

  it("没登录（没 sync-username）用的就是裸键，不许拼出 key:null 那种第二把", () => {
    localStorage.removeItem("sync-username");
    expect(prefStorageKey(FONT)).toBe(FONT);
    writePref(FONT, "22");
    expect(localStorage.getItem(FONT)).toBe("22");
  });
});

describe("判据 P2｜白名单与时刻：推出去的只有那十二格", () => {
  it("设备级那两枚即便本机设了也不进快照（正向对照：同一次里白名单那格在）", () => {
    localStorage.setItem(OFFLINE, "true");
    localStorage.setItem(DEBUG, "true");
    writePref(THEME, "dark");
    const snap = readPrefsSnapshot();
    expect(snap.data[THEME], "正向对照臂：快照压根是空的＝这条判据没牙").toBe("dark");
    expect(OFFLINE in snap.data, "离线模式跟过去＝对面那台悄悄把云关掉").toBe(false);
    expect(DEBUG in snap.data).toBe(false);
  });

  it("朗读那只 blob 出去之前把 modelDownloaded 剔掉（别的字段照旧在）", () => {
    writePref(PREFS_TTS_KEY, BLOB({ engine: "zipvoice", modelDownloaded: true, zipvoiceSpeed: 1.4 }));
    const raw = String(readPrefsSnapshot().data[PREFS_TTS_KEY]);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.engine).toBe("zipvoice");
    expect(parsed.zipvoiceSpeed).toBe(1.4);
    expect("modelDownloaded" in parsed, "那是「这台下过模型」，跟过去会让对面白等一个大文件").toBe(false);
  });

  it("写一次抬一次钟；连写两次抬两次", () => {
    stubNow(NOW_A, NOW_B);
    writePref(THEME, "dark");
    expect(readPrefsClock()).toBe(NOW_A);
    writePref(THEME, "light");
    expect(readPrefsClock()).toBe(NOW_B);
  });

  it("本机压根没挑过＝快照空、没有钟（这一形不许推，`cloud-prefs.test.ts` S1 钉那一发）", () => {
    expect(readPrefsSnapshot()).toEqual({ data: {}, updatedAt: 0 });
  });

  it("有值却没钟（升级前那批老键只抄值不抄钟）⇒ 补一把现在，不许带着 1970 出门", () => {
    localStorage.setItem(FONT, "20");
    stubNow(NOW_A);
    expect(readPrefsSnapshot().updatedAt).toBe(NOW_A);
    expect(readPrefsClock(), "补的那一把要落盘，不然下一次读又现算一次现在").toBe(NOW_A);
  });

  it("签名只看内容：只抬钟不改内容＝同一套，改一个字＝另一套", () => {
    writePref(THEME, "dark");
    const first = prefsSig(readPrefsSnapshot());
    writePref(THEME, "dark");
    expect(prefsSig(readPrefsSnapshot()), "钟一抬就算新的一套 ⇒ 这台下完模型那种写入每次都多发一发").toBe(first);
    writePref(THEME, "light");
    expect(prefsSig(readPrefsSnapshot())).not.toBe(first);
  });
});

describe("判据 P3｜整份落本机：只认白名单、blob 合并、不许把自己通知成本机改过", () => {
  it("云上多塞的那一格不落本机（负向）＋同一趟白名单那格落了（正向对照）", () => {
    localStorage.setItem(OFFLINE, "true");
    const applied = applyPrefsSnapshot({ [THEME]: "dark", [OFFLINE]: "false", "novel-reader-whatever": "x" }, NOW_A);
    expect(readPref(THEME)).toBe("dark");
    expect(localStorage.getItem(OFFLINE), "对面那份把离线的决定盖过来＝这台自己关不掉云了").toBe("true");
    expect(readPref("novel-reader-whatever")).toBeNull();
    expect(applied, "计数只该是白名单里真落的那一格，不是 payload 的键数").toBe(1);
  });

  it("blob 是合并不是替换：对面换了引擎，modelDownloaded 留本机那一格", () => {
    writePref(PREFS_TTS_KEY, BLOB({ engine: "webspeech", modelDownloaded: true }));
    applyPrefsSnapshot({ [PREFS_TTS_KEY]: BLOB({ engine: "zipvoice", modelDownloaded: false }) }, NOW_B);
    const merged = JSON.parse(String(readPref(PREFS_TTS_KEY))) as Record<string, unknown>;
    expect(merged.engine).toBe("zipvoice");
    expect(merged.modelDownloaded, "这台明明下过模型，被对面一句 false 抹掉就会白下一遍").toBe(true);
  });

  it("落回来那一趟不喊「本机改过口味」（取回一次＝原样推回去＝把对面刚挑的顶掉）", () => {
    const changed: number[] = [];
    onPrefsChanged(() => changed.push(1));
    applyPrefsSnapshot({ [THEME]: "dark" }, NOW_A);
    expect(changed).toHaveLength(0);
    writePref(THEME, "light");
    expect(changed, "正向对照臂：这只订阅压根没活——上一条那个 0 就是假的").toHaveLength(1);
  });

  it("落回来要喊「界面重读」（活着的字号／引擎跟着变）", () => {
    let hits = 0;
    onPrefsApplied(() => { hits += 1; });
    applyPrefsSnapshot({ [THEME]: "dark" }, NOW_A);
    expect(hits).toBe(1);
  });

  it("钟照它自己的那把落，不刷成现在（刷了下一发推回去会盖掉对面）", () => {
    stubNow(NOW_B);
    applyPrefsSnapshot({ [THEME]: "dark" }, NOW_A);
    expect(readPrefsClock()).toBe(NOW_A);
  });
});

describe("判据 P4｜甲那一记：被换掉那一份留着、能换回来", () => {
  it("换回＝本机换成留手那套、钟刷成现在、留手变成刚才在用那套（from=back）", () => {
    stubNow(NOW_A, NOW_B);
    writePref(FONT, "26");
    writePrefsSuperseded({ data: { [FONT]: "18" }, updatedAt: NOW_A - 1000, replacedAt: NOW_A, from: "cloud" });
    const after = restorePrefsSnapshot(readPrefsSuperseded() as never);
    expect(after.data[FONT]).toBe("18");
    expect(readPrefsClock(), "换回算这台此刻的一个新决定").toBe(NOW_B);
    const back = readPrefsSuperseded();
    expect(back?.from).toBe("back");
    expect(back?.data[FONT], "按错了还能再换回去：刚才在用那套也得留着").toBe("26");
  });

  it("刚才在用那套是空的 ⇒ 不留「空的能换回」那一格", () => {
    writePrefsSuperseded({ data: { [FONT]: "18" }, updatedAt: NOW_A, replacedAt: NOW_A, from: "cloud" });
    localStorage.removeItem(prefStorageKey(FONT));
    restorePrefsSnapshot(readPrefsSuperseded() as never);
    expect(readPrefsSuperseded()).toBeNull();
  });

  it("形状不认识的留手（data 缺／updatedAt 是 0）读作没有留手，不许让界面挂出一颗点了没用的按钮", () => {
    localStorage.setItem(prefStorageKey(SUPERSEDED), BLOB({ updatedAt: NOW_A }));
    expect(readPrefsSuperseded()).toBeNull();
    localStorage.setItem(prefStorageKey(SUPERSEDED), BLOB({ data: { [FONT]: "18" }, updatedAt: 0 }));
    expect(readPrefsSuperseded()).toBeNull();
  });
});

describe("判据 P5｜活着的界面跟着重读（取回之后屏幕上那个字号）", () => {
  it("云上那套落回来：store 里的字号与主题当场换掉", async () => {
    const { useUIStore } = await import("@/stores/ui-store");
    useUIStore.getState().setFontSize(20);
    applyPrefsSnapshot({ [FONT]: "30", [THEME]: "dark" }, NOW_B);
    expect(useUIStore.getState().fontSize).toBe(30);
    expect(useUIStore.getState().theme).toBe("dark");
  });

  it("设备级那两枚即便本机 store 里有值也不被云上那套动（离线模式／调试）", async () => {
    const { useUIStore } = await import("@/stores/ui-store");
    useUIStore.getState().setOfflineMode(true);
    useUIStore.getState().setDebugMode(true);
    applyPrefsSnapshot({ [OFFLINE]: "false", [DEBUG]: "false", [FONT]: "22" }, NOW_B);
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(useUIStore.getState().debugMode).toBe(true);
    expect(useUIStore.getState().fontSize, "正向对照臂：整份落回来什么都没发生＝上面那两条是假的").toBe(22);
  });

  it("朗读那套落回来：引擎换了，modelDownloaded 不跟着被抹", async () => {
    const { useTTSStore } = await import("@/stores/tts-store");
    useTTSStore.getState().setModelDownloaded(true);
    applyPrefsSnapshot({ [PREFS_TTS_KEY]: BLOB({ engine: "zipvoice", modelDownloaded: false }) }, NOW_B);
    expect(useTTSStore.getState().engine).toBe("zipvoice");
    expect(useTTSStore.getState().modelDownloaded).toBe(true);
  });
});

describe("判据 P6｜白名单不是黑名单：两份清单不相交", () => {
  it("绝不上云那几枚与白名单没有任何重叠（含前缀关系）；清单本身也不许是空的", () => {
    expect(PREFS_SYNCED_KEYS.length, "白名单空了＝下面那条「不相交」是假的").toBeGreaterThan(0);
    expect(PREFS_NEVER_SYNCED.length).toBeGreaterThan(0);
    for (const key of PREFS_SYNCED_KEYS) {
      for (const never of PREFS_NEVER_SYNCED) {
        expect(key.startsWith(never) || never.startsWith(key), `${key} 与绝不上云那枚 ${never} 撞上`).toBe(false);
      }
      expect(isSensitiveSettingKey(key), `${key} 属于凭证那一族，绝不该在口味里`).toBe(false);
    }
    for (const forbidden of [OFFLINE, DEBUG]) expect(PREFS_NEVER_SYNCED).toContain(forbidden);
  });

  it("blob 里那几格单列一份，且不是整键（`novel-reader-tts-settings` 自己在白名单里）", () => {
    expect(PREFS_NEVER_SYNCED_FIELDS).toContain("modelDownloaded");
    for (const field of PREFS_NEVER_SYNCED_FIELDS) {
      expect(PREFS_SYNCED_KEYS).not.toContain(field);
      expect(PREFS_NEVER_SYNCED).not.toContain(field);
    }
    expect(PREFS_SYNCED_KEYS).toContain(PREFS_TTS_KEY);
  });
});
