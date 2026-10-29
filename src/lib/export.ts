import { sharedDB, getUserDB } from "@/db/database";
import { userKey, getCurrentUsername, isSensitiveSettingKey } from "@/lib/user-utils";
import { useNovelStore } from "@/stores/novel-store";
import { cancelPendingRetreats } from "@/sync/pending-leave";
import { clearRetired } from "@/sync/retired-books";

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // 延迟 revoke：Safari 在 click 后立即 revoke 会导致下载失败
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

/**
 * A5：目录行与正文合成"带正文的章节"。
 *
 * 备份 `.json` 的**对外形状不变**（每章仍带 `content`）——口径丁已经把旧备份拒过一次，
 * 不再为了拆表改第二次格式；导入那一边按同一形状拆回两张表。
 * 分批 `bulkGet`：不把整张正文表一次性搬进内存（那正是这次要治的病）。
 */
async function withChapterBodies<T extends { id: string }>(udb: ReturnType<typeof getUserDB>, rows: T[]): Promise<Array<T & { content: string }>> {
  const ids = rows.map((r) => r.id);
  const texts = new Map<string, string>();
  const BATCH = 500;
  for (let i = 0; i < ids.length; i += BATCH) {
    for (const b of await udb.chapterBodies.bulkGet(ids.slice(i, i + BATCH))) {
      if (b) texts.set(b.id, b.content);
    }
  }
  return rows.map((r) => ({ ...r, content: texts.get(r.id) ?? "" }));
}

export async function exportNovelAsJSON(novelId: string) {
  const udb = getUserDB();
  const novel = await udb.novels.get(novelId);
  if (!novel) return;
  const chapters = await withChapterBodies(udb, await udb.chapters.where("novelId").equals(novelId).sortBy("index"));
  const summaries = await udb.summaries.where("novelId").equals(novelId).toArray();
  const notes = await udb.notes.where("novelId").equals(novelId).toArray();

  const data = { novel, chapters, summaries, notes, exportedAt: Date.now() };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  download(blob, `${novel.title}-${timestamp()}.json`);
}

export async function exportNovelAsTXT(novelId: string) {
  const udb = getUserDB();
  const novel = await udb.novels.get(novelId);
  if (!novel) return;
  // A5：TXT 导出要的正是全文 ⇒ 按章 id 把正文取回来合上（不是把整张表搬进内存）
  const chapters = await withChapterBodies(udb, await udb.chapters.where("novelId").equals(novelId).sortBy("index"));

  let text = `${novel.title}\n`;
  if (novel.author) text += `作者: ${novel.author}\n`;
  text += `\n${"=".repeat(40)}\n\n`;

  for (const ch of chapters) {
    text += `${ch.title}\n\n${ch.content}\n\n`;
  }

  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  download(blob, `${novel.title}-${timestamp()}.txt`);
}

/** 当前用户的阅读进度与"最后打开"（存在 localStorage，不在 IndexedDB 里） */
function readUserLocalProgress(): { readingPositions: Record<string, unknown>; lastOpened: Record<string, unknown> } {
  const empty = { readingPositions: {}, lastOpened: {} };
  try {
    return {
      readingPositions: JSON.parse(localStorage.getItem(userKey("novel-reader-positions")) || "{}"),
      lastOpened: JSON.parse(localStorage.getItem(userKey("novel-reader-last-opened")) || "{}"),
    };
  } catch {
    return empty; // 进度损坏时不阻断备份
  }
}

export async function exportAllAsJSON() {
  const udb = getUserDB();
  const novels = await udb.novels.toArray();
  // A5：整份备份要带全文（对外形状不变），所以正文按章 id 合回来；这一步必然把整本书的正文
  // 过一次内存——但只在用户主动点「备份」那一刻，不再像以前那样每次开书都来一遍。
  const chapters = await withChapterBodies(udb, await udb.chapters.toArray());
  const summaries = await udb.summaries.toArray();
  const notes = await udb.notes.toArray();
  // maps/graphs 与阅读进度此前不在备份范围内：用备份恢复过的用户，人物图谱、
  // 地图和全部阅读位置会静默消失（round 2 R-16）
  const maps = await udb.maps.toArray();
  const graphs = await udb.graphs.toArray();
  const progress = readUserLocalProgress();
  // Exclude sensitive API settings
  const settings = (await sharedDB.settings.toArray()).filter((s) => !isSensitiveSettingKey(s.key));

  const data = {
    novels, chapters, summaries, notes, maps, graphs,
    ...progress,
    username: getCurrentUsername(),
    settings, exportedAt: Date.now(), version: 2,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  download(blob, `小说阅读器备份-${timestamp()}.json`);
}

interface ImportData {
  /** 单本导出（`exportNovelAsJSON`）那份用的是**单数** `novel`；这一只手今天只写复数那一份，但旧身份要一起查 */
  novel?: { id: string; title: string; [key: string]: unknown };
  novels?: Array<{ id: string; title: string; [key: string]: unknown }>;
  chapters?: Array<{ id: string; novelId: string; [key: string]: unknown }>;
  summaries?: Array<{ id: string; novelId: string; [key: string]: unknown }>;
  notes?: Array<{ id: string; novelId: string; [key: string]: unknown }>;
  maps?: Array<{ id: string; novelId: string; [key: string]: unknown }>;
  graphs?: Array<{ id: string; novelId: string; [key: string]: unknown }>;
  readingPositions?: Record<string, unknown>;
  lastOpened?: Record<string, unknown>;
  username?: string;
  settings?: Array<{ key: string; value: unknown }>;
  exportedAt?: number;
  version?: number;
}

export async function importFromJSON(file: File): Promise<{
  novels: number; chapters: number; summaries: number; notes: number; maps: number; graphs: number;
  /** 被丢掉的 API 配置条数（备份/同步都不许携带钥匙，界面要据此提示用户重填） */
  ignoredSettings: number;
  /** 主数据已落地、但设置没能写进库的条数（配额满等）——界面要说实话，别整趟报"导入失败" */
  failedSettings: number;
  /**
   * 本机那份**更新或同期**、因此没有被备份覆盖的行数（书/摘要/笔记/地图/图谱；章节随书走）。
   * 口径㉛「戳新者赢」：一份旧备份不许把这台机器上更新的东西回滚掉。界面要把这个数说给用户听。
   */
  skippedNewer: number;
  /**
   * 甲：书名行没被写（本机更新或备份没带书名行）时，按 `(novelId,index)` **补回来的缺章数**。
   * 与 `skippedNewer` 分两格说：一个是"没盖掉本机更新的"，一个是"补上了本机缺的"，混在一句里用户读不懂。
   */
  restoredChapters: number;
}> {
  const udb = getUserDB();
  // 与 `unsent.ts` 的 B1 同一族病：这一只手横跨"读文件 → 六表事务 → 逐条设置 → 进度回写"，
  // 中途身份可能被换掉（退登录／被踢／换人登进来）。库句柄早就冻在 `udb`，而下面那两把 localStorage 键
  // 以前是**出口现取** ⇒ 甲备份里的阅读进度会灌进乙的键，还随乙上云。入口一次冻死，出口只认这两个值。
  const positionsKey = userKey("novel-reader-positions");
  const lastOpenedKey = userKey("novel-reader-last-opened");
  const text = await file.text();
  let data: ImportData;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("导入文件格式无效，请确认是正确的 JSON 备份文件");
  }
  // 结构校验：只认"数组字段确实是数组"的备份。缺字段的老备份（v1）仍可导入，
  // 但一份被截断/被改坏的 JSON 若直接进事务，会在 put 阶段炸在半途留下半成品库
  if (typeof data !== "object" || data === null) throw new Error("备份内容不是对象");
  for (const key of ["novels", "chapters", "summaries", "notes", "maps", "graphs", "settings"] as const) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      throw new Error(`备份字段 ${key} 不是数组，已中止导入（未改动任何数据）`);
    }
  }
  // 单本导出那份用的是**单数** `novel`（`exportNovelAsJSON`），而这一只手以前只写复数那一份：
  // 于是"导出单本 → 导入"整本书丢掉、回执还说「导入成功：0 本小说」，库里只剩一堆 `novelId`
  // 指向不存在那个书名行的孤儿章节（第三轮复审 R3-1）。这里并成同一个清单，两条腿一个口径。
  const novelsToImport = Array.isArray(data.novels) ? data.novels : data.novel ? [data.novel] : [];
  // 判据照旧按"有没有这个键"看，**不按"这份清单空不空"**：`novels: []` 配 `maps` 是既有契约
  // （`export-import.test.ts` 那条"已带 updatedAt 不许被覆盖"就靠它过闸）。收紧成"清单不能空"
  // 会把那份备份一起拒掉——修 R3-1 时踩过一次，当场被用例抓住。
  if (!Array.isArray(data.novels) && !data.novel && !Array.isArray(data.chapters)) {
    throw new Error("备份里既没有书籍也没有章节，不像本应用的备份文件");
  }

  // 口径丁（制作人 2026-10-10「①②③ 全都不兼容」＋「旧 .json 也废掉」）：**书的身份换成了那份文件内容的 sha256**。
  // 旧备份里躺着的是导入那一刻现造的随机 UUID，硬灌进来会变成"书在书架上、笔记挂在另一本上"的孤儿行——
  // 那种半吞半吐比直接拒更坏，所以这里整包拒，且**在校验阶段就拒**（下面那一发事务还没开，一个字节都没动）。
  // 单本导出那份（`novel` 单数）也查：它的章节引用的是同一个 id。
  // 子表的 `novelId` 一起查（R3-14）：只查书名行的话，"novels 新、子表还引用旧 UUID"的
  // 混合备份能过闸，写进库就是一堆 novelId 指向不存在书名行的孤儿行——同样那种半吞半吐。
  // 结构校验：缺 id/所属书/标题的行不许"先写进去再说"。书缺 createdAt 会被
  // `orderBy("createdAt")` 直接跳过（书架上看不见），章节缺 index 会排不出顺序——
  // 这两格在下面按确定值补；身份/归属缺了则整包拒，避免孤儿行与空书名。
  const brokenRows: string[] = [];
  const isText = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const checkRows = (label: string, rows: unknown[], fields: Array<[string, string]>) => {
    rows.forEach((row, i) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        brokenRows.push(`${label}第 ${i + 1} 条不是对象`);
        return;
      }
      for (const [key, what] of fields) {
        if (!isText((row as Record<string, unknown>)[key])) brokenRows.push(`${label}第 ${i + 1} 条${what}`);
      }
    });
  };
  checkRows("书籍", novelsToImport, [["id", "缺少 id"], ["title", "缺少标题"]]);
  for (const [label, rows] of [
    ["章节", data.chapters],
    ["摘要", data.summaries],
    ["笔记", data.notes],
    ["地图", data.maps],
    ["图谱", data.graphs],
  ] as const) {
    checkRows(label, rows ?? [], [["id", "缺少 id"], ["novelId", "缺少所属书籍"]]);
  }
  if (brokenRows.length > 0) {
    throw new Error(
      `备份里有 ${brokenRows.length} 条记录格式不完整，已中止导入（未改动任何数据）：`
      + `${brokenRows.slice(0, 3).join("；")}${brokenRows.length > 3 ? " 等" : ""}`,
    );
  }

  const childRows = [
    ...(data.chapters ?? []), ...(data.summaries ?? []), ...(data.notes ?? []),
    ...(data.maps ?? []), ...(data.graphs ?? []),
  ];
  const legacy = [
    ...(data.novels ?? []).map((n) => String(n.id ?? "")),
    ...(data.novel ? [String((data.novel as { id?: unknown }).id ?? "")] : []),
    ...childRows.map((r) => String(r.novelId ?? "")),
  ].filter((id) => !/^[0-9a-f]{64}$/.test(id));
  if (legacy.length > 0) {
    throw new Error(
      `这份备份用的是旧身份（随机 id），这一版不再认——书的身份现在就是那份文件内容的指纹（sha256）。`
      + `请改用「重新导入原文件」，笔记与摘要走云端那一份（${legacy.length} 条对不上，未改动任何数据）`,
    );
  }

  // 孤儿引用（备份内部自相矛盾）：章节与四类子表的 `novelId` 必须落在**这份备份自己的**书名清单里，
  // 或者**这台机器上已经有那一行**（`novels: []` 配 `maps` 是既有契约：只补子表、书名行本机已有）。
  // 两条都不中的才叫孤儿——写进库就是"novelId 指向不存在的书名行"：书架上看不见、回执还说成功，
  // 同步还会把它们当成另一本的数据（R3-1／R3-14 同一族）。与"旧身份"那条一样**在校验阶段整包拒**，
  // 下面那个事务还没开，一个字节都没动。
  const backupNovelIds = new Set(novelsToImport.map((n) => String((n as { id?: unknown }).id ?? "")));
  const missingRefs: string[] = [];
  for (const id of new Set(childRows.map((r) => String(r.novelId ?? "")))) {
    if (backupNovelIds.has(id)) continue;
    if (await udb.novels.get(id)) continue; // 本机已有这一本：子表照收
    missingRefs.push(id);
  }
  if (childRows.length > 0 && missingRefs.length > 0) {
    throw new Error(
      `这份备份里有 ${missingRefs.length} 个所属书既不在这份备份里、这台机器上也没有（${missingRefs.slice(0, 3).join("、")}）——`
      + `只有章节、没有书名行的备份不像本应用导出的，已中止导入（未改动任何数据）`,
    );
  }

  let novelCount = 0, chapterCount = 0, summaryCount = 0, noteCount = 0, mapCount = 0, graphCount = 0;
  let skippedNewer = 0;
  // 甲：书名行没写（被跳过或备份没带）时，按 `(novelId,index)` 补进来的缺章数——回执要单列一句，
  // 不混进 `skippedNewer`（那一格数的仍是"本机更新、没被盖掉"的行）
  let restoredCount = 0;
  // 这次真写进去书名行的那些（第八轮 P1：事务结束后拿它撤销删除账两半）
  const importedNovelIds = new Set<string>();

  // Dexie 的 TS 重载最多支持 4 个表参数（运行时支持更多），与 repositories.ts
  // 里的处理保持一致用断言绕过
  await (udb.transaction as (...args: unknown[]) => Promise<void>)("rw",
    udb.novels, udb.chapters, udb.chapterBodies, udb.summaries, udb.notes, udb.maps, udb.graphs,
    async () => {
      // 本机某本书**已有的章节序号**（甲的存在性判据）。只读目录行——A5 之后正文在另一张表，
      // 这一发搬不进正文，一本 3000 章的书读回来的也是 3000 条小记录。
      const indexesCache = new Map<string, Set<number>>();
      const existingIndexesOf = async (novelId: string): Promise<Set<number>> => {
        const hit = indexesCache.get(novelId);
        if (hit) return hit;
        const rows = await udb.chapters.where("novelId").equals(novelId).toArray();
        const set = new Set(rows.filter((r) => !r.deleted).map((r) => r.index));
        indexesCache.set(novelId, set);
        return set;
      };
      for (const n of novelsToImport) {
        // createdAt 是书架查询的排序索引：缺了就补当前时刻，否则 orderBy 会跳过这一行
        const createdAt = typeof n.createdAt === "number" && Number.isFinite(n.createdAt) ? n.createdAt : Date.now();
        const existing = await udb.novels.get(n.id);
        // ㉛「戳新者赢」：本机那份更新或同期就不覆盖。一份旧备份不许把这台机器上更新的东西回滚掉
        // ——"恢复备份"改的是**缺的那些**，不是"用昨天那份盖掉今天的"。
        if (existing && (existing.updatedAt ?? 0) >= (typeof n.updatedAt === "number" ? n.updatedAt : 0)) {
          skippedNewer++;
          continue;
        }
        await udb.novels.put({ ...n, createdAt } as unknown as Parameters<typeof udb.novels.put>[0]);
        importedNovelIds.add(n.id);
        novelCount++;
      }
      for (const [i, ch] of (data.chapters ?? []).entries()) {
        const novelId = String(ch.novelId);
        // index 缺了就按备份里出现的顺序补：至少章节还在、顺序确定
        const index = typeof ch.index === "number" && Number.isFinite(ch.index) ? ch.index : i;
        // A5：备份里那一份 `content` 拆回正文表（**备份的形状没变**，老备份照样能导入）
        const { content, ...meta } = ch as { content?: unknown };
        const body = { id: String(ch.id), novelId, content: typeof content === "string" ? content : "" };
        if (importedNovelIds.has(novelId)) {
          // 书名行这次真被写进去了（本机没有这本，或备份那一份更新）⇒ 章节照备份整本落
          await udb.chapters.put({ ...meta, index } as unknown as Parameters<typeof udb.chapters.put>[0]);
          await udb.chapterBodies.put(body);
          chapterCount++;
          continue;
        }
        // 甲（制作人 2026-10-22 拍）：书名行被跳过（本机那份更新）**或压根没带书名行**时，
        // 旧的"整本不写"会把真缺的那几格永远补不回来——本机重导过而备份来自章节切得更细的那一版、
        // A5 之后目录在而正文行丢、新设备只同步到目录，都是这一形。
        // 现在按 `(novelId, index)` 判存在：本机有这一格就一个字都不动，只补真缺的。
        // ⚠ **绝不按章 id 判**：id 是导入那一刻现造的 UUID，按 id 补会把同一章插成两行
        // （目录重复、笔记与进度挂错章），那比它要治的洞严重一个数量级。
        const have = await existingIndexesOf(novelId);
        if (have.has(index)) continue;
        have.add(index); // 同一份备份里重复的 (novelId,index) 只补第一遍
        await udb.chapters.put({ ...meta, index } as unknown as Parameters<typeof udb.chapters.put>[0]);
        await udb.chapterBodies.put(body);
        restoredCount++;
      }
      for (const s of data.summaries ?? []) {
        const existing = await udb.summaries.get(s.id);
        // 比的是**备份里原来那把戳**，不是下面补出来的 `Date.now()`——否则一份没带戳的老备份
        // 会被当成"刚更新"，反而盖掉本机更新的那条。
        if (existing && (existing.updatedAt ?? 0) >= (typeof s.updatedAt === "number" ? s.updatedAt : 0)) {
          skippedNewer++;
          continue;
        }
        await udb.summaries.put({
          ...s,
          updatedAt: (s.updatedAt as number | undefined) || Date.now(),
        } as unknown as Parameters<typeof udb.summaries.put>[0]);
        summaryCount++;
      }
      for (const n of data.notes ?? []) {
        const existing = await udb.notes.get(n.id);
        if (existing && (existing.updatedAt ?? 0) >= (typeof n.updatedAt === "number" ? n.updatedAt : 0)) {
          skippedNewer++;
          continue;
        }
        await udb.notes.put({
          ...n,
          updatedAt: (n.updatedAt as number | undefined) || Date.now(),
        } as unknown as Parameters<typeof udb.notes.put>[0]);
        noteCount++;
      }
      // updatedAt 补齐：否则 gatherChanges 的 where("updatedAt") 永远收不到它们
      for (const m of data.maps ?? []) {
        const existing = await udb.maps.get(m.id);
        if (existing && (existing.updatedAt ?? 0) >= (typeof m.updatedAt === "number" ? m.updatedAt : 0)) {
          skippedNewer++;
          continue;
        }
        await udb.maps.put({
          ...m, updatedAt: (m.updatedAt as number | undefined) || Date.now(),
        } as unknown as Parameters<typeof udb.maps.put>[0]);
        mapCount++;
      }
      for (const g of data.graphs ?? []) {
        const existing = await udb.graphs.get(g.id);
        if (existing && (existing.updatedAt ?? 0) >= (typeof g.updatedAt === "number" ? g.updatedAt : 0)) {
          skippedNewer++;
          continue;
        }
        await udb.graphs.put({
          ...g, updatedAt: (g.updatedAt as number | undefined) || Date.now(),
        } as unknown as Parameters<typeof udb.graphs.put>[0]);
        graphCount++;
      }
    });
  // 第八轮 P1：这次真写进去书名行的书＝用户亲手把它们弄回来了——两半句删除账整行作废。
  // 不做的话旧行（尤其 leaveSent=true、cloudSent=false 的半句）留在账上：enqueue 按 novelId
  // 去重挡住新账、补发又过滤 leaveSent ⇒ 重导后再删，那句 leave 永远说不出去。
  // （书名行被「本机更新」跳过的那些不算"弄回来"，账照旧。）
  for (const id of importedNovelIds) {
    try {
      // 第八轮 P2：备份导入同样算"用户亲手弄回来"——retired 记号一并清掉，
      // 否则这一本的键被记号挡着，同步那一趟永远不把它搬回来/推上去
      clearRetired(id);
    } catch { /* 读不到记号就算了 */ }
    try { cancelPendingRetreats(id); } catch { /* 账读不到就放着：补发那半句本就是幂等的 */ }
  }
  // Settings go to shared DB —— 但 API 配置不许进来：一份别人给的备份就能往这台机器
  // 灌一把 Key 加 baseUrl，之后所有 AI 请求的去向由给文件的人说了算。丢弃要数得出来，
  // 不许静默（用户会以为"恢复了却找不到自己的服务商"是这功能坏了）。
  // 这一手在六表事务之外，而上面那几本书**已经落地了**：任一 put 抛出去，整趟会以异常收场、
  // 界面报"导入失败"，用户以为白导一遍转头再来——回执与事实相反（R3-11）。逐条兜住、数出条数。
  let ignoredSettings = 0;
  let failedSettings = 0;
  if (data.settings?.length) {
    for (const s of data.settings) {
      // 坏 key（null/数字）此前在 isSensitiveSettingKey 里抛 TypeError：主数据已落地，
      // 整趟却报"导入失败"。这里逐条挡下并计入 failedSettings，与 put 失败同一口径。
      if (!s || typeof s.key !== "string" || s.key.length === 0) {
        failedSettings++;
        console.warn("[import] 设置缺少合法 key（主数据已导入）:", s);
        continue;
      }
      if (isSensitiveSettingKey(s.key)) { ignoredSettings++; continue; }
      try {
        await sharedDB.settings.put(s);
      } catch (e) {
        failedSettings++;
        console.warn(`[import] 设置写入失败（主数据已导入）: ${s.key}`, e);
      }
    }
    if (ignoredSettings > 0) {
      console.warn(`[import] 已忽略 ${ignoredSettings} 条 API 配置（钥匙只由本机自己填，备份与同步都不携带）`);
    }
  }

  // 阅读进度写回**按下那一刻那位**名下的 localStorage 键（键在入口冻死，见上面 `positionsKey`）；
  // 备份里的 username 只做提示，不许按它落格——那是把别人的进度灌进本账号。
  if (data.readingPositions && typeof data.readingPositions === "object") {
    try {
      const existing = JSON.parse(localStorage.getItem(positionsKey) || "{}");
      localStorage.setItem(positionsKey, JSON.stringify({ ...existing, ...data.readingPositions }));
      useNovelStore.getState().reloadReadingPositions();
    } catch (e) {
      console.warn("[export] 阅读进度恢复失败:", e);
    }
  }
  if (data.lastOpened && typeof data.lastOpened === "object") {
    try {
      // R6E-2：与 readingPositions 同一口径——合并，不整份覆盖。整份覆盖会把
      // 备份之后打开过的书"最近打开"全部抹掉，书架排序塌回导入顺序。
      const existingLastOpened = JSON.parse(localStorage.getItem(lastOpenedKey) || "{}");
      localStorage.setItem(lastOpenedKey, JSON.stringify({ ...existingLastOpened, ...data.lastOpened }));
    } catch { /* 配额满时忽略，不影响主数据 */ }
  }

  return { novels: novelCount, chapters: chapterCount, summaries: summaryCount, notes: noteCount, maps: mapCount, graphs: graphCount, ignoredSettings, failedSettings, skippedNewer, restoredChapters: restoredCount };
}
