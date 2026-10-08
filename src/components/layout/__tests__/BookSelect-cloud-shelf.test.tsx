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
import { loadAllNovelMeta } from "@/db/repositories";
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
}));

vi.mock("@/db/database", () => ({
  sharedDB: { ragCache: { toArray: vi.fn().mockResolvedValue([]) } },
  getUserDB: () => ({ novels: { put: vi.fn() }, chapters: { put: vi.fn() } }),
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
    expect(screen.queryByText("云端书库")).toBeNull();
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
    await screen.findByText("云端书库里还没有你的书");
    // 一发列目录（`getLiveSession` 那发续期由 auth 层自己判，这里桩好了所以不出网）
    expect(restCalls()).toHaveLength(1);
    expect(restCalls()[0].hasSession).toBe(true);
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
    expect(screen.queryByText("云端书库里还没有你的书")).toBeNull();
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
