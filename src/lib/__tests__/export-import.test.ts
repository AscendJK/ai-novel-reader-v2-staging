// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * 备份导出与导入。
 *
 * 为什么单独钉：这条链是"用户把全部家当交出去、再原样收回来"的那一条，而覆盖地板量下来它
 * 一行判据都没有（`lib/export.ts` 在浏览器层只被加载过、没人断言过它说过的话）。里面躺着两处
 * 已经修过的病因：round 2 R-16（`maps`/`graphs`/阅读进度此前不在备份范围内，用备份恢复过的人
 * 图谱与位置静默消失）与"结构校验先于事务"（一份被截断的 JSON 直接进事务会炸在半途，留下
 * 半成品库）。
 */
import { exportAllAsJSON, exportNovelAsTXT, exportNovelAsJSON, importFromJSON } from "@/lib/export";
import { setCurrentUser, getUserDB, sharedDB } from "@/db/database";
import { loadAllNovelMeta, loadNovel } from "@/db/repositories";

const ME = "export-import-me";
const OTHER = "export-import-other";

const blobOf = async (b: Blob) => await b.text();
let captured: Blob[] = [];
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", ME);
  setCurrentUser(ME);
  captured = [];
  // jsdom 没有 createObjectURL；不接住的话 download() 第一步就抛，测不到真正要判的东西
  URL.createObjectURL = ((b: Blob) => {
    captured.push(b);
    return "blob:captured";
  }) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as unknown as typeof URL.revokeObjectURL;
  const udb = getUserDB();
  await Promise.all([udb.novels.clear(), udb.chapters.clear(), udb.chapterBodies.clear(), udb.summaries.clear(), udb.notes.clear(), udb.maps.clear(), udb.graphs.clear()]);
  await sharedDB.settings.clear();
});

afterEach(() => {
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  vi.restoreAllMocks();
});

const jsonFile = (obj: unknown) => new File([JSON.stringify(obj)], "backup.json", { type: "application/json" });
/** 口径丁之后书的 id 就是那份字节的 sha256：台架里的"新身份 id"用这个凑（前缀只许用 `0-9a-f`，补零补到 64 位） */
const hex64 = (tag: string) => (tag + "0".repeat(64)).slice(0, 64);

describe("备份导出", () => {
  it("全盘备份里不许有 API 配置与 Key，但图谱/地图/阅读进度必须在（R-16）", async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: "b1", title: " book one ", chapterCount: 2 } as never);
    await udb.maps.put({ id: "m1", novelId: "b1", title: "地图" } as never);
    await udb.graphs.put({ id: "g1", novelId: "b1", title: "图谱" } as never);
    localStorage.setItem(`novel-reader-positions:${ME}`, JSON.stringify({ b1: { chapter: 3 } }));
    await sharedDB.settings.bulkPut([
      { key: "theme", value: "dark" },
      { key: `api-providers:${ME}`, value: [{ apiKey: "sk-绝不外流" }] },
      { key: `api-active-provider:${ME}`, value: "p1" },
    ] as never);

    await exportAllAsJSON();
    expect(captured).toHaveLength(1);
    const data = JSON.parse(await blobOf(captured[0]));
    // 敏感那一半：整份文本里不许出现 Key，连键名也不许（键名带着用户名）
    expect(JSON.stringify(data)).not.toContain("sk-绝不外流");
    expect(data.settings.map((s: { key: string }) => s.key)).toEqual(["theme"]);
    // 曾经静默消失的那一半
    expect(data.maps).toHaveLength(1);
    expect(data.graphs).toHaveLength(1);
    expect(data.readingPositions).toEqual({ b1: { chapter: 3 } });
    expect(data.username).toBe(ME);
  });

  it("TXT 导出按章节 index 排，不按插入顺序", async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: "b1", title: "书名", author: "作者" } as never);
    // 故意先插第二章（A5：目录行与正文两张表，TXT 导出要的是"合起来的那一份全文"）
    await udb.chapters.bulkPut([
      { id: "c2", novelId: "b1", index: 1, title: "第二章" },
      { id: "c1", novelId: "b1", index: 0, title: "第一章" },
    ] as never);
    await udb.chapterBodies.bulkPut([
      { id: "c2", novelId: "b1", content: "潮落" },
      { id: "c1", novelId: "b1", content: "风起" },
    ] as never);

    await exportNovelAsTXT("b1");
    const text = await blobOf(captured[0]);
    expect(text.indexOf("第一章")).toBeLessThan(text.indexOf("第二章"));
    expect(text).toContain("作者: 作者");
    expect(text).toContain("风起");
  });
});

describe("备份导入：坏输入不许留下半成品库", () => {
  it("JSON 语法就坏了 → 报「格式无效」，库里一条不动", async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: "keep", title: "原有的书" } as never);
    await expect(importFromJSON(new File(["{不是 JSON"], "b.json"))).rejects.toThrow(/格式无效/);
    expect(await udb.novels.get("keep")).toBeTruthy();
    expect(await udb.novels.count()).toBe(1);
  });

  it("某字段不是数组 → 中止，且明确说未改动任何数据", async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: "keep", title: "原有的书" } as never);
    await expect(
      importFromJSON(jsonFile({ novels: [{ id: "新来的", title: "新来的" }], maps: { 不是: "数组" } })),
    ).rejects.toThrow(/maps 不是数组，已中止导入（未改动任何数据）/);
    // 这句承诺要真兑现：novels 排在校验列表前面，先校验后写才谈得上"未改动"
    expect(await udb.novels.count()).toBe(1);
    expect(await udb.novels.get("新来的")).toBeUndefined();
  });

  it("既没书也没章节 → 不像本应用的备份，直接拒", async () => {
    await expect(importFromJSON(jsonFile({ settings: [{ key: "theme", value: "x" }] }))).rejects.toThrow(/不像本应用的备份文件/);
  });

  it("正常备份：计数如实，缺 updatedAt 的地图/图谱要补上（否则同步永远收不到）", async () => {
    const udb = getUserDB();
    const counts = await importFromJSON(
      jsonFile({
        novels: [{ id: hex64("b1"), title: "回来的书" }],
        chapters: [{ id: `${hex64("b1")}-ch0`, novelId: hex64("b1"), index: 0, title: "第一章", content: "风" }],
        summaries: [{ id: "s1", novelId: hex64("b1"), chapterId: `${hex64("b1")}-ch0`, content: "总结" }],
        notes: [{ id: "n1", novelId: hex64("b1"), content: "笔记" }],
        maps: [{ id: "m1", novelId: hex64("b1"), title: "地图" }],
        graphs: [{ id: "g1", novelId: hex64("b1"), title: "图谱" }],
      }),
    );
    // 整份返回形状钉死（toEqual 不是 matchObject）：新加一个计数字段时这里必须一起改，
    // 否则"界面拿不到那个字段"会静默通过
    expect(counts).toEqual({ novels: 1, chapters: 1, summaries: 1, notes: 1, maps: 1, graphs: 1, ignoredSettings: 0, failedSettings: 0, skippedNewer: 0, restoredChapters: 0 });
    for (const [table, id] of [["summaries", "s1"], ["notes", "n1"], ["maps", "m1"], ["graphs", "g1"]] as const) {
      const row = await udb[table].get(id);
      expect(typeof row?.updatedAt, `${table} 的 updatedAt`).toBe("number");
    }
    // 备份里已带 updatedAt 的不许被覆盖成"现在"（`novels: []` 是为了过"既没书也没章节"那道闸；
    // 这里 `novelId` 用真指数字节——R3-14 之后子表的 novelId 也要过同一道身份闸）
    const stamp = 1_600_000_000_000;
    await importFromJSON(jsonFile({ novels: [], maps: [{ id: "m2", novelId: hex64("b1"), updatedAt: stamp }] }));
    expect((await udb.maps.get("m2"))?.updatedAt).toBe(stamp);
  });

  it("阅读进度一律落在当前登录用户名下，备份里那个 username 不许把进度灌进本账号", async () => {
    const reload = vi.fn();
    const store = await import("@/stores/novel-store");
    vi.spyOn(store.useNovelStore, "getState").mockReturnValue({ reloadReadingPositions: reload } as never);
    localStorage.setItem(`novel-reader-positions:${ME}`, JSON.stringify({ mine: { chapter: 1 } }));

    await importFromJSON(
      jsonFile({ novels: [{ id: hex64("b1"), title: "别人的书" }], username: OTHER, readingPositions: { theirs: { chapter: 9 } } }),
    );

    // 键必须是当前用户那一份：写进 `${OTHER}` 等于两个人共用一份进度
    const mine = JSON.parse(localStorage.getItem(`novel-reader-positions:${ME}`) ?? "{}");
    expect(mine).toEqual({ mine: { chapter: 1 }, theirs: { chapter: 9 } });
    expect(localStorage.getItem(`novel-reader-positions:${OTHER}`)).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

/**
 * 备份"进来"这一侧的设防（制作人 2026-09-25 定的口径）。
 *
 * 导出特意滤掉 `api-providers`，导入原来整份 `settings` 原样 put 进共享库——
 * 一份别人给的备份就能往这台机器灌一把 Key 加 baseUrl，之后所有 AI 请求的去向
 * 由那个人说了算。规则与服务器侧同源：`api-providers*` / `api-active-provider*`
 * 一律丢弃，而且不许静默（回执里要数得出丢了几条）。
 */
describe("备份导入不许把 API 配置带进来", () => {
  it("外来 api-providers 与 api-active-provider 一律丢弃，普通设置照收，且报出丢了几条", async () => {
    const r = await importFromJSON(jsonFile({
      novels: [{ id: hex64("b9"), title: "带钥匙的备份" }],
      settings: [
        { key: `api-providers:${OTHER}`, value: [{ name: "外来服务商", apiKey: "sk-外来钥匙", baseUrl: "https://attacker.invalid/v1" }] },
        { key: `api-active-provider:${OTHER}`, value: "p1" },
        { key: "reading-theme", value: "sepia" },
      ],
    }));

    expect(r.novels, "前提：主数据正常进来了，别把\"挡住了钥匙\"混成\"整份都没导入\"").toBe(1);
    expect(r.ignoredSettings).toBe(2);
    expect(await sharedDB.settings.get(`api-providers:${OTHER}`), "外来钥匙进了浏览器，之后的请求就归别人了").toBeUndefined();
    expect(await sharedDB.settings.get(`api-active-provider:${OTHER}`)).toBeUndefined();
    expect(await sharedDB.settings.get("reading-theme"), "非敏感设置不许被一起挡掉").toBeTruthy();
  });

  it("备份里没有 API 配置时不许谎报「忽略了 0 条」", async () => {
    const r = await importFromJSON(jsonFile({
      novels: [{ id: hex64("b10"), title: "干净备份" }],
      settings: [{ key: "reading-theme", value: "dark" }],
    }));
    expect(r.ignoredSettings).toBe(0);
  });
});

/**
 * 口径丁（制作人 2026-10-10「①②③ 全都不兼容」＋「旧 .json 也废掉」）：书的身份换成了那份文件内容的 sha256。
 *
 * 判的是**拒绝的方式**：半吞半吐最坏——旧备份里的随机 UUID 若照原样 put 进来，会得到"章节在库里、
 * 那本书不在书架上"这种谁也看不见的孤儿行。所以必须整包拒、在校验阶段就拒（事务还没开），
 * 并且拒完库里一个字节都不许动。
 */
describe("备份导入：旧身份（随机 id）这一版不认（口径丁）", () => {
  const OLD = "0f1c9b37-4a2e-4c1d-9b7a-6f2f0d3e4a5b";

  it("旧备份整包拒：报的是「身份换了」，且库里一个字节没动", async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: "keep", title: "原有的书" } as never);
    await expect(importFromJSON(jsonFile({
      novels: [{ id: OLD, title: "旧备份里的书" }],
      chapters: [{ id: "ch-old", novelId: OLD, index: 0, title: "第一章", content: "旧正文" }],
      notes: [{ id: "n-old", novelId: OLD, chapterId: "ch-old", content: "旧笔记" }],
    }))).rejects.toThrow(/旧身份/);
    expect(await udb.novels.count(), "拒了之后还留下半行＝比不拒更坏").toBe(1);
    expect(await udb.novels.get(OLD)).toBeUndefined();
    expect(await udb.chapters.count()).toBe(0);
    expect(await udb.notes.count()).toBe(0);
  });

  it("单本导出那一份（`novel` 单数）也是旧身份 ⇒ 照样拒——它的章节引用的是同一个 id", async () => {
    await expect(importFromJSON(jsonFile({
      novel: { id: OLD, title: "单本备份" },
      chapters: [{ id: "ch-old", novelId: OLD, index: 0, title: "第一章", content: "旧正文" }],
    }))).rejects.toThrow(/旧身份/);
    expect(await getUserDB().chapters.count()).toBe(0);
  });

  it("对照臂：新身份（64 位指纹）那份照旧进得来——这道闸不许把新备份也挡住", async () => {
    const id = hex64("e1");
    const r = await importFromJSON(jsonFile({
      novels: [{ id, title: "新备份的书" }],
      chapters: [{ id: `${id}-ch0`, novelId: id, index: 0, title: "第一章", content: "正文" }],
    }));
    expect(r.novels).toBe(1);
    expect((await getUserDB().novels.get(id))?.title).toBe("新备份的书");
  });
});

/**
 * R3-1（第三轮对抗式复审，P0）：**单本导出的那份 JSON 再导入，整本书会丢掉**。
 *
 * 导出侧写的是**单数** `novel`（`export.ts` 的 `exportNovelAsJSON`），而导入侧只遍历
 * **复数** `novels` —— 上面那条"旧身份要拒"的用例只用了单数来验校验分支，于是"单数能不能
 * 真导进来"这条腿一行判据都没有。实际症状是：导入回执说「导入成功：**0 本小说**，N 个章节」，
 * 书架上一本没多，库里多出一堆 `novelId` 指向不存在那个书名行的孤儿章节。
 *
 * 这一条同时钉住**导出侧的字段名仍是单数**——修法若选"把导出改成复数"，这条会红着提醒改断言，
 * 别让它悄悄漂成另一种形状。
 */
describe("单本导出的那一份能原样导入回来（R3-1）", () => {
  it("导出一本再导入：那本书本身要回来，不是只回来一堆孤儿章节", async () => {
    const id = hex64("a31");
    const udb = getUserDB();
    await udb.novels.put({ id, title: "被导出的那一本" } as never);
    // A5：目录行不带正文了；备份里那份 `content` 是"对外形状"，导入要能拆回两张表
    await udb.chapters.put({ id: `${id}-ch0`, novelId: id, index: 0, title: "第一章" } as never);
    await udb.chapterBodies.put({ id: `${id}-ch0`, novelId: id, content: "甲甲甲" } as never);

    await exportNovelAsJSON(id);
    expect(captured.length, "导出没有产出 blob").toBe(1);
    const text = await captured[0].text();
    expect(Object.keys(JSON.parse(text)), "单本导出的顶层字段就是单数 novel").toContain("novel");

    // 换一台机器：清空再导入
    await Promise.all([udb.novels.clear(), udb.chapters.clear(), udb.chapterBodies.clear(), udb.summaries.clear(), udb.notes.clear()]);
    const r = await importFromJSON(new File([text], "single.json", { type: "application/json" }));

    expect(r.novels, "回执说导入了几本小说").toBe(1);
    expect((await udb.novels.get(id))?.title, "那本书本身要回得来").toBe("被导出的那一本");
    expect(await udb.chapters.where("novelId").equals(id).count(), "章节要挂在这本书上").toBe(1);
    // A5 那一刀的靶：备份形状没变 ⇒ 拆回两张表之后正文还得在（只查章数会放过"正文丢了、目录还在"）
    expect((await udb.chapterBodies.get(`${id}-ch0`))?.content, "正文要跟着回到 chapterBodies").toBe("甲甲甲");
    expect((await udb.chapters.get(`${id}-ch0`))?.title).toBe("第一章");
  });
});

/**
 * R3-14（第三轮对抗式复审，P2）：旧身份那道闸**只查书的 id**，不查子表的 `novelId`。
 *
 * 于是"novels 那份是新身份（64 位指纹）、子表那份还引用旧随机 UUID"的混合备份能过闸，
 * 写进库就是一堆 `novelId` 指向不存在书名行的孤儿行——正是口径丁要整包拒的那种半吞半吐。
 */
describe("备份导入：子表身份也查（R3-14）", () => {
  const OLD = "0f1c9b37-4a2e-4c1d-9b7a-6f2f0d3e4a5b";

  it("novels 新、子表旧 的混合备份照样整包拒，库里一个字节没动", async () => {
    const id = hex64("d14");
    await expect(importFromJSON(jsonFile({
      novels: [{ id, title: "新身份的书" }],
      chapters: [{ id: `${id}-ch0`, novelId: OLD, index: 0, title: "第一章", content: "正文" }],
      notes: [{ id: "n-mix", novelId: OLD, chapterId: `${id}-ch0`, content: "笔记" }],
    }))).rejects.toThrow(/旧身份/);
    expect(await getUserDB().novels.count()).toBe(0);
    expect(await getUserDB().chapters.count()).toBe(0);
    expect(await getUserDB().notes.count()).toBe(0);
  });

  it("对照臂：子表也全是 64 位指纹的那份照旧进得来", async () => {
    const id = hex64("d14b");
    const r = await importFromJSON(jsonFile({
      novels: [{ id, title: "书" }],
      chapters: [{ id: `${id}-ch0`, novelId: id, index: 0, title: "第一章", content: "正文" }],
      notes: [{ id: "n-ok", novelId: id, chapterId: `${id}-ch0`, content: "笔记" }],
    }));
    expect(r.chapters).toBe(1);
    expect(r.notes).toBe(1);
    expect(await getUserDB().notes.count()).toBe(1);
  });
});

/**
 * B6：缺必填字段的导入。
 *
 * 旧形状把任何对象原样 put：书缺 `createdAt` 时 `loadAllNovelMeta` 的
 * `orderBy("createdAt")` 直接跳过那一行（导入回执说成功、书架上看不见）；
 * 章节缺 `novelId` 则写出一堆孤儿。身份/书名在**事务前**拒，排序键按确定值补。
 */
describe("B6｜导入必填字段与坏设置", () => {
  it("书缺标题 ⇒ 整包拒，库里一本都没进", async () => {
    const id = hex64("b6a");
    await expect(importFromJSON(jsonFile({ novels: [{ id }] }))).rejects.toThrow(/格式不完整/);
    expect(await getUserDB().novels.count()).toBe(0);
  });

  it("章节缺 novelId ⇒ 整包拒，不许写出孤儿", async () => {
    const id = hex64("b6b");
    await expect(importFromJSON(jsonFile({
      novels: [{ id, title: "书" }],
      chapters: [{ id: `${id}-ch0`, index: 0, title: "第一章", content: "正文" }],
    }))).rejects.toThrow(/缺少所属书籍/);
    expect(await getUserDB().chapters.count()).toBe(0);
  });

  it("书缺 createdAt / 章节缺 index ⇒ 补确定值，书真的出现在书架上且章节有序", async () => {
    const id = hex64("b6c");
    const r = await importFromJSON(jsonFile({
      novels: [{ id, title: "没有时间戳的书" }],
      chapters: [
        { id: `${id}-ch1`, novelId: id, title: "第二段", content: "乙" },
        { id: `${id}-ch0`, novelId: id, title: "第一段", content: "甲" },
      ],
    }));

    expect(r.novels).toBe(1);
    const metas = await loadAllNovelMeta();
    expect(metas.map((m) => m.id), "缺 createdAt 的书被书架查询跳过＝导入成功但看不见").toContain(id);
    const full = await loadNovel(id);
    expect(full?.chapters.map((c) => c.title)).toEqual(["第二段", "第一段"]);
  });

  it("settings 的 key 是 null/数字 ⇒ 主数据照样落地，坏条目计入 failedSettings", async () => {
    const id = hex64("b6d");
    const r = await importFromJSON(jsonFile({
      novels: [{ id, title: "书" }],
      settings: [{ key: null, value: "x" }, { key: 42, value: "y" }],
    }));

    expect(r.novels).toBe(1);
    expect(r.failedSettings, "两条坏 key 都要数出来").toBe(2);
    expect((await getUserDB().novels.get(id))?.title).toBe("书");
  });
});

/**
 * R3-11（第三轮对抗式复审，P2）：六表事务提交之后，写 `sharedDB.settings` 那一段**裸奔在事务外**
 * 且没有 try/catch ⇒ 本机存储配额满时主数据已经落地，整趟却抛出去让界面说"导入失败"——
 * 与那句"未改动任何数据"自相矛盾，用户会以为书架没变、转头再导一次。
 */
describe("备份导入：设置写不进去不算整趟失败（R3-11）", () => {
  it("设置那条 put 抛（配额满）时：主数据已落地，回执如实数出失败条数", async () => {
    const id = hex64("e11");
    const spy = vi.spyOn(sharedDB.settings, "put").mockRejectedValue(new Error("QuotaExceededError"));
    try {
      const r = await importFromJSON(jsonFile({
        novels: [{ id, title: "书" }],
        settings: [{ key: "reading-theme", value: "dark" }],
      }));
      expect(r.novels, "主数据在设置之前就已经落地").toBe(1);
      expect(r.failedSettings, "写失败的条数要数得出来").toBe(1);
      expect((await getUserDB().novels.get(id))?.title).toBe("书");
    } finally {
      spy.mockRestore();
    }
  });

  it("对照臂：设置写得进去时 failedSettings 是 0，且设置真的进库", async () => {
    const r = await importFromJSON(jsonFile({
      novels: [{ id: hex64("e11b"), title: "书" }],
      settings: [{ key: "reading-theme", value: "dark" }],
    }));
    expect(r.failedSettings).toBe(0);
    expect((await sharedDB.settings.get("reading-theme"))?.value).toBe("dark");
  });
});

/**
 * ㉛「戳新者赢」也管备份：一份**昨天**的备份不许把**今天**的数据回滚掉。
 * 旧行为是逐行 `put` 盲覆盖（没有确认、没有差异比对），用户"恢复"完看到的是昨天那份。
 */
describe("恢复备份不许把本机更新的东西回滚（㉛ 戳新者赢）", () => {
  const BOOK = hex64("ab12");
  const CH = `${BOOK}-ch0`;

  const seedLocal = async (updatedAt: number) => {
    const udb = getUserDB();
    await udb.novels.put({ id: BOOK, title: "本机这一版", chapterCount: 1, createdAt: 1, updatedAt } as never);
    await udb.chapters.put({ id: CH, novelId: BOOK, index: 0, title: "第一章", startOffset: 0, endOffset: 4 } as never);
    await udb.chapterBodies.put({ id: CH, novelId: BOOK, content: "本机正文" } as never);
    await udb.notes.put({ id: "n-same", novelId: BOOK, content: "本机笔记", createdAt: 1, updatedAt } as never);
  };

  const backup = (updatedAt: number) => jsonFile({
    novels: [{ id: BOOK, title: "备份那一版", createdAt: 1, updatedAt }],
    chapters: [{ id: CH, novelId: BOOK, index: 0, title: "第一章", content: "备份正文" }],
    notes: [{ id: "n-same", novelId: BOOK, content: "备份笔记", createdAt: 1, updatedAt }],
  });

  it("备份更旧 ⇒ 书/笔记/章节一条都不许被盖，回执把跳过数说出来", async () => {
    await seedLocal(2_000);
    const udb = getUserDB();
    const r = await importFromJSON(backup(1_000));

    expect((await udb.novels.get(BOOK))?.title, "书名被旧备份盖回去了").toBe("本机这一版");
    expect((await udb.notes.get("n-same"))?.content, "笔记被旧备份盖回去了").toBe("本机笔记");
    // 章节跟着书走：书没被写，它的章节也不许写（否则就是"书名行新的、章节旧的"半吞半吐）
    expect((await udb.chapterBodies.get(CH))?.content, "章节正文被旧备份盖回去了").toBe("本机正文");
    expect(r.novels).toBe(0);
    expect(r.chapters).toBe(0);
    expect(r.notes).toBe(0);
    expect(r.skippedNewer, "跳过的行数要数得出来——界面靠它说'没有用旧内容覆盖'").toBe(2);
  });

  it("对照臂：备份更新时照旧覆盖（上一条不是'一律不写'）", async () => {
    await seedLocal(1_000);
    const udb = getUserDB();
    const r = await importFromJSON(backup(2_000));

    expect((await udb.novels.get(BOOK))?.title).toBe("备份那一版");
    expect((await udb.notes.get("n-same"))?.content).toBe("备份笔记");
    expect((await udb.chapterBodies.get(CH))?.content).toBe("备份正文");
    expect(r.skippedNewer).toBe(0);
  });

  it("只有章节、没有书名行的备份 ⇒ 整包拒，库里一条不动", async () => {
    const udb = getUserDB();
    const ghost = hex64("cd34");
    await expect(importFromJSON(jsonFile({
      chapters: [{ id: `${ghost}-ch0`, novelId: ghost, index: 0, title: "孤儿章", content: "孤儿正文" }],
    }))).rejects.toThrow(/只有章节、没有书名行/);
    expect(await udb.chapters.get(`${ghost}-ch0`), "孤儿章节被写进库了").toBeFalsy();
    expect(await udb.chapterBodies.get(`${ghost}-ch0`)).toBeFalsy();
  });

  it("对照臂：`novels: []` + 子表指向本机已有的书 ⇒ 照收（既有契约不许被这道闸误伤）", async () => {
    await seedLocal(1_000);
    const r = await importFromJSON(jsonFile({
      novels: [],
      notes: [{ id: "n-only", novelId: BOOK, content: "只补笔记", createdAt: 2, updatedAt: 3_000 }],
    }));
    expect(r.notes).toBe(1);
    expect((await getUserDB().notes.get("n-only"))?.content).toBe("只补笔记");
  });
});

/**
 * 甲（制作人 2026-10-22 拍）：㉛ 那一版把"书被跳过 ⇒ 整本章节不写"一起带进来了，
 * 于是留下一个补不回来的洞——本机书名行的戳更新、可**正文那几格是缺的**（重导过、
 * 只同步到目录的新设备、GC 误删正文），手里唯一能补的就是这份备份，旧形状一格都不写，
 * 回执还写着"没有用旧内容覆盖"。
 * 现在的规则：书名行照旧不盖（㉛ 一字不动），章节按 **`(novelId, index)`** 判存在——缺的补、有的一个字不碰。
 * ⚠ 判存在**绝不能按章 id**：id 是导入那一刻现造的 UUID，按 id 补会把同一章插成两行
 * （目录里出现两遍、笔记与进度挂错章），比它要治的洞严重一个数量级。
 */
describe("甲：书名行被跳过时，缺的章节要补得回来", () => {
  const BOOK = hex64("ad01");
  const localChapter = (index: number) => ({
    id: `local-${index}`, novelId: BOOK, index, title: `本机第${index + 1}章`, startOffset: 0, endOffset: 4,
  });
  const backupChapter = (index: number) => ({
    id: `bk-${index}`, novelId: BOOK, index, title: `备份第${index + 1}章`, content: `备份第${index + 1}章的正文`,
  });

  /** 本机：书名行的戳（5000）比备份（3000）新，且只有第 1、2 章 */
  const seedTwoChapters = async () => {
    const udb = getUserDB();
    await udb.novels.put({ id: BOOK, title: "本机这一版", chapterCount: 2, createdAt: 1, updatedAt: 5_000 } as never);
    for (const i of [0, 1]) {
      await udb.chapters.put(localChapter(i) as never);
      await udb.chapterBodies.put({ id: `local-${i}`, novelId: BOOK, content: `本机第${i + 1}章的正文` } as never);
    }
  };

  it("本机两章、备份三章（书名行被跳过）⇒ 只补第 3 章，已有两章一行不许多、正文一行不许盖", async () => {
    await seedTwoChapters();
    const udb = getUserDB();
    const r = await importFromJSON(jsonFile({
      novels: [{ id: BOOK, title: "备份那一版", createdAt: 1, updatedAt: 3_000 }],
      chapters: [backupChapter(0), backupChapter(1), backupChapter(2)],
    }));

    expect(r.novels, "书名行是旧的，不许盖").toBe(0);
    expect(r.skippedNewer, "书名行那一格照旧算「本机更新、没被盖」").toBe(1);
    expect(r.restoredChapters, "本机缺的第 3 章要补进来（修前这一发整本不写）").toBe(1);

    const rows = await udb.chapters.where("novelId").equals(BOOK).sortBy("index");
    // 备份那两章的 id 与本机不同，可 index 0/1 本机已有 ⇒ 一行都不许多插
    expect(rows.map((x) => x.id), "按章 id 判存在会把同一章插成两行").toEqual(["local-0", "local-1", "bk-2"]);
    expect((await udb.chapterBodies.get("local-0"))?.content).toBe("本机第1章的正文");
    expect(await udb.chapterBodies.get("bk-0"), "备份那一章的正文不许另起一行").toBeFalsy();

    const fresh = await loadNovel(BOOK, undefined, true);
    expect(fresh?.chapters[2].title).toBe("备份第3章");
    expect(fresh?.chapters[2].content, "补回来的那一章要真读得出正文").toBe("备份第3章的正文");
  });

  it("对照臂：备份的章节本机全都有 ⇒ 一行不许多，回执也不许谎称补过", async () => {
    await seedTwoChapters();
    const r = await importFromJSON(jsonFile({
      novels: [{ id: BOOK, title: "备份那一版", createdAt: 1, updatedAt: 3_000 }],
      chapters: [backupChapter(0), backupChapter(1)],
    }));
    expect(r.restoredChapters).toBe(0);
    expect(await getUserDB().chapters.where("novelId").equals(BOOK).toArray()).toHaveLength(2);
  });

  it("`novels: []` + 章节（本机已有书名行）：缺的那几章补得回来，不再静默写 0 章", async () => {
    await seedTwoChapters();
    const r = await importFromJSON(jsonFile({ novels: [], chapters: [backupChapter(1), backupChapter(2)] }));
    expect(r.restoredChapters, "index 1 本机已有 ⇒ 只有 index 2 是补的").toBe(1);
    const fresh = await loadNovel(BOOK, undefined, true);
    expect(fresh?.chapters.map((c) => c.title)).toEqual(["本机第1章", "本机第2章", "备份第3章"]);
  });

  it("同一份备份里同一章重了两遍 ⇒ 只补一次（回执也只数一遍）", async () => {
    await seedTwoChapters();
    const r = await importFromJSON(jsonFile({ novels: [], chapters: [backupChapter(2), backupChapter(2)] }));
    expect(r.restoredChapters).toBe(1);
    const rows = await getUserDB().chapters.where("novelId").equals(BOOK).toArray();
    expect(rows.filter((x) => x.index === 2)).toHaveLength(1);
  });
});

/**
 * 导入这只手横跨"读文件 → 六表事务 → 逐条设置 → 进度回写"，中途身份可能被换掉
 * （退登录／被踢／换人登进来）。库句柄早就冻在入口，而 localStorage 那两把键以前是**出口现取**
 * ⇒ 甲备份里的阅读进度灌进乙的键、还随乙上云（与 B1 在 `unsent.ts` 那一族同形）。
 */
describe("导入在飞时换身份：出口那两把键不许跟着漂", () => {
  it("进度与「最后打开」仍落在按下那一刻那位名下，乙的键一个字节都不许多", async () => {
    localStorage.setItem(`novel-reader-positions:${ME}`, JSON.stringify({ mine: { chapter: 1 } }));
    const realPut = sharedDB.settings.put.bind(sharedDB.settings);
    const spy = vi.spyOn(sharedDB.settings, "put").mockImplementation((async (row: { key: string; value: unknown }) => {
      // 六表事务已提交、正在逐条写设置：这一刻换人（真浏览器里就是"导入中"的几秒钟里退了登录）
      localStorage.setItem("sync-username", OTHER);
      setCurrentUser(OTHER);
      return realPut(row as never);
    }) as never);

    const swapBook = hex64("a5");
    try {
      const r = await importFromJSON(jsonFile({
        novels: [{ id: swapBook, title: "甲的书" }],
        settings: [{ key: "theme", value: "dark" }],
        readingPositions: { fromBackup: { chapter: 9 } },
        lastOpened: { [swapBook]: 1 },
      }));
      expect(r.novels).toBe(1);
    } finally {
      spy.mockRestore();
      setCurrentUser(ME);
      localStorage.setItem("sync-username", ME);
    }

    expect(
      JSON.parse(localStorage.getItem(`novel-reader-positions:${ME}`) ?? "{}"),
      "甲按下的那一下，进度就该落在甲名下",
    ).toEqual({ mine: { chapter: 1 }, fromBackup: { chapter: 9 } });
    expect(localStorage.getItem(`novel-reader-positions:${OTHER}`), "乙的键被甲的备份灌了").toBeNull();
    expect(localStorage.getItem(`novel-reader-last-opened:${OTHER}`), "「最后打开」同理").toBeNull();
  });

  it("R6E-2：lastOpened 与 readingPositions 同一口径——合并不整份覆盖，备份之外的书排序不塌", async () => {
    localStorage.setItem(`novel-reader-last-opened:${ME}`, JSON.stringify({ "book-a": 500, "book-b": 400 }));
    await importFromJSON(jsonFile({
      novels: [],
      lastOpened: { "book-c": 300 },
    }));
    const got = JSON.parse(localStorage.getItem(`novel-reader-last-opened:${ME}`) ?? "{}");
    expect(got, "整份覆盖会把备份之外的书排序塌回导入顺序").toEqual({ "book-a": 500, "book-b": 400, "book-c": 300 });
  });
});
