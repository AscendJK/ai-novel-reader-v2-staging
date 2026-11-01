/**
 * 书架上「云端书库」那一段——方案 §19-D 第 2、3、5 条的界面那一半。
 *
 * 桩只有两处，各自的原因写清楚：
 * - `@/cloud/auth`：把"本机有没有那份配置、有没有会话"摊成可写的开关。真会话与续期那 25 条
 *   跑的是真手（`src/cloud/__tests__/cloud-client-auth.test.ts`），这里不重跑一遍，
 *   这里判的是**组件收到 `ok:false` 之后界面怎么说、那一发请求发不发**。
 * - `@/hooks/useFileParser`：要看得见云字节到底是不是从 `parseFile` 进来的（判据 §19-D-5
 *   "不许悄悄长出第二条入库路"）。
 *
 * `@/cloud/client` **不打桩**：换掉 `globalThis.fetch` 让它打真形状的原语（`Response`），
 * 请求落到假云。判据读的是"假云收到几发、发到哪条路径"——只看返回值绿拦不住
 * "开了云端却白打公网"那一格（这条与 §19-D-3 同一条）。
 *
 * ⚠ 未判（写清楚，别让"这只有测试了"盖住）：
 * - **正文逐字节**在这一档判不了：jsdom 的 `File` 装不住 fetch 响应那种 Blob（实测 `text()`
 *   回字面量 `[object Blob]`）。那一格在真浏览器档（`e2e/specs/b-cloud-shelf.spec.ts`）判。
 * - 这段判的是 jsdom 层。真浏览器那一档（假云走 `page.route`）另外钉布局与真 fetch。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { BookSelect } from "../BookSelect";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { useBuildStore } from "@/stores/build-store";
import { loadAllNovelMeta, setNovelContentHash, deleteNovel } from "@/db/repositories";
import { apiFetch } from "@/lib/api-client";
import { clearPendingLeave, enqueuePendingLeave, markCloudDelivered } from "@/sync/pending-leave";
import { createFakeCloud, fakeBook, FAKE_ACCOUNT, type FakeCloud } from "@/cloud/fake-cloud";
import { clearProgressSchedule } from "@/cloud/progress";
import { CLOUD_ERROR_TEXT, CLOUD_NOTES_KIND } from "@/cloud/client";
import { CLOUD_SHELF_KINDS } from "@/cloud/reconcile";
import type { NovelMeta } from "@/parsers/types";

const USER = "unit-cloud-shelf-user";
const ENGINE = "Xenova/bge-small-zh-v1_5";
const BODY = "第一章 起风了\n\n正文一段。\n\n第二章 落雨了\n\n又一段正文。";

const cloudStub = vi.hoisted(() => ({
  cfg: null as null | { baseUrl: string; publishableKey: string; enabled?: boolean },
  storedSession: null as null | { accessToken: string; refreshToken: string; expiresAt: number; userSub: string },
  live: { ok: false, kind: "not_signed_in" } as unknown,
  reads: 0,
}));
const parser = vi.hoisted(() => ({ parseFile: vi.fn() }));
/**
 * 一期＝进度那一只手要读本机列表（`novels.toArray()`）。这里留一颗开关：
 * 判「进度那一发红不许盖掉目录那一发的成功」时要让**本机库**炸，而不是让云端炸
 * （云端炸那一格 `listCloudData` 自己会收成 `failed`，测不到"抛出函数外"这条路径）。
 */
const dbStub = vi.hoisted(() => ({ failNovels: false }));
/** 第七轮 P1#4：删书必须接线「取消该书在飞 AI 任务」，这条桩就是量那根线的 */
const aiQueue = vi.hoisted(() => ({
  runAiTask: vi.fn(),
  cancelTask: vi.fn(),
  cancelNovelTasks: vi.fn(),
  cancelAllAiTasks: vi.fn(),
}));
vi.mock("@/lib/ai-task-queue", () => ({
  runAiTask: aiQueue.runAiTask,
  cancelTask: aiQueue.cancelTask,
  cancelNovelTasks: aiQueue.cancelNovelTasks,
  cancelAllAiTasks: aiQueue.cancelAllAiTasks,
}));
/**
 * 「指认原文件」那一只需要一台**能落住哈希**的本机库：真代码走 `setNovelContentHash`
 * → `db.novels.update` → 只有那一行真存在才回 `true`（`repositories.ts:75-85`），
 * 而 `pushNovelProgress` 读的又是同一行。所以这两只手必须落在同一张小表上，
 * 否则测的是"我mock 了两只各说各话的桩"。表空时行为与旧桩逐字相同（`get` 回 `undefined`）。
 */
const hashStore = vi.hoisted(() => new Map<string, { contentHash?: string }>());

// 只把"本机有没有配置／会话"摊成开关，其余照真身：`pending.ts` 用着 `cloudScopedKey`，
// 整只替换会把它变成 undefined，红会落在我的桩上（第五轮块 3 之后那一趟真会走到它）
vi.mock("@/cloud/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/auth")>();
  return {
    ...actual,
    loadCloudConfig: vi.fn(async () => {
      cloudStub.reads += 1;
      return cloudStub.cfg;
    }),
    loadCloudSession: vi.fn(async () => {
      cloudStub.reads += 1;
      return cloudStub.storedSession;
    }),
    getLiveSession: vi.fn(async () => {
      cloudStub.reads += 1;
      return cloudStub.live;
    }),
  };
});

vi.mock("@/db/repositories", () => ({
  loadAllNovelMeta: vi.fn().mockResolvedValue([]),
  deleteNovel: vi.fn().mockResolvedValue(true),
  loadNovel: vi.fn().mockResolvedValue(null),
  // 第 3 步（㉜）新增的出口：整只 mock 少一个出口会变成"未处理拒绝"，红会砸在别处（坑账那条）。
  // 「指认原文件」那一条要判"落没落住"，所以这里按真的形状回：那一行不存在 ⇒ `false`（同 `db.novels.update` 改动 0 行）
  setNovelContentHash: vi.fn(async (id: string, contentHash: string) => {
    if (!hashStore.has(id)) return false;
    hashStore.set(id, { contentHash });
    return true;
  }),
  // 一期＝进度下云要按**索引**换回本机章节 id。同样一句规矩：mock 少一只出口，红会砸在别处。
  // 这里一律回 `null`＝"这本没那么多章"，进度那一格对不上时不许动本机（`cloud-progress.test.ts` 判它的手感）
  getChapterIdAt: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/db/database", () => {
  /** 一张"什么都没有"的叠表：`cell.ts` 读 `.where().equals().toArray()`，`stack.ts` 读 `.get()` */
  const emptyTable = () => ({
    where: () => ({ equals: () => ({ toArray: async () => [] }) }),
    get: async () => undefined,
    toArray: async () => [],
  });
  return {
  // 待传账（`sharedDB.settings`）与停放的原文字节（`cloudPendingBlobs`）是 `src/cloud/pending.ts` 那两张表：
  // 第五轮块 3 之后指认那一趟会走 `pushBookToCloud`，它在"销账"那一步读它们——
  // 不给这两张表，那一发会抛在我自己的桩上（实测：回执变成"指纹没算出来"）
  sharedDB: {
    ragCache: { toArray: vi.fn().mockResolvedValue([]) },
    settings: {
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
  getUserDB: () => ({
    novels: {
      put: vi.fn(),
      get: vi.fn(async (id: string) => hashStore.get(id)),
      toArray: vi.fn(async () => {
        if (dbStub.failNovels) throw new Error("IDB 炸了");
        return [];
      }),
    },
    chapters: { put: vi.fn(), where: () => ({ equals: () => ({ toArray: async () => [] }) }) },
    // 四张叠表按"这一台什么都没有"给全：便宜件那几发于是回 `skipped:empty`（零发），
    // 而不是抛在"表是 undefined"上——后者会让那几条判据变成"绿在桩上"（同 §43 那一簇的老坑）
    notes: emptyTable(), summaries: emptyTable(), maps: emptyTable(), graphs: emptyTable(),
    cloudPendingBlobs: {
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
  }),
  };
});

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/broadcast", () => ({ broadcast: { onDataChanged: () => () => {}, send: vi.fn(), on: () => () => {} } }));
vi.mock("@/rag/model-loader", () => ({ ensureModelReady: vi.fn().mockResolvedValue(true) }));
vi.mock("@/rag/engines", () => ({ resolveModelKey: () => ENGINE, getEngineDisplayName: (e: string) => e }));
vi.mock("@/rag/build-index", () => ({ buildAndPollRAGIndex: vi.fn(), downloadAndCacheIndex: vi.fn() }));
vi.mock("@/rag/rag-cache-utils", () => ({ onCacheEviction: () => () => {} }));
vi.mock("@/sync/pending-leave", () => ({ enqueuePendingLeave: vi.fn(), clearPendingLeave: vi.fn(), markCloudDelivered: vi.fn() }));
vi.mock("@/hooks/useFileParser", () => ({
  useFileParser: () => ({ parseFile: parser.parseFile, isParsing: false, progress: 0, warning: undefined }),
}));
vi.mock("@/components/common/NovelBuildWindow", () => ({ NovelBuildWindow: () => null }));

function shelfNovel(over: Partial<NovelMeta> & { id: string; title: string }): NovelMeta {
  return {
    author: "", fileName: `${over.id}.txt`, fileFormat: "txt",
    totalChars: BODY.length, chapterCount: 2,
    createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_001,
    ...over,
  } as NovelMeta;
}

function liveOk() {
  cloudStub.live = { ok: true, session: { ...cloudStub.storedSession!, refreshed: false } };
}

/**
 * 会话必须**从假云真mint一次**：手写一个 `accessToken:"a"` 打到假云上等于"云不认这把会话"，
 * 它回的是 401，界面就会说「地址或 key 不对」——判据绿在错的那一侧（这一格踩过：
 * 带会话的 401 在真云上没量过，见方案 §10.9 那条"已知未量"）。
 */
async function mintSession() {
  const res = await fake.fetchImpl(`${fake.baseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: fake.key, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "reader@example.org", password: "hunter2-hunter2" }),
  });
  const tok = (await res.json()) as { access_token: string; refresh_token: string };
  // userSub 必须是**假云 mint 的那枚**（FAKE_ACCOUNT.sub）：product 的 list/drop 现在按
  // `owner_id=eq.<会话 sub>` 过滤（对抗复审 C15/B9 修复），把 putData 的行（默认盖 FAKE_ACCOUNT.sub）
  // 与会话对不上的话，删除/拉取会静默 0 行——旧值 "s1" 是过滤器出现之前的遗留。
  cloudStub.storedSession = {
    accessToken: tok.access_token, refreshToken: tok.refresh_token,
    expiresAt: Date.now() + 60_000, userSub: FAKE_ACCOUNT.sub,
  };
  liveOk();
}

const restCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/"));
/**
 * 一期＝进度之后，一颗「读取云端书库」出去的是**两发** GET：列目录（`cloud_books`）＋进度那一格（`cloud_data`）。
 * 所以旧的判据全部改成按路径数——"列目录只发一发、不白打公网第二遍"那颗牙必须留在 `cloud_books` 上，
 * 拿总数当判据会把这一族改成恒等式（改口径不许顺手把牙磨掉）。
 */
const booksCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_books"));
const dataCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer"));
const objectCalls = () => fake.calls.filter((c) => c.path.includes("/storage/v1/"));

let fake: FakeCloud;
let fetchBackup: typeof globalThis.fetch;

/**
 * 云端那两格是挂载之后异步读的（配置 → 会话），断言前必须先等它们落定：
 * 拿"首帧没出现"当"关着所以不出现"是空判（坑账：判「界面说没说」先等任务落定）。
 */
async function settle(reads: number) {
  await waitFor(() => expect(cloudStub.reads).toBeGreaterThanOrEqual(reads));
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  dbStub.failNovels = false;
  hashStore.clear();
  useNovelStore.setState({ currentNovel: null, novels: [], readingPositions: {} });
  useUIStore.setState({ offlineMode: false });
  useRAGStore.setState({ engine: ENGINE, cachedKeys: new Set(), lruKeys: new Set() });
  useBuildStore.setState({ builds: new Map() });
  vi.mocked(loadAllNovelMeta).mockReset().mockResolvedValue([]);
  /**
   * `afterEach` 那句 `vi.restoreAllMocks()` 会把 factory 里的 `vi.fn(实现)` 一起打回"返回 undefined"，
   * 于是第二发之后 `setNovelContentHash` 恒回假值——产品代码就走进"没落住"那支、一发都不推（实测红过一次，
   * 红的是我的桩，不是产品）。所以实现要在**每条前面**重新装上，而不是只写在 factory 里。
   */
  vi.mocked(setNovelContentHash).mockReset().mockImplementation(async (id: string, contentHash: string) => {
    if (!hashStore.has(id)) return false;
    hashStore.set(id, { contentHash });
    return true;
  });
  parser.parseFile.mockReset();
  // 后端那一发（第五轮块 2 的 `PATCH /api/novels/:id/hash`）默认回"补上了"：
  // 这一档判的是云端那几发与指纹怎么落，后端那格的手感由 `probe:novels-http` 的 G1..G3 真打 HTTP 判。
  // 不装这一枚的话 `apiFetch()` 回 `undefined`，`res.ok` 当场抛，回执会多一句"后端那一格没补上"。
  vi.mocked(apiFetch).mockReset().mockResolvedValue({
    ok: true, status: 200, json: async () => ({ ok: true, changed: true }),
  } as unknown as Response);

  fake = createFakeCloud({ books: [fakeBook({ content_hash: "h1", title: "起风了", body: BODY })] });
  fetchBackup = globalThis.fetch;
  globalThis.fetch = fake.fetchImpl as unknown as typeof globalThis.fetch;

  cloudStub.reads = 0;
  cloudStub.cfg = { baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: false };
  cloudStub.storedSession = null;
  cloudStub.live = { ok: false, kind: "not_signed_in" };
});

afterEach(() => {
  globalThis.fetch = fetchBackup;
  vi.restoreAllMocks();
});

describe("三态分得开（§19-D-3）", () => {
  it("开关关着：这一段压根不进 DOM，一发都不许往外走", async () => {
    const { container } = render(<BookSelect />);
    await settle(1);
    expect(container.querySelector("[data-cloud-state]")).toBeNull();
    // 标题现在是「云端书库（全用户共用一份）」，所以这里按**子串**找——拿整句精确匹配会退化成一发恒真
    expect(screen.queryByText(/云端书库/)).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("开了但没登录：有这一段、按钮按住，硬点也不发列目录那一发", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    const { container } = render(<BookSelect />);
    await settle(2);

    expect(container.querySelector("[data-cloud-state]")?.getAttribute("data-cloud-state")).toBe("on-signed-out");
    const scan = container.querySelector("#cloud-scan") as HTMLButtonElement;
    expect(scan.textContent).toContain("请先登录云端");
    expect(scan.disabled).toBe(true);
    fireEvent.click(scan);
    await new Promise((r) => setTimeout(r, 0));
    expect(restCalls()).toHaveLength(0);
    expect(screen.getByText(/云端是可选的/)).toBeInTheDocument();
  });

  it("开了也登录了：点读取 → 恰好一发列目录，且带会话", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    fake.setBooks([]);
    await mintSession();
    const { container } = render(<BookSelect />);
    await settle(2);

    const scan = container.querySelector("#cloud-scan") as HTMLButtonElement;
    expect(scan.disabled).toBe(false);
    fireEvent.click(scan);
    await screen.findByText(/云端书库里还没有书/);
    // 列目录那一发**恰好一发**（`getLiveSession` 那发续期由 auth 层自己判，这里桩好了所以不出网）。
    // 一期＝进度之后还多一发 `cloud_data`，所以这一句按路径数——总数判据会把"白打第二遍列目录"放过去。
    expect(booksCalls()).toHaveLength(1);
    expect(booksCalls()[0].hasSession).toBe(true);
    // 进度那一格跟着出的这一发也要有名字：它带会话（不许每刷一次界面就多打一次公网）
    expect(dataCalls()[0]!.hasSession).toBe(true);
    // 二期＝笔记／摘要那一叠，各再加一发读：一颗按钮下面**每一类恰好一发**。
    // 按类数而不是一句"总共 3 发"——把三类并成一个总数，就把"某一类白打了第二遍"放过去了（坑 135 同一族）
    // 三期＝地图／图谱那一叠再 +2 → **5 枚**。这一条换锚之前先红过一次是真的：
    // 产品接上那两发的同一刻，还写着三枚的这一条报的是 `expected ['graphs','maps','notes','progress','summaries'] to deeply equal ['notes','progress','summaries']`
    // ——它数的是"哪几类各打了这一发"，所以某一类没打与某一类白打第二遍都当场露（坑 135 同一族）
    // 期末＝偏好那一格**曾经再 +1 → 6 枚**，2026-10-15 制作人拍「乙」＝口味不上云 ⇒ 那一发连人带格一起撤了，
    // 这一条因此收回到 **5 枚**（撤的时候改的是这条判据本身，不是给它打补丁）。
    const kindOf = (u: { url: string }) => (u.url.match(/kind=eq\.(\w+)/) ?? [])[1] ?? "?";
    const byKind = dataCalls().filter((c) => c.method === "GET").map((c) => kindOf(c)).sort();
    expect(byKind).toEqual(["graphs", "maps", "notes", "progress", "summaries"]);
  });

  /**
   * 一期＝进度：书架那颗按钮顺手合一次云端进度。**这一发红不许把已经成功的目录那一发一起带走**。
   * 炸的是本机库（不是云端）——`listCloudData` 自己会把云端那一发收成 `failed`，测不到"抛出函数外"
   * 这条路径；而真机上 Dexie 读不出列表是会发生的（别的标签页把库锁住／配额炸了）。
   * 红的方式（两支都打过）：刀 **G17** 摘掉 `pullCloudProgress` 的兜底 catch ⇒ 第一句红（《起风了》不见了）；
   * 刀 **G19** 摘掉 `progressPullText` 里 `local` 那一句分支 ⇒ 后两句红（本机没成却说成云端的错）。
   */
  it("进度那一发炸了（本机库读不出列表）：目录照常摆出来，回执单独说实话", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    dbStub.failNovels = true;
    await mintSession();
    const { container } = render(<BookSelect />);
    await settle(2);

    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    // 目录那一发是成功的：书要摆出来、取回出口要给、整段不许被判成错误态
    await screen.findByText("《起风了》");
    expect(container.querySelectorAll("[data-cloud-pull]").length).toBe(1);
    expect(container.querySelector("[data-cloud-error]")).toBeNull();
    // 但进度这一格得说实话，不许静默吞掉；而且要**说对是谁没成**——这台机器读不出列表，不能甩锅给云端
    const notice = container.querySelector("[data-cloud-notice]")?.textContent ?? "";
    expect(notice).toContain("云端进度没取回来");
    expect(notice).toContain("读不出自己的书架");
    expect(notice).not.toContain("云端回了一个没认出来的错");
  });

  /**
   * F2（2026-10-15 夜清点时量到、制作人当场拍「不改行为、把话说清楚」）：云端那五格是
   * **"改动即推、要用才拉"**——另一台改的内容不会在 30 秒那趟同步里自动到这台，
   * 只有①开机／登录那一趟 ②这趟真搬了书 ③手点「读取云端书库」三种时机。
   * 两台都连同一个后端时不受影响（后端那条腿 30 秒就把六张表带过来了）；卡的是只用云端那种用法。
   */
  it("F2 那句实话要在云端那一段里：别的设备改的，要读取一次才到这台", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    const { container } = render(<BookSelect />);
    await settle(2);

    const 云端段 = container.querySelector("[data-cloud-state]")?.textContent ?? "";
    expect(云端段, "这一句不在＝用户会以为同步坏了").toContain("别的设备改的");
  });

  it("库里有书：书名、作者、章数都摆出来", async () => {
    fake.setBooks([
      fakeBook({ content_hash: "h1", title: "起风了", body: BODY }),
      fakeBook({ content_hash: "h2", title: "洛阳旧事", author: "佚名", file_format: "epub", body: BODY }),
    ]);
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);

    await screen.findByText("《起风了》");
    expect(screen.getByText("《洛阳旧事》")).toBeInTheDocument();
    expect(screen.getByText("佚名")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-cloud-pull]").length).toBe(2);
    expect(container.querySelector('[data-cloud-pull="h2"]')).toBeTruthy();
  });
});

describe("读腿落到现有导入链（§19-D-5）", () => {
  beforeEach(async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
  });

  it("点一本 → 假云字节变成 File 交给 parseFile，回执报章数", async () => {
    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n1", title: "起风了", fileName: "起风了.txt" }));
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");

    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);
    await screen.findByText(/已从云端导入《起风了》：2 章/);

    expect(objectCalls()).toHaveLength(1);
    expect(objectCalls()[0].path).toBe("/cloud/storage/v1/object/library/novels/h1.txt");
    expect(objectCalls()[0].hasSession).toBe(true);

    // 入库只能走 parseFile 那一只手，参数得是一只真 File、名字对
    expect(parser.parseFile).toHaveBeenCalledTimes(1);
    const [file] = parser.parseFile.mock.calls[0] as [File, { encoding: string }];
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("起风了.txt");
    // ⚠ **这一格在 jsdom 里判不了正文**：这里实测 `file.text()` 回的是字面量 `[object Blob]`——
    //   jsdom 的 `File` 认不得 fetch 响应那种 Blob（浏览器里同一个类，所以产品代码没问题）。
    //   逐字节的正文比对搬到真浏览器那一档（`e2e/specs/b-cloud-shelf.spec.ts`），别在这里假绿。
    // `skipCloud: true` 是 P2 写腿这一侧的判据：**从云端下来的字节不许再往回传**
    // （那等于白上一次天，还把"云端已有这一本"的幂等问话变成每本都问）。
    expect(parser.parseFile.mock.calls[0][1]).toEqual({ encoding: "auto", skipCloud: true, expectedHash: "h1" });
  });

  /**
   * 格 3（制作人 2026-10-10「那就做云端那道按同名猜的闸，可以真下一次 21 MB」）把这一条**反着老判据**改判：
   * 老那条要求"同名就不给出口、不下第二遍"，而丁之后书的身份＝那份字节的 sha256，
   * 同名而哈希不同就是**另一本**——那道闸拦掉的正是"云上那本改过内容，我这台取不回来"。
   * 判的是两眼：卡片那枚徽章（`onShelf` 里同名那一判）＋运行时那道闸（点下去不许再拦）。
   */
  it("同名而哈希不同＝另一本：卡片仍给出口，点下去真下一遍并上架（格 3）", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      shelfNovel({ id: "n9", title: "起风了", fileName: "起风了.txt", contentHash: "another-hash" }),
    ]);
    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n10", title: "起风了", fileName: "起风了.txt" }));
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");

    expect(screen.queryByText("已在书架"), "同名不再等于同一本，那枚徽章不许再盖住出口").toBeNull();
    expect(container.querySelector('[data-cloud-pull="h1"]')).toBeTruthy();

    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);
    await screen.findByText(/已从云端导入《起风了》：2 章/);
    expect(objectCalls(), "他拍的就是这一发：同名而内容不同要真下去").toHaveLength(1);
    expect(screen.queryByText(/书架上已经有同名的一本/)).toBeNull();
  });

  /**
   * 上面那条判"卡片按内存里那份书架列表给不给出口"，**这一条判的是运行时那道闸还剩的那一半**：
   * 列表是开机时读的，别的标签页刚**按内容**取回过同一本，这一页的卡片还挂着「加入书架」
   * （`savedNovels` 是 stale 的）。少这一臂，"摘掉 `handleCloudImport` 里按哈希那一道"那种坏法
   * 一条判据都不会红——实测刀 KN3 就是为这一臂补的（摘名字那半由上一条判）。
   */
  it("书架列表是旧的（别的标签页刚按内容取回过那一本）→ 点下去仍然先查库，不许白下一遍", async () => {
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    // 列表是异步回来的：拿 `container.querySelector` 当"点完就在"会造出一条只在满负荷机器上红的假红
    // （单跑绿、全量红，实测就是这样），先 `findByText` 等它落定再抓那枚按钮。
    await screen.findByText("《起风了》");
    const pull = container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement;
    expect(pull).toBeTruthy();

    // 换了文件名的同一本（哈希相同）＝丁下就是同一本，这一形仍不许白下
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      shelfNovel({ id: "n9", title: "起风了", fileName: "别的名字.txt", contentHash: "h1" }),
    ]);
    fireEvent.click(pull);
    await screen.findByText(/本机已经有《起风了》这一本（按内容认出来的），这次没再下载/);

    expect(objectCalls(), "按内容认出是同一本之后一个字节都不该下").toHaveLength(0);
    expect(parser.parseFile).not.toHaveBeenCalled();
  });

  it("parseFile 回 null（没解析出正文）→ 回执不许说成功", async () => {
    parser.parseFile.mockResolvedValue(null);
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");
    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);

    // 措辞在第二轮审查后收窄过：原来这一句把"没解析出正文"与"它按指纹认出已在架上了"
    // 并成一句带括号的红字，于是"另一台刚取回过"那一形被说成了失败（见下面那一臂）。
    // 现在这一句只担"解析失败"这一种原因——按指纹跳过那一形走 `[data-cloud-notice]`。
    await screen.findByText(/没有加入书架：解析没通过/);
    expect(screen.queryByText(/已从云端导入/)).toBeNull();
  });
});

describe("红要分开说（照登录页 aff23c0 那五种实话）", () => {
  it("钥匙不对 → 说「地址或 key 不对」，不许混成「云端没有书」", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    // 会话是真的，只有那一把公开钥匙被换成错的：这样红只可能来自 apikey 那一格
    cloudStub.cfg = { ...cloudStub.cfg!, publishableKey: "another-ascii-key" };
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);

    await screen.findByText(CLOUD_ERROR_TEXT.key_bad);
    expect(screen.queryByText(/云端书库里还没有书/)).toBeNull();
  });

  /**
   * key 那格粘进中文/全角空格时，浏览器在 `fetch` 里当场抛（头值只许 ASCII），**一发都没出去**。
   * 旧读数把它报成「连不上云端」，用户就会去查网络。这一格由 e2e 的 BC5b 撞出来，
   * 判据在两层各钉一次：界面说的那句 + 假云收到的条数＝0。
   */
  it("key 里有非 ASCII → 说准是那一格，并且假云一条请求都没收到", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true, publishableKey: "钥匙里有中文" };
    cloudStub.storedSession = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 60_000, userSub: "s1" };
    liveOk();
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);

    await screen.findByText(CLOUD_ERROR_TEXT.illegal_char);
    expect(fake.calls).toHaveLength(0);
  });

  it("会话过期（auth 层回 not_signed_in）→ 那一发列目录不许发出，界面退回未登录态", async () => {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    cloudStub.storedSession = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() - 1, userSub: "s1" };
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);

    await screen.findByText(CLOUD_ERROR_TEXT.not_signed_in);
    expect(restCalls()).toHaveLength(0);
    expect(objectCalls()).toHaveLength(0);
    await waitFor(() =>
      expect(container.querySelector("[data-cloud-state]")?.getAttribute("data-cloud-state")).toBe("on-signed-out"));
  });
});

/**
 * 口径 ㉚／㉜（制作人 2026-10-09 拍）：云端是**全用户共用的一个池子**，书架上列的是"我的 ∪ 池子里的"，
 * 所以每一本都得说清**是谁传上来的**——不是按书名认，是按会话里那只 `userSub` 认。
 *
 * 为什么单独钉这一簇：把 `book.owner_id === cloudMe` 写成恒真（或恒假）在界面上看不出区别，
 * 只有"我自己的那本说『我传的』、别人的那本说『别人传的』"**两条同时成立**才是真的在分人。
 * 云上那一行没带主人时不许猜——猜"我传的"会让人以为删得动，猜"别人传的"会让人以为自己读不到。
 */
describe("池子里这一本是谁传的（㉚㉜）", () => {
  const ME = FAKE_ACCOUNT.sub; // 与 mintSession mint 出的那枚一致（owner 过滤后两者必须同一人）
  const OTHER = "9e2a7c10-0000-4000-8000-aaaaaaaaaaaa";

  async function renderWithOwners(books: Array<{ hash: string; title: string; owner?: string | null }>) {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    // 会话**必须由假云自己 mint**：手写 `accessToken:"a"` 打到假云上等于"云不认这把会话"，
    // 它回 401、列表是空的，红会落在"我的等待方式"上而不是判据上（坑账 94 复发一次，就写在这）。
    // `mintSession()` 把 `userSub` 定成 FAKE_ACCOUNT.sub，所以 owner 用 ME 的那几本才是"我自己的"。
    await mintSession();
    fake.setBooks(
      books.map((b) => fakeBook({ content_hash: b.hash, title: b.title, body: BODY, owner_id: b.owner === undefined ? ME : b.owner })),
    );
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    // 等**列表本身**落定而不是等书名：下面那条"重名的两本"用 `findByText(《同一书名》)` 会撞
    // testing-library 的 multiple matches，那个红是我的等待方式错了，不是产品坏了（坑账 95 同族）
    await waitFor(() => expect(container.querySelectorAll("[data-cloud-pull]").length).toBe(books.length));
    return container;
  }

  const label = (container: HTMLElement, hash: string) =>
    container.querySelector(`[data-cloud-uploader="${hash}"]`)?.textContent ?? null;

  it("同一池子里：我传的说「我传的」，别人传的说「别人传的」（两只同时成立才叫在分人）", async () => {
    const container = await renderWithOwners([
      { hash: "mine", title: "我传的那本", owner: ME },
      { hash: "theirs", title: "别人传的那本", owner: OTHER },
    ]);
    expect(label(container, "mine")).toBe("我传的");
    expect(label(container, "theirs")).toBe("别人传的");
  });

  it("云上那一行没带主人 → 说「主人不明」，不许猜成我传的或不显示", async () => {
    const container = await renderWithOwners([{ hash: "nobody", title: "没盖主人的那本", owner: null }]);
    expect(label(container, "nobody")).toBe("主人不明");
  });

  it("认的是 `owner_id` 而不是书名（同名两本分属两个人时不会一起说成「我传的」）", async () => {
    const container = await renderWithOwners([
      { hash: "mine-twin", title: "重名的那本", owner: ME },
      { hash: "theirs-twin", title: "重名的那本", owner: OTHER },
    ]);
    expect(label(container, "mine-twin")).toBe("我传的");
    expect(label(container, "theirs-twin")).toBe("别人传的");
  });
});

/**
 * 口径 ㉜ 的第 3 步（制作人 2026-10-09「3和4都同意」）：**同一本只认 `content_hash`，不认文件名**。
 *
 * 为什么这一簇单独立：文档 §27 那格缺陷的形状是「从云端重新导入会在服务端书库留下第二份原文」——
 * 旧判定只看 `fileName`，所以把同一本书换个文件名取回来就会真的再入一本（新 id、新章节、新的一份原文）。
 * 这四条把那一格钉死：①异名同内容＝同一本（卡片直接说「已在书架」）；②运行时那道闸也按哈希查
 * （列表是旧的时不许白下一遍）；③**不同名且不同内容必须照常给出口**（不许把新格子长成一扇挡人的门）；
 * ④取回成功后要把云端那一行的哈希落到本机那一本上——不然第②条在这台机器上永远命中不了。
 */
describe("取回按内容哈希并入（㉜ 第 3 步）", () => {
  /** 云端那本固定是 `h1`／`起风了.txt`；本机那本故意换成别的文件名 */
  async function renderScanned(localTwin: NovelMeta | null) {
    vi.mocked(loadAllNovelMeta).mockResolvedValue(localTwin ? [localTwin] : []);
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    fake.setBooks([fakeBook({ content_hash: "h1", title: "起风了", body: BODY })]);
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");
    return container;
  }

  it("本机那本换了文件名但内容哈希相同 → 卡片直接显示「已在书架」，不给取回出口", async () => {
    const container = await renderScanned(
      shelfNovel({ id: "n7", title: "本机这一本", fileName: "本机这一本.txt", contentHash: "h1" } as NovelMeta),
    );
    expect(container.querySelector('[data-cloud-pull="h1"]')).toBeNull();
    expect(container.textContent).toContain("已在书架");
    expect(objectCalls(), "认出同一本之后一个字节都不该再下").toHaveLength(0);
  });

  it("书架列表是旧的（别的标签页刚取回过）→ 点下去仍要先按哈希查库，不许白下一遍", async () => {
    const container = await renderScanned(null);
    const pull = container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement;
    expect(pull).toBeTruthy();

    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      shelfNovel({ id: "n7", title: "本机这一本", fileName: "本机这一本.txt", contentHash: "h1" } as NovelMeta),
    ]);
    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n8", title: "起风了", fileName: "起风了.txt" }));
    fireEvent.click(pull);

    await screen.findByText(/本机已经有《起风了》这一本（按内容认出来的），这次没再下载/);
    expect(objectCalls(), "命中哈希就不该再打对象那一发").toHaveLength(0);
    expect(parser.parseFile).not.toHaveBeenCalled();
  });

  it("不同名**也不同哈希**的一本书必须照常给取回出口（哈希那一格不许长成一扇挡人的门）", async () => {
    const container = await renderScanned(
      shelfNovel({ id: "n7", title: "别的书", fileName: "别的书.txt", contentHash: "deadbeef" } as NovelMeta),
    );
    const pull = container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement;
    expect(pull).toBeTruthy();

    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n8", title: "起风了", fileName: "起风了.txt" }));
    fireEvent.click(pull);
    await screen.findByText(/已从云端导入《起风了》：2 章/);
    expect(objectCalls()).toHaveLength(1);
  });

  it("取回成功之后要把云端那一行的 `content_hash` 落到本机那一本上（下一次才按内容认得出）", async () => {
    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n8", title: "起风了", fileName: "起风了.txt" }));
    const container = await renderScanned(null);
    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);
    await screen.findByText(/已从云端导入《起风了》：2 章/);

    expect(setNovelContentHash).toHaveBeenCalledWith("n8", "h1");
  });
});

/**
 * ㊁：『取回』**一个字都不往云上写**。
 *
 * 这一族以前钉的是丙（制作人 2026-10-12 午「选丙」：点『取回』那一刻把这本名下那五格摘掉），
 * 判据整条反过来了。换口径的理由不是审美：`cloud_data` 主键 `(owner_id, kind, key)` 没有设备那一维
 * ⇒ "这台不要这本"只剩一种翻译（"这个账号不要这本"），而**做这个决定的必须是产生那一次删除动作的台**。
 * 于是摘格那一发搬进 `handleDelete`（删除当场级联三处），『取回』退成一只纯粹的读手。
 *
 * 固有代价①跟着搬到话术里（确认框那句）：**误删之后把正文取回来 = 拿到一本干净的正文**，
 * 那五格已经在删除那一刻没了（除非另一台本机还留着它们、之后又往云上推一次）。
 * 这一族里"云上那五格还在"的几臂因此是**没删过**那一种形，别读成"删了还能拿回来"。
 */
describe("『取回』只是一只读手：一个字都不往云上写（㊁）", () => {
  const OTHER_SUB = "22222222-2222-2222-2222-222222222222";
  const deletes = () => fake.calls.filter((c) => c.method === "DELETE");
  const mine = () => fake.dataRows().filter((r) => r.owner_id === FAKE_ACCOUNT.sub);
  const noticeOf = (c: HTMLElement) => c.querySelector("[data-cloud-notice]")?.textContent ?? "";

  /** 摆好"云上这一本名下五格齐全，外加一格别人的"，并把书架扫出来 */
  async function renderWithCloudCells() {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: "h1", json: { items: [] } });
    fake.putData({ kind: CLOUD_NOTES_KIND, key: "别的书", json: { items: [] } });
    fake.putData({ kind: CLOUD_NOTES_KIND, key: "h1", json: { items: [] }, owner_id: OTHER_SUB });
    vi.mocked(loadAllNovelMeta).mockResolvedValue([]);
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    fake.setBooks([fakeBook({ content_hash: "h1", title: "起风了", body: BODY })]);
    parser.parseFile.mockResolvedValue(shelfNovel({ id: "n8", title: "起风了", fileName: "起风了.txt" }));
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");
    // 起跑前的账要钉死：靶还在。摘格那一发今天只有一个入口（删除那一刻），
    // 所以从扫描到取回这一整趟都不许让它少一行（坑 115 反用：先证明靶还在）
    expect(mine().filter((r) => r.key === "h1"), "这一趟压根不许碰云上那五格").toHaveLength(CLOUD_SHELF_KINDS.length);
    expect(deletes(), "㊁：同步与读腿里都不许有 DELETE").toHaveLength(0);
    return container;
  }

  it("点『取回』⇒ 回执只有「已导入 2 章」那一句，云上我名下那一枚指纹那五格一行不少、DELETE 零发", async () => {
    const container = await renderWithCloudCells();
    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);

    await screen.findByText("已从云端导入《起风了》：2 章");
    expect(noticeOf(container), "摘格那句话今天不该出现（那一发压根没打）").toBe("已从云端导入《起风了》：2 章");
    expect(deletes()).toHaveLength(0);
    expect(mine().filter((r) => r.key === "h1"), "没删过的那本凭什么被摘").toHaveLength(CLOUD_SHELF_KINDS.length);
    expect(fake.dataRows().some((r) => r.kind === CLOUD_NOTES_KIND && r.owner_id === OTHER_SUB), "㊀-D：别人名下那一格不许被带走").toBe(true);
    expect(fake.dataRows().some((r) => r.key === "别的书"), "取回这一本，不许把另一本也带走").toBe(true);
  });

  it("按哈希认出本机已有那本 ⇒ 不下载、也一发都不往云上打（在册的一本更不该被碰）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: "h1", json: { items: [] } });
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    await mintSession();
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      shelfNovel({ id: "n7", title: "本机这一本", fileName: "本机这一本.txt", contentHash: "h1" } as NovelMeta),
    ]);
    fake.setBooks([fakeBook({ content_hash: "h1", title: "起风了", body: BODY })]);
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText(/已在书架/);

    expect(container.querySelector('[data-cloud-pull="h1"]')).toBeNull();
    expect(deletes()).toHaveLength(0);
    expect(mine().filter((r) => r.key === "h1")).toHaveLength(CLOUD_SHELF_KINDS.length);
  });

  it("`parseFile` 没把书交回来 ⇒ 那一本没进书架，云上那五格也一个字没动", async () => {
    const container = await renderWithCloudCells();
    parser.parseFile.mockResolvedValue(null);
    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);

    await screen.findByText(/没有加入书架/);
    expect(deletes()).toHaveLength(0);
    expect(mine().filter((r) => r.key === "h1")).toHaveLength(CLOUD_SHELF_KINDS.length);
  });

  /**
   * 同一件事说两遍、而且第二遍说成失败（第二轮审查后定案的那一格）。
   *
   * 两条查重路各自都可能命中：①点击那一刻按书架查（`savedNovels` ＋ 一次重读）；
   * ②`parseFile` 自己按指纹再查一次（乙口径，命中就跳过并弹一句 info）。
   * ②命中而①没命中＝**下载这一趟里另一台把它取回来了**。此时组件原来会补一句
   * "《X》这本没进书架（没解析出正文，或它按内容已经在书架上了）"的**红字**——
   * 同一件事被说两遍，还把它说成了失败（红字带 `text-destructive`）。
   * 定案：②命中就只说"本机已经有这一本"那一句实话，一个字都不许再补红字。
   */
  it("下载途中另一台把它取回来了 ⇒ 只留「本机已经有这一本」，不许再补一条红字", async () => {
    const container = await renderWithCloudCells();
    const onShelfBook = shelfNovel({ id: "n7", title: "起风了", fileName: "起风了.txt", contentHash: "h1" } as NovelMeta);
    let onShelf = false;
    vi.mocked(loadAllNovelMeta).mockImplementation(async () => (onShelf ? [onShelfBook] : []));
    // ①那一问在 `parseFile` 之前⇒此刻还没上架；②那一问在它之后⇒此刻已经在架上了
    parser.parseFile.mockImplementation(async () => { onShelf = true; return null; });

    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);

    await waitFor(() => {
      expect(container.querySelector("[data-cloud-notice]")?.textContent ?? "").toContain("本机已经有");
    });
    expect(
      container.querySelector("[data-cloud-error]")?.textContent ?? "",
      "同一件事被补成了红字（看着像失败）",
    ).toBe("");
    expect(deletes()).toHaveLength(0);
    expect(mine().filter((r) => r.key === "h1")).toHaveLength(CLOUD_SHELF_KINDS.length);
  });
});

/**
 * ㊁ 规则①：**删除那一刻，做删除动作的这一台把三处一起收**（本机硬删＋后端划卡＋云上按那一枚指纹摘那五格）。
 *
 * 这一族是 ㊁ 把挂点搬回来之后**第一次有直接判据**的那一格：旧档（㊀-C）那句
 * "挂点在这档没有直接判据，按坑 93 记成少牙"今天作废——挂点从『读取云端书库』挪到了那颗『删除』上，
 * 而那颗手在这档点得到（`BookSelect-shelf` 判的是没云那一形，这里判的是开着云的那一形）。
 *
 * 四臂各自的牙：
 * ①开着云＋有指纹 ⇒ 云上**只有那一枚指纹**那五格没了（别的书那格与口味那格照旧），回执当场报格数，
 *   账上那两位（`leave`／云上）都划掉；
 * ②云开关关着 ⇒ 假云一条 rest 都没收到，而且账上**不带指纹**——这台此刻没资格替整个账号摘格；
 * ③开着云但那本没指纹（旧版那一扇门导的）⇒ 摘格那一发压根不打（不许拿 `novelId` 之外的东西猜一枚 key），
 *   本机删除照旧完成；
 * ④那一发红 ⇒ 那句"没有清除……下次同步这台会再说一遍"必须在屏幕上，**而且不许反过来撤销本机那一下硬删**。
 */
describe("㊁ 删除那一刻级联：本机硬删＋后端划卡＋云上按那一枚指纹摘那五格", () => {
  const H = "c".repeat(64);
  const deletes = () => fake.calls.filter((c) => c.method === "DELETE");
  const rest = () => fake.calls.filter((c) => c.path.includes("/rest/v1/"));
  const noticeOf = (c: HTMLElement) => c.querySelector("[data-notice]")?.textContent ?? "";

  async function shelfWithBook(over: { enabled: boolean; hash?: string }) {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([
      shelfNovel({ id: "local-1", title: "这一本", fileName: "这一本.txt", contentHash: over.hash }) as NovelMeta,
    ]);
    hashStore.set("local-1", { contentHash: over.hash });
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: over.enabled };
    if (over.enabled) await mintSession();
    vi.mocked(apiFetch).mockImplementation(async (url) => ({
      ok: true, status: 200, json: async () => (String(url).includes("/leave") ? { novelId: "local-1" } : []),
    }) as unknown as Response);
    const { container } = render(<BookSelect />);
    await settle(over.enabled ? 2 : 1);
    return container;
  }

  beforeEach(() => {
    // factory 里那三只 `vi.fn()` 的调用史不会被 `restoreAllMocks` 清掉，
    // 而这一族读的全是 `toHaveBeenCalledWith`——不清就是拿上一条用例的绿糊这一条（坑 115 同族）
    vi.mocked(enqueuePendingLeave).mockReset();
    vi.mocked(clearPendingLeave).mockReset();
    vi.mocked(markCloudDelivered).mockReset();
    vi.mocked(deleteNovel).mockReset().mockResolvedValue(true);
    aiQueue.cancelNovelTasks.mockClear();
  });

  it("开着云、这本有指纹 ⇒ 云上那一枚指纹那五格一行不剩，别的格照旧，回执当场报格数", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    fake.putData({ kind: CLOUD_NOTES_KIND, key: "别的书", json: { items: [] } });
    const container = await shelfWithBook({ enabled: true, hash: H });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deletes()).toHaveLength(CLOUD_SHELF_KINDS.length));

    expect(deleteNovel).toHaveBeenCalledWith("local-1");
    expect(enqueuePendingLeave).toHaveBeenCalledWith("local-1", H);
    await waitFor(() => expect(clearPendingLeave).toHaveBeenCalledWith("local-1"));
    expect(markCloudDelivered).toHaveBeenCalledWith(["local-1"]);
    expect(fake.dataRows().some((r) => r.key === H), "摘完这一本名下要一行不剩").toBe(false);
    expect(fake.dataRows().some((r) => r.key === "别的书"), "只点这一本，不许把另一本带走").toBe(true);
    expect(deletes().every((c) => c.path.includes("/rest/v1/cloud_data"))).toBe(true);
    expect(deletes().every((c) => c.hasSession)).toBe(true);
    await waitFor(() => expect(noticeOf(container)).toContain("已一并清除 5 条"));
  });

  // 第七轮 P1#4：`cancelNovelTasks` 全仓只有 SummaryPanel 手动停止一个调用点，删除链
  // 没接线——批量总结在飞时删书，剩余章继续逐章落库，指向已删书的孤儿行任何 GC 都
  // 收不到（repositories.ts 的孤儿支只收带 deleted 戳的行），重导同文件随书复活，
  // 与删除确认框「将删除你关于此书的所有数据」的承诺相悖。
  it("删除成功必须取消这本书在飞的 AI 任务（否则批量总结继续逐章落库成孤儿）", async () => {
    await shelfWithBook({ enabled: false });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deleteNovel).toHaveBeenCalledWith("local-1"));
    expect(aiQueue.cancelNovelTasks, "删了书，它的在飞任务必须当场停").toHaveBeenCalledWith("local-1");
  });

  it("云开关关着 ⇒ 假云一条 rest 都没收到，账上那一行**不带指纹**（这台此刻没资格替账号摘格）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    const container = await shelfWithBook({ enabled: false, hash: H });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deleteNovel).toHaveBeenCalledWith("local-1"));

    expect(rest(), "⑩：开关关着连列都不许多发一发").toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(enqueuePendingLeave).toHaveBeenCalledWith("local-1", "");
    expect(markCloudDelivered).not.toHaveBeenCalled();
    expect(fake.dataRows()).toHaveLength(CLOUD_SHELF_KINDS.length);
    expect(noticeOf(container), "压根没发生的事不许凑字").toBe("");
  });

  it("开着云但那本没指纹（旧版那一扇门导的）⇒ 摘格那一发压根不打，本机删除照旧完成", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    const container = await shelfWithBook({ enabled: true, hash: undefined });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deleteNovel).toHaveBeenCalledWith("local-1"));

    expect(deletes(), "没有指纹就没有那句话：不许拿别的东西猜一枚 key 去打").toHaveLength(0);
    expect(enqueuePendingLeave).toHaveBeenCalledWith("local-1", "");
    expect(fake.dataRows()).toHaveLength(CLOUD_SHELF_KINDS.length);
    // #363 审查（E）：确认弹窗承诺过「云上它名下的那五样当场摘掉」，而这一本摘不了 ⇒ 不许静默，
    // 得当场说一句实话（旧形状断言的是 `toBe("")`，等于把"什么都不说"钉成了正确行为）
    expect(noticeOf(container), "摘不了就要说一句实话，不许一个字都不说").not.toBe("");
    expect(noticeOf(container)).toContain("内容标记");
  });

  it("云端回 2xx 却一格没交回 ⇒ 账上那半句不许划（#363 审查：那句承诺的重试不许成为空话）", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    fake.setOptions({ dataDeleteEmpty: true }); // DELETE 回 2xx、交回 0 行
    const container = await shelfWithBook({ enabled: true, hash: H });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(deletes()).toHaveLength(CLOUD_SHELF_KINDS.length));

    expect(markCloudDelivered, "没落地＝没说完，不许划账（划了那句「下次同步再说一遍」就永远不来）").not.toHaveBeenCalled();
    await waitFor(() => expect(noticeOf(container)).toContain("没有清除"));
    expect(noticeOf(container)).toContain("下次同步");
    expect(fake.dataRows(), "云上那五格还在——所以才不能划账").toHaveLength(CLOUD_SHELF_KINDS.length);
  });

  it("退仓时会话不可用 ⇒ 屏幕上要说云上没摘掉、已留待办，不许只 console", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    const container = await shelfWithBook({ enabled: true, hash: H });
    cloudStub.live = { ok: false, kind: "not_signed_in" };
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(noticeOf(container)).toContain("没摘掉"));
    expect(noticeOf(container)).toContain("待办");
    expect(noticeOf(container)).toContain("下次同步");
    expect(deleteNovel, "云上没连上不许把本机删除撤销").toHaveBeenCalledWith("local-1");
  });

  it("云上那一发红 ⇒「没有清除……下次同步这台会再说一遍」必须写在屏幕上，而不许撤销本机那一下硬删", async () => {
    for (const kind of CLOUD_SHELF_KINDS) fake.putData({ kind, key: H, json: { items: [] } });
    const container = await shelfWithBook({ enabled: true, hash: H });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fake.setOptions({ dataWriteForbidden: true });

    fireEvent.click(screen.getByTitle("删除此书"));
    await waitFor(() => expect(noticeOf(container)).toContain("没有清除"));

    expect(deleteNovel, "云上没连上不许把删除本身撤销（这一格踩过：删除点了没反应比留下一格更糟）").toHaveBeenCalledWith("local-1");
    expect(markCloudDelivered, "没送达就不许划账").not.toHaveBeenCalled();
    expect(noticeOf(container)).toContain("下次同步");
    expect(fake.dataRows()).toHaveLength(CLOUD_SHELF_KINDS.length);
  });
});

/**
 * `no_hash` 那一格（文档 §43；制作人 2026-10-09 拍「乙＋丙」）。
 *
 * **乙**＝没指纹的本子不许再静默：`pushNovelProgress` 今天回的是 `{status:"skipped",why:"no_hash"}`
 * （`src/cloud/progress.ts:97-98`），界面上一个字都没有——那本书的进度永远上不了云，没人告诉他为什么。
 * **丙**＝一本没指纹的书给一只「指认原文件」的手。为什么只能让用户动手：指纹＝**导入那一刻的原文字节**
 * 的 sha256（`src/cloud/write.ts:116`），而本机 `NovelRecord`（`src/db/database.ts:9-15`）与后端
 * `server/database.js:23-33` 都只留拆好的正文、不留那份字节 ⇒ 任何"自动重算"都算不回同一枚。
 * 量到的影响面是全量（他真机 7 本／8 张格子，§43.3），所以这一只必须是界面。
 *
 * 两条要紧的牙：①指认之后 `cloud_data` 上**恰好一发**（进度那一发），`key` 是那只文件的 sha256（不是本机 novelId）；
 * ②选中的文件名与书架那本对不上时**先问一次**——按错的字节落指纹会让这本在云端认成另一本，
 * 而那一发覆写下去回不来（取消那一臂要一个字都不写、一发都不出去）。
 *
 * 第五轮「补指纹升级」之后这一簇多了三件事，各自在这一档判一次：
 * - **块 3**：指认顺手把原文也送上云（落在 `cloud_books` 那一行与桶里那只对象上，**不在** `cloud_data` 上
 *   ⇒ "恰好一发"那句数不到它，所以另判一句 `objectCalls()`）；
 * - **便宜件**：那五格各推一发。本档四张叠表都是空的 ⇒ 那四发回 `skipped:empty`（零发），
 *   所以 `cloud_data` 仍然只有进度那一发；"有数据时四格各发一发"那一半在
 *   `src/components/settings/__tests__/HashBackfill.test.tsx` 判（那一档给了真表）；
 * - **块 1**：整只工具换成了共用组件 `HashBackfill`（云中立的那一半在设置页那只上判）。
 */
describe("没指纹的那几本：点名（乙）＋指认原文件（丙）", () => {
  const NOHASH = "n-nohash";
  const WITHHASH = "n-withhash";
  const PICK_NAME = "指认那本.txt";
  const PICK_BODY = "第一章 起风了\n\n这段就是原文件的字节。\n";
  /** 锚由 node 的 crypto 独立算（拿产品自己那份纯 TS 核对，红了分不清是谁错，同 b4 档 `P_HASH`） */
  const PICK_HASH = createHash("sha256").update(Buffer.from(PICK_BODY, "utf8")).digest("hex");

  const dataWrites = () => fake.calls.filter((c) => (c.path.includes("/rest/v1/cloud_data") || c.path.includes("/rest/v1/rpc/put_cloud_cell_if_newer")) && c.method !== "GET");
  /**
   * **列目录**那一发（书架那条读腿）。只能按它自己那条查询串认，不能按"`cloud_books` 上几个 GET"数：
   * 指认那一趟自己就带两发（查这一本在不在云上 ＋ 配额那一发 `select=size_bytes`）——拿总数当判据，
   * 量到的是那两发，不是我这一发（实测踩到：对照臂里"一发都没点过读取"却读到 2）。
   */
  const catalogueLists = () => fake.calls.filter((c) =>
    c.url.includes("/rest/v1/cloud_books") && c.method === "GET" && c.url.includes("order=uploaded_at.desc"));
  const line = (c: HTMLElement, id: string) => c.querySelector(`[data-hash-nohash="${id}"]`);
  const pick = (c: HTMLElement, id: string) => c.querySelector(`[data-hash-pick="${id}"]`) as HTMLButtonElement | null;
  const noticeOf = (c: HTMLElement) => c.querySelector("[data-hash-notice]")?.textContent ?? "";

  /** 本机库里那一格现在是什么（`hashStore` 就是 `setNovelContentHash` 真写过的地方） */
  const pickedHash = () => {
    const h = hashStore.get(NOHASH)?.contentHash;
    return h ? { contentHash: h } : {};
  };

  /** 一只文件进那枚隐藏 input（点「指认原文件」只是把目标记下来并打开选择器） */
  function pickFile(c: HTMLElement, name: string, body: string) {
    const input = c.querySelector("#novel-hash-input") as HTMLInputElement;
    expect(input, "隐藏的文件 input 必须在，不然「指认原文件」没有出口").toBeTruthy();
    fireEvent.change(input, { target: { files: [new File([body], name, { type: "text/plain" })] } });
  }

  /**
   * 书架上两本：一本没指纹（该进名单）、一本带指纹（**对照臂**：不许混进名单）。
   * 名单读的是本机那份列表，所以这里**不点「读取云端书库」**也要出现——顺带钉住"它不多打一发公网"。
   */
  async function shelf(over: { signedIn?: boolean; knownRows?: boolean } = {}) {
    const signedIn = over.signedIn !== false;
    /**
     * 这份读数**跟着 `hashStore` 走**（不是一份写死的数组）：本机那一格是产品写进库里的
     * （`setNovelContentHash`），而「指认做成之后重读一遍」这条改进正是要读到**刚写下去的那一格**。
     * 写死的数组会让重读把书架退回旧读数——红在我的桩上，不是产品上（实测踩到过一次）。
     */
    vi.mocked(loadAllNovelMeta).mockImplementation(async () => [
      shelfNovel({ id: NOHASH, title: "没指纹那本", fileName: PICK_NAME, ...pickedHash() }) as NovelMeta,
      shelfNovel({ id: WITHHASH, title: "带指纹那本", fileName: "另一本.txt", contentHash: "already" }) as NovelMeta,
    ]);
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    if (signedIn) await mintSession();
    // 本机库那两行：真代码里 `setNovelContentHash` 只在那一行存在时才回 `true`
    if (over.knownRows !== false) {
      hashStore.set(NOHASH, {});
      hashStore.set(WITHHASH, { contentHash: "already" });
    }
    const { container } = render(<BookSelect />);
    await settle(2);
    return container;
  }

  /** 让这本有进度可送（`pushNovelProgress` 读 store 里那条，且要求 `chapterIndex` 是整数） */
  const seedPosition = () =>
    useNovelStore.setState({
      readingPositions: { [NOHASH]: { chapterId: "c3", chapterIndex: 2, scrollTop: 120, updatedAt: 1_700_000_000_002 } },
    });

  /**
   * 幂等账（`lastSent`）是**模块级**的：同一枚 `key|章|滚动|设备戳` 第二次见就回 `unchanged`，
   * 而这几条用例用的是同一个固定 `updatedAt`。不清的话第二条"指认同一本"会被认成"内容没变"，
   * 红在我自己的账上（实测红过一次）。`clearProgressSchedule` 就是产品留给测试的那只清账手。
   */
  beforeEach(() => clearProgressSchedule());

  it("没指纹的本子在云端那一段里点名，说清后果与原因；带指纹那本不许混进来", async () => {
    const c = await shelf();
    const list = c.querySelector("[data-hash-nohash-list]");
    expect(list, "有一本没指纹时那一栏必须出现").toBeTruthy();
    expect(list?.textContent).toContain("缺少识别标记");
    // 文案与云解耦（第五轮块 1）：这句说的是"指纹是什么、为什么要你指认"，不再写"它们的阅读进度上不了云"
    // ——那句在云关着时读不通，正是这一块要解开的结（云中立的那一半在设置页那只工具上判）
    expect(list?.textContent).toContain("选择一次原文件");
    expect(list?.textContent).not.toContain("上不了云");
    expect(line(c, NOHASH)?.textContent).toContain("没指纹那本");
    expect(pick(c, NOHASH), "每一本都得有一只自己的手（不许只做一句总述）").toBeTruthy();
    // 对照臂：带指纹的那本必须**不**在名单里——摘掉 `!n.contentHash` 那一判，这一句先红
    expect(line(c, WITHHASH)).toBeNull();
    // 出现这一栏本身不许打公网。`mintSession()` 那发 `/auth/v1/token` 是**测试自己**为了拿真会话打的，
    // 所以按路径判（拿 `fake.calls` 总数会把那一发算成产品的错，实测红过一次）
    expect(restCalls(), "名单只读本机列表，出现它不该多打一发 rest").toHaveLength(0);
    expect(objectCalls()).toHaveLength(0);
  });

  it("云开关关着：那一栏不进 DOM，且假云一条请求都没收到（⑩）", async () => {
    const one = [shelfNovel({ id: NOHASH, title: "没指纹那本", fileName: PICK_NAME }) as NovelMeta];
    vi.mocked(loadAllNovelMeta).mockResolvedValue(one);
    hashStore.set(NOHASH, {});

    /**
     * **对照臂先跑**：同一台机、同一本没指纹的书，开关开着时那一栏必须出现。
     * 不这么写的话"关着不出现"在产品还没这一栏时是恒真的（坑账 126 第三次踩：负向判据必须
     * 站在"东西本该出现"那一侧查一遍）。
     */
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    const on = render(<BookSelect />);
    await settle(1);
    expect(on.container.querySelector("[data-hash-nohash-list]"), "开着必须出现，否则下面那句恒真").toBeTruthy();
    on.unmount();

    cloudStub.cfg = { ...cloudStub.cfg!, enabled: false };
    cloudStub.reads = 0;
    const off = render(<BookSelect />);
    await settle(1);
    expect(off.container.querySelector("[data-hash-nohash-list]")).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("指认同名文件 → 那一格落住（`setNovelContentHash` 收的是那只文件的 sha256）→ 恰好一发进度，`key` 就是那枚哈希", async () => {
    seedPosition();
    const c = await shelf();
    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(dataWrites()).toHaveLength(1));
    expect(setNovelContentHash).toHaveBeenCalledWith(NOHASH, PICK_HASH);
    expect(hashStore.get(NOHASH)?.contentHash, "本机那一行要真的落住，不是只发一发").toBe(PICK_HASH);

    const row = fake.dataRows().find((r) => r.kind === "progress");
    expect(row?.key).toBe(PICK_HASH);
    // 主人那一格是**假云按会话盖章**的那枚（不是客户端填的，也不是组件里那份 `userSub:"s1"`）
    expect(row?.owner_id, "owner 由云端盖章；客户端填的那把不算").toBe(FAKE_ACCOUNT.sub);
    const json = (row?.json ?? {}) as Record<string, unknown>;
    expect(json.chapterIndex).toBe(2);
    expect(json, "章 id 与本机 novelId 都是导入那一刻现造的 UUID，压根不许上云").not.toHaveProperty("chapterId");
    expect(json).not.toHaveProperty("novelId");
    // 回执是这条异步链的后半段写的：同步断言在全量并发时会跑在它前面（实测偶发红），必须等
    await waitFor(() => expect(noticeOf(c)).toContain("已同步到云端"), { timeout: 5000 });
    // 第五轮块 3：指认顺手把**原文那份字节**也送上云。它落在 `cloud_books` 那一行与桶里那只对象上，
    // **不在** `cloud_data` 上——所以上面"恰好一发"那一句数不到它，两处各判一次（这里判真发出去了）
    await waitFor(() => expect(objectCalls().length, "原文那一发要真打出去").toBeGreaterThan(0));
    expect(objectCalls()[0].path).toBe(`/cloud/storage/v1/object/library/novels/${PICK_HASH}.txt`);
    // 便宜件那四发在本档回 `skipped:empty`（这一台的笔记／摘要／地图／图谱都是空的），所以 `cloud_data` 仍然只有进度那一发
    expect(dataWrites()).toHaveLength(1);
    // 补完之后这本不再出现在名单里（用户看得见的闭环）
    await waitFor(() => expect(line(c, NOHASH)).toBeNull());
  });

  it("选中的文件名对不上 → 先问一次；取消则那一格没写、进度一发没出、回执说「一个字都没改」", async () => {
    seedPosition();
    const c = await shelf();
    const asked = vi.spyOn(window, "confirm").mockReturnValue(false);

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, "别的另一本.txt", PICK_BODY);

    await waitFor(() => expect(noticeOf(c)).toContain("没有做任何更改"));
    expect(asked, "名字对不上必须问一次——按错字节落指纹回不来").toHaveBeenCalledTimes(1);
    expect(String(asked.mock.calls[0][0])).toContain("文件名");
    expect(vi.mocked(setNovelContentHash)).not.toHaveBeenCalled();
    expect(hashStore.get(NOHASH)?.contentHash).toBeUndefined();
    expect(dataWrites()).toHaveLength(0);
    expect(line(c, NOHASH), "取消之后这本还在名单上（没补成别说补成）").toBeTruthy();
  });

  it("名字对不上但用户认了 → 就按**选中的那只文件**算（落那枚哈希，一发出去）", async () => {
    seedPosition();
    const c = await shelf();
    vi.spyOn(window, "confirm").mockReturnValue(true);

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, "改了名的同一本.txt", PICK_BODY);

    await waitFor(() => expect(dataWrites()).toHaveLength(1));
    expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH);
    expect(fake.dataRows().find((r) => r.kind === "progress")?.key).toBe(PICK_HASH);
  });

  it("开了但没登录：指纹照样落住，进度那一发**不许出去**，回执要说「还没登录」不说成功（㉒）", async () => {
    seedPosition();
    const c = await shelf({ signedIn: false });

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH));
    expect(dataWrites(), "没有会话就不该有一发写").toHaveLength(0);
    // 回执是这一串的**最后一格**（前面还有后端那一发与云端那几发），要等它出
    // ——等"指纹落本机"那一步只说明链条开头跑完了（这一条与下一条原先都是查得太急，全量跑时偶发红）
    await waitFor(() => expect(noticeOf(c)).toContain("没登录"));
    expect(noticeOf(c)).not.toContain("已同步到云端");
  });

  it("这本在这台还没有阅读进度 → 说实话「还没有阅读进度可送」，并且一发都不许出去", async () => {
    const c = await shelf();

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(hashStore.get(NOHASH)?.contentHash).toBe(PICK_HASH));
    await waitFor(() => expect(noticeOf(c)).toContain("还没有阅读进度"));
    expect(noticeOf(c)).not.toContain("已同步到云端");
    expect(dataWrites()).toHaveLength(0);
  });

  it("那一行在本机压根找不到（书架列表是旧的）→ 不许说「补上了」，要说没落住", async () => {
    seedPosition();
    const c = await shelf({ knownRows: false });

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(noticeOf(c)).toContain("没能完成识别"));
    expect(noticeOf(c)).not.toContain("已同步到云端");
    expect(dataWrites()).toHaveLength(0);
    expect(line(c, NOHASH), "没落住就还得留在名单上").toBeTruthy();
  });

  /**
   * 指认做成之后**这一页自己重读一次**（2026-10-16 制作人：「指认原文件成功后应该自动重新获取并刷新页面」）。
   * 那一声由 `HashBackfill` 发出，**真正重读的是这一页**——所以判据钉在这一页的两样读数上：
   * ①本机那一份重读一次（名单、卡片读的都是它）；②云上目录重列一发（池子里那张卡与
   * 「本机有、云上缺这一份」那一类都跟着它现算）。对照臂：**没读过目录**的那一页一发都不许列。
   */
  it("做成之后 ⇒ 本机那一份重读一次 ＋ 云上目录重列一发（人不用自己去按刷新）", async () => {
    seedPosition();
    const c = await shelf();
    fake.setBooks([]);
    // 先真读一次目录（`cloudScanned` 落下来），"重列一发"才有可比的那一发
    fireEvent.click(c.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText(/云端书库里还没有书/);
    const listOnce = catalogueLists().length;
    const shelfReads = vi.mocked(loadAllNovelMeta).mock.calls.length;

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(noticeOf(c)).toContain("已重新识别完成"));
    await waitFor(() => expect(catalogueLists().length, "云上刚多了一份原文 ⇒ 目录该重列一发").toBe(listOnce + 1));
    expect(vi.mocked(loadAllNovelMeta).mock.calls.length, "本机那一份也要重读一次").toBeGreaterThan(shelfReads);
  });

  it("对照臂：没读过云端目录的那一页 ⇒ 指认之后不许凭空列一发（那一发是用户的手）", async () => {
    seedPosition();
    const c = await shelf();
    expect(catalogueLists(), "这一页还没点过「读取云端书库」").toHaveLength(0);

    fireEvent.click(pick(c, NOHASH) as HTMLButtonElement);
    pickFile(c, PICK_NAME, PICK_BODY);

    await waitFor(() => expect(noticeOf(c)).toContain("已重新识别完成"));
    expect(catalogueLists(), "没读过就不许列：替用户按那颗按钮＝凭空打一发公网").toHaveLength(0);
  });
});
