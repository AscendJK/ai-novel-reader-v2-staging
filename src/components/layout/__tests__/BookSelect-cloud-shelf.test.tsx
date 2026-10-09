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
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { BookSelect } from "../BookSelect";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { useBuildStore } from "@/stores/build-store";
import { loadAllNovelMeta, setNovelContentHash } from "@/db/repositories";
import { createFakeCloud, fakeBook, type FakeCloud } from "@/cloud/fake-cloud";
import { CLOUD_ERROR_TEXT } from "@/cloud/client";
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

vi.mock("@/cloud/auth", () => ({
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
}));

vi.mock("@/db/repositories", () => ({
  loadAllNovelMeta: vi.fn().mockResolvedValue([]),
  deleteNovel: vi.fn().mockResolvedValue(undefined),
  loadNovel: vi.fn().mockResolvedValue(null),
  // 第 3 步（㉜）新增的出口：整只 mock 少一个出口会变成"未处理拒绝"，红会砸在别处（坑账那条）
  setNovelContentHash: vi.fn().mockResolvedValue(true),
  // 一期＝进度下云要按**索引**换回本机章节 id。同样一句规矩：mock 少一只出口，红会砸在别处。
  // 这里一律回 `null`＝"这本没那么多章"，进度那一格对不上时不许动本机（`cloud-progress.test.ts` 判它的手感）
  getChapterIdAt: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/db/database", () => ({
  sharedDB: { ragCache: { toArray: vi.fn().mockResolvedValue([]) } },
  getUserDB: () => ({
    novels: {
      put: vi.fn(),
      get: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn(async () => {
        if (dbStub.failNovels) throw new Error("IDB 炸了");
        return [];
      }),
    },
    chapters: { put: vi.fn() },
  }),
}));

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/broadcast", () => ({ broadcast: { onDataChanged: () => () => {}, send: vi.fn() } }));
vi.mock("@/rag/model-loader", () => ({ ensureModelReady: vi.fn().mockResolvedValue(true) }));
vi.mock("@/rag/engines", () => ({ resolveModelKey: () => ENGINE, getEngineDisplayName: (e: string) => e }));
vi.mock("@/rag/build-index", () => ({ buildAndPollRAGIndex: vi.fn(), downloadAndCacheIndex: vi.fn() }));
vi.mock("@/rag/rag-cache-utils", () => ({ onCacheEviction: () => () => {} }));
vi.mock("@/sync/pending-leave", () => ({ enqueuePendingLeave: vi.fn(), clearPendingLeave: vi.fn() }));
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
  cloudStub.storedSession = {
    accessToken: tok.access_token, refreshToken: tok.refresh_token,
    expiresAt: Date.now() + 60_000, userSub: "s1",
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
const dataCalls = () => fake.calls.filter((c) => c.path.includes("/rest/v1/cloud_data"));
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
  useNovelStore.setState({ currentNovel: null, novels: [], readingPositions: {} });
  useUIStore.setState({ offlineMode: false });
  useRAGStore.setState({ engine: ENGINE, cachedKeys: new Set(), lruKeys: new Set() });
  useBuildStore.setState({ builds: new Map() });
  vi.mocked(loadAllNovelMeta).mockReset().mockResolvedValue([]);
  parser.parseFile.mockReset();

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
    // 标题现在是「云端书库（全家共用一份）」，所以这里按**子串**找——拿整句精确匹配会退化成一发恒真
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
    // 进度那一格跟着出的这一发也要有名字：它带会话、且只有一发（不许每刷一次界面就多打一次公网）
    expect(dataCalls()).toHaveLength(1);
    expect(dataCalls()[0].hasSession).toBe(true);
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
    expect(parser.parseFile.mock.calls[0][1]).toEqual({ encoding: "auto", skipCloud: true });
  });

  it("书架上已有同名的一本：不下载、不重复入库，并且把这事说出来", async () => {
    vi.mocked(loadAllNovelMeta).mockResolvedValue([shelfNovel({ id: "n9", title: "起风了", fileName: "起风了.txt" })]);
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("已在书架");

    expect(objectCalls()).toHaveLength(0);
    expect(parser.parseFile).not.toHaveBeenCalled();
    expect(container.querySelector('[data-cloud-pull="h1"]')).toBeNull();
  });

  /**
   * 上面那条判的是"卡片按内存里那份书架列表把出口藏了"，**这一条判的是运行时那道闸**：
   * 列表是开机时读的，别的标签页刚导过同名的一本，这一页的卡片还挂着「加入书架」
   * （`savedNovels` 是 stale 的）。少这一臂，"摘掉 `handleCloudImport` 里的同名检查"那种坏法
   * 一条判据都不会红——实测刀 KN3 就是绿的，所以补了这条。
   */
  it("书架列表是旧的（别的标签页刚导过）→ 点下去仍然先查库，不许白下一遍", async () => {
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    // 列表是异步回来的：拿 `container.querySelector` 当"点完就在"会造出一条只在满负荷机器上红的假红
    // （单跑绿、全量红，实测就是这样），先 `findByText` 等它落定再抓那枚按钮。
    await screen.findByText("《起风了》");
    const pull = container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement;
    expect(pull).toBeTruthy();

    vi.mocked(loadAllNovelMeta).mockResolvedValue([shelfNovel({ id: "n9", title: "起风了", fileName: "起风了.txt" })]);
    fireEvent.click(pull);
    await screen.findByText(/书架上已经有同名的一本，这次没再下载/);

    expect(objectCalls(), "同名的一本不该再下一遍").toHaveLength(0);
    expect(parser.parseFile).not.toHaveBeenCalled();
  });

  it("parseFile 回 null（没解析出正文）→ 回执不许说成功", async () => {
    parser.parseFile.mockResolvedValue(null);
    const { container } = render(<BookSelect />);
    await settle(2);
    fireEvent.click(container.querySelector("#cloud-scan") as HTMLButtonElement);
    await screen.findByText("《起风了》");
    fireEvent.click(container.querySelector('[data-cloud-pull="h1"]') as HTMLButtonElement);

    await screen.findByText(/没解析出正文，书架上没加这本/);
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
 * 口径 ㉚／㉜（制作人 2026-10-09 拍）：云端是**全家共用的一个池子**，书架上列的是"我的 ∪ 池子里的"，
 * 所以每一本都得说清**是谁传上来的**——不是按书名认，是按会话里那只 `userSub` 认。
 *
 * 为什么单独钉这一簇：把 `book.owner_id === cloudMe` 写成恒真（或恒假）在界面上看不出区别，
 * 只有"我自己的那本说『我传的』、别人的那本说『别人传的』"**两条同时成立**才是真的在分人。
 * 云上那一行没带主人时不许猜——猜"我传的"会让人以为删得动，猜"别人传的"会让人以为自己读不到。
 */
describe("池子里这一本是谁传的（㉚㉜）", () => {
  const ME = "s1";
  const OTHER = "9e2a7c10-0000-4000-8000-aaaaaaaaaaaa";

  async function renderWithOwners(books: Array<{ hash: string; title: string; owner?: string | null }>) {
    cloudStub.cfg = { ...cloudStub.cfg!, enabled: true };
    // 会话**必须由假云自己 mint**：手写 `accessToken:"a"` 打到假云上等于"云不认这把会话"，
    // 它回 401、列表是空的，红会落在"我的等待方式"上而不是判据上（坑账 94 复发一次，就写在这）。
    // `mintSession()` 把 `userSub` 定成 `s1`，所以下面 `owner_id:"s1"` 那几本才是"我自己的"。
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
