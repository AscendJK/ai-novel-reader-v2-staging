// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

/**
 * 导入这一关的守卫（`useFileParser.parseFile`）。
 *
 * 为什么单独钉：这只 hook 是"用户把一本书交给这个应用"的第一道门，里面有四条已经修过的语义
 * 全靠注释在传话——100MB 拒 / 10MB 提示（`:49-54`）、手动编码要一路透传到 `parseTxt`
 * （round 2 R-57，`:62-65`）、本地存不下时**中止**导入以免留下打不开的"幽灵书"（`:79-91`）、
 * 上传失败不许把书丢掉（`:146-149`）。这些此前一条判据都没有（覆盖地板第 2 档）。
 */
vi.mock("@/parsers/txt", () => ({ parseTxt: vi.fn() }));
vi.mock("@/parsers/epub", () => ({ parseEpub: vi.fn() }));
vi.mock("@/db/repositories", () => ({
  saveNovel: vi.fn(async () => undefined),
  findShelfNovelByHash: vi.fn(async () => null),
}));
vi.mock("@/lib/quota-guard", () => ({ isQuotaError: vi.fn(() => false) }));
vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/broadcast", () => ({ broadcast: { send: vi.fn(), on: vi.fn(), close: vi.fn() } }));
const mClearNoAutoDownload = vi.hoisted(() => vi.fn());
vi.mock("@/rag/index", () => ({ clearCache: vi.fn() }));
vi.mock("@/rag/rag-no-auto-download", () => ({ clearNoAutoDownload: mClearNoAutoDownload }));

const cloud = vi.hoisted(() => ({
  loadCloudConfig: vi.fn(),
  pushBookToCloud: vi.fn(),
}));
vi.mock("@/cloud/auth", () => ({ loadCloudConfig: cloud.loadCloudConfig }));
vi.mock("@/cloud/write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/write")>();
  return { ...actual, pushBookToCloud: cloud.pushBookToCloud };
});

const addNovel = vi.fn();
vi.mock("@/stores/novel-store", () => ({
  useNovelStore: (selector: (s: { addNovel: typeof addNovel }) => unknown) => selector({ addNovel }),
}));

/**
 * 口径丁之后指纹是**入库之前**就要拿到的东西（书的 id 就是它），所以这一只手也在导入的守卫里：
 * 用 hoisted 是因为 `vi.mock` 会被提到 import 之前，默认那只必须给得出合法的 64 位十六进制，
 * 否则上面十几条会一起红在 `createNovel` 的闸上，看不出是谁的错。
 */
const hashImpl = vi.hoisted(() => vi.fn());
vi.mock("@/cloud/content-hash", () => ({ sha256HexOfBlob: hashImpl }));

import { useFileParser } from "@/hooks/useFileParser";
import { parseTxt } from "@/parsers/txt";
import { parseEpub } from "@/parsers/epub";
import { saveNovel, findShelfNovelByHash } from "@/db/repositories";
import { clearCache } from "@/rag/index";
import { isQuotaError } from "@/lib/quota-guard";
import { apiFetch } from "@/lib/api-client";
import { showToast } from "@/lib/toast-store";
import { broadcast } from "@/lib/broadcast";
import { markRetired, isRetired, RETIRED_BOOKS_KEY } from "@/sync/retired-books";
import { wasSeen } from "@/sync/seen-on-server";

const parsed = {
  title: "测试书",
  author: "作者",
  chapters: [
    { title: "第一章", content: "第一章\n" + "正文。".repeat(60) },
    { title: "第二章", content: "第二章\n" + "正文。".repeat(60) },
  ],
  totalChars: 300,
};

/** 一只指定字节数的 File（内容不重要，守卫看的是 size 与扩展名） */
function fileOf(name: string, size: number): File {
  const f = new File([new Uint8Array(0)], name);
  Object.defineProperty(f, "size", { value: size });
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  hashImpl.mockReset().mockResolvedValue("a".repeat(64));
  vi.mocked(parseTxt).mockResolvedValue(parsed as never);
  vi.mocked(parseEpub).mockResolvedValue(parsed as never);
  vi.mocked(saveNovel).mockResolvedValue(undefined as never);
  vi.mocked(findShelfNovelByHash).mockResolvedValue(null as never);
  vi.mocked(isQuotaError).mockReturnValue(false);
  vi.mocked(apiFetch).mockResolvedValue({ ok: true, status: 200, json: async () => ({ novelId: "srv-1" }) } as never);
  cloud.loadCloudConfig.mockReset().mockResolvedValue({ enabled: false });
  cloud.pushBookToCloud.mockReset();
});

const MB = 1024 * 1024;

describe("进门前的三道守卫", () => {
  it("超过 100MB 直接拒：不去解析、不上架，文案把两个数都写出来", async () => {
    const { result } = renderHook(() => useFileParser());
    let returned: unknown;
    await act(async () => {
      returned = await result.current.parseFile(fileOf("巨大.txt", 101 * MB));
    });
    expect(returned).toBeNull();
    expect(parseTxt).not.toHaveBeenCalled();
    expect(saveNovel).not.toHaveBeenCalled();
    expect(addNovel).not.toHaveBeenCalled();
    expect(result.current.error).toContain("文件太大");
    expect(result.current.error).toContain("101.0 MB");
    expect(result.current.error).toContain("100.0 MB");
  });

  it("10~100MB 只是提示，导入照走（不许把警告做成拦路）", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("挺大.txt", 12 * MB));
    });
    expect(result.current.warning).toContain("文件较大");
    expect(result.current.error).toBeNull();
    expect(addNovel).toHaveBeenCalledTimes(1);
  });

  it(".pdf 要说清支持什么，而不是默默按 TXT 解", async () => {    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("说明.pdf", MB));
    });
    expect(result.current.error).toContain("当前支持 .txt 和 .epub 格式");
    expect(parseTxt).not.toHaveBeenCalled();
    expect(parseEpub).not.toHaveBeenCalled();
  });
});

describe("云端取回的指纹闸", () => {
  it("目录行说 a、字节其实是 b ⇒ 入库前中止，不写书架", async () => {
    hashImpl.mockResolvedValue("b".repeat(64));
    const { result } = renderHook(() => useFileParser());
    let returned: unknown;
    await act(async () => {
      returned = await result.current.parseFile(fileOf("云端.txt", MB), { expectedHash: "a".repeat(64) });
    });
    expect(returned).toBeNull();
    expect(result.current.error).toContain("指纹不一致");
    expect(result.current.error).toContain("没有入库");
    expect(saveNovel, "对不上时一行都不许落").not.toHaveBeenCalled();
    expect(addNovel).not.toHaveBeenCalled();
  });

  it("目录行与字节一致 ⇒ 照常入库（闸不是一刀切）", async () => {
    hashImpl.mockResolvedValue("a".repeat(64));
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("云端.txt", MB), { expectedHash: "a".repeat(64) });
    });
    expect(result.current.error).toBeNull();
    expect(addNovel).toHaveBeenCalledTimes(1);
  });
});

describe("解析与落库", () => {
  it("手动指定的编码必须一路传到 parseTxt（这是自动识别失败时用户唯一的纠错入口）", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("繁体.txt", MB), { encoding: "big5" });
    });
    expect(vi.mocked(parseTxt).mock.calls[0][1]).toEqual({ encoding: "big5" });
  });

  it("留空或写 auto 时不许把空设置当成编码传下去", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("a.txt", MB), { encoding: "auto" });
      await result.current.parseFile(fileOf("b.txt", MB), { encoding: "   " });
      await result.current.parseFile(fileOf("c.txt", MB));
    });
    expect(vi.mocked(parseTxt).mock.calls.map((c) => c[1])).toEqual([undefined, undefined, undefined]);
  });

  it("EPUB 走 EPUB 解析器，书的来源格式要记对", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("书.epub", MB));
    });
    expect(parseEpub).toHaveBeenCalledTimes(1);
    expect(parseTxt).not.toHaveBeenCalled();
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(addNovel.mock.calls[0][0].fileFormat).toBe("epub");
  });

  it("本地存不下时中止导入：不进书架、不传服务器，文案指向存储管理", async () => {
    vi.mocked(saveNovel).mockRejectedValue(new Error("QuotaExceededError"));
    vi.mocked(isQuotaError).mockReturnValue(true);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("大书.txt", MB));
    });
    expect(addNovel).not.toHaveBeenCalled();
    // 幽灵书那半句：本地都没有，就不该把目录与章节推给服务器
    expect(apiFetch).not.toHaveBeenCalled();
    expect(result.current.error).toContain("浏览器存储空间不足");
    expect(result.current.error).toContain("存储管理");
  });

  it("保存失败但不是配额时也要中止，且把原话带出来", async () => {
    vi.mocked(saveNovel).mockRejectedValue(new Error("IndexedDB 被别的标签页锁住"));
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("锁住.txt", MB));
    });
    expect(addNovel).not.toHaveBeenCalled();
    expect(result.current.error).toContain("IndexedDB 被别的标签页锁住");
  });

  it("上传服务器失败不许把书丢掉：本地照上架，并告诉用户为什么", async () => {
    // 重试之间有 2 秒真等待（`useFileParser.ts:120`），这一发因此慢一拍；
    // 不用假时钟是因为这里要判的是"重试跑完之后"的状态，拨钟会把 setTimeout 的语义整个换掉
    vi.mocked(apiFetch).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("离线.txt", MB));
    });
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("已保存到本地"), "warn");
    expect(result.current.error).toBeNull();
  });

  it("成功那一趟要喊其他标签页重读书架，且喊的是刚上架那一本", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("新书.txt", MB));
    });
    expect(result.current.progress).toBe(100);
    // 拿"上架那本书的 id"当基准，而不是再取一次返回值：广播错 id 才是这一条要抓的
    const shelved = addNovel.mock.calls[0][0];
    expect(shelved.id).toBeTruthy();
    expect(broadcast.send).toHaveBeenCalledWith("data-changed", { kind: "novel-added", id: shelved.id });
    expect(result.current.isParsing).toBe(false);
  });
});

/**
 * C1（`docs/三端同步情形总表.md` §C 第 1 行）：**只有云端在（后端✗）时导入一本**。
 *
 * 后端那一腿（`POST /api/novels`）两次都不成，界面上那句是
 * 「小说已保存到本地，上传到服务器失败，**将在有网络时自动同步**」。
 * 上面那条只钉了前半句（"已保存到本地"），**承诺那半句平时没人管**——
 * 而它是真的：同步那一趟有一条"本机有、服务器名单里没有 ⇒ POST"的补传腿
 * （`useSyncOrchestration` 的名单循环，H7 控制臂①量的就是那条腿）。
 *
 * 承诺能落到那条腿上，靠的是这本**两个记号都没记上**：
 * ① 不是"我在服务器名单里见过它"（`seen-on-server`：见过却又不在名单里＝要弹确认框问用户，
 *    那句"自动同步"当场变成"下次开机问你一句"）；② 不是退役（`retired-books`：补传那条腿会跳过它）。
 * 少任何一条，这句话就是空的——所以在导入这一侧把"原话一个字不少"与"两个前提都成立"一起钉住。
 */
describe("C1｜后端不在时导入：那句「将在有网络时自动同步」是真的", () => {
  const HASH = "a".repeat(64);
  const posts = () =>
    vi.mocked(apiFetch).mock.calls.filter(
      ([u, i]) => u === "/api/novels" && (i as { method?: string } | undefined)?.method === "POST",
    );

  it("两次都不成 ⇒ 原话（含承诺那半句）＋warn、书上架、没被记成「见过」也没被记成「退役」、真打了两次", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("离线.txt", MB));
    });

    // ①原话：承诺那半句一个字都不许少（换个近义词就算不上）
    expect(showToast).toHaveBeenCalledWith(
      "小说已保存到本地，上传到服务器失败，将在有网络时自动同步",
      "warn",
    );
    // ②承诺的对象还在（本地那份得先立住，不然"以后自动同步"同步的是谁）
    expect(addNovel).toHaveBeenCalledTimes(1);
    const id = addNovel.mock.calls[0][0].id;
    expect(id, "前置：这一本真走到上架那一段才算数").toBe(HASH);
    // ③两个前提：没被记成"见过"（记住＝下一趟要弹确认框），也没被记成退役（记住＝补传那条腿跳过它）
    expect(wasSeen(id), "记成「见过」⇒ 下一趟弹确认框问用户，那句「自动同步」就成了假话").toBe(false);
    expect(isRetired(id), "记成退役 ⇒ 自动补传那条腿会跳过它，这本再也上不去").toBe(false);
    // ④"重试"不是修辞：真打了两发（不然"有网络时"压根没被等过）
    expect(posts(), "只打一发就说'重试失败'＝没给后端第二次机会").toHaveLength(2);
  });

  it("对照臂：成功那趟不许出现这句（成功了还说'上传失败'也是假话）", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("在线.txt", MB));
    });

    const said = vi.mocked(showToast).mock.calls.map((c) => String(c[0]));
    expect(said.some((s) => s.includes("上传到服务器失败")), "后端收下了却说'上传失败'").toBe(false);
    expect(posts(), "成功那趟不该有重试").toHaveLength(1);
  });
});

/**
 * 空正文不许上架（制作人 2026-09-25 定的口径）。
 *
 * 判的是"去掉空白之后一个字都没有"，**不是**"太短"——短书是真实存在的内容，
 * 空书没有任何合法用途，这条线才不会误伤。拦在导入这一步而不是解析器里：
 * "能不能上架"是导入流程的决定，`parseTxt`/`parseEpub` 还要被别处复用。
 */
describe("一个字都没有的解析结果不许上架", () => {
  it("0 字（空 manifest 的 EPUB 就是这个形状）：不落库、不上传、不上架", async () => {
    vi.mocked(parseTxt).mockResolvedValue({
      title: "空书", chapters: [{ title: "全文", content: "" }], totalChars: 0,
    } as never);
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("空书.txt", MB));
    });
    expect(returned).toBeNull();
    expect(saveNovel).not.toHaveBeenCalled();
    expect(addNovel).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(result.current.error).toContain("没读到任何正文");
  });

  it("只有空白与换行：同样算空，不许靠字节数蒙过去", async () => {
    vi.mocked(parseTxt).mockResolvedValue({
      title: "空白书", chapters: [{ title: "全文", content: "\n\n \t　\n  " }], totalChars: 8,
    } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("空白.txt", MB));
    });
    expect(addNovel).not.toHaveBeenCalled();
    expect(result.current.error).toContain("没读到任何正文");
  });

  it("报错要说人话：给出可能的原因（扫描版 EPUB / TXT 编码选错）", async () => {
    vi.mocked(parseTxt).mockResolvedValue({
      title: "空书", chapters: [{ title: "全文", content: "" }], totalChars: 0,
    } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("空书.txt", MB));
    });
    expect(result.current.error).toContain("扫描版");
    expect(result.current.error).toContain("编码");
  });

  it("只有 11 个字的一本书必须照常上架（守卫不许长成「太短就不许」）", async () => {
    vi.mocked(parseTxt).mockResolvedValue({
      title: "极短", chapters: [{ title: "全文", content: "洛阳城下的雪落了三天。" }], totalChars: 12,
    } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("极短.txt", MB));
    });
    expect(result.current.error).toBeNull();
    expect(addNovel).toHaveBeenCalledTimes(1);
  });
});

/**
 * 口径丁（制作人 2026-10-10「就按丁的方案推进」）：**书的 id 就是那份字节的 sha256**。
 *
 * 这一格为什么要单独钉：`createNovel` 那侧只验"给来的串像不像 64 位十六进制"，
 * 它分不清"是不是这份文件的指纹"和"随便一枚指纹"。真接错（拿了上一本的哈希、或拿了文件名的哈希）
 * 会让两本不同的书并成一本，而那正是这一版要消灭的东西——所以判据得钉在**导入这一趟的接线**上。
 */
describe("指纹是入库之前就要拿到的东西（口径丁）", () => {
  it("上架那一本的 id 与 contentHash 都＝这份字节的指纹", async () => {
    const HASH = "f".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("指认.txt", MB));
    });
    // 拿真正上架那一本当基准，不再取一次返回值：传错哈希只有在这里才看得见
    const shelved = addNovel.mock.calls[0][0];
    expect(shelved.id, "书 id 就是指纹，不再是现造的随机串").toBe(HASH);
    expect(shelved.contentHash).toBe(HASH);
    expect(hashImpl).toHaveBeenCalledTimes(1);
  });

  it("算不出指纹：不落库、不上传、不上架，文案要说清是指纹这一步没过去", async () => {
    hashImpl.mockRejectedValue(new Error("DOMException: 内存不足"));
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("算不出.txt", MB));
    });
    expect(returned).toBeNull();
    expect(saveNovel).not.toHaveBeenCalled();
    expect(addNovel).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(result.current.error).toContain("指纹");
  });

  it("拿到的不是 64 位十六进制（空串／半截）也不许上架——不许悄悄退回随机串", async () => {
    hashImpl.mockResolvedValue("");
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("半截.txt", MB));
    });
    expect(addNovel).not.toHaveBeenCalled();
    expect(saveNovel).not.toHaveBeenCalled();
    expect(result.current.error).toContain("指纹");
  });
});

/**
 * 乙口径（制作人 2026-10-10 原话「当然该是乙，我不希望发生覆盖，书本已经存在了就跳过」）。
 *
 * 为什么丁会把这格顶出来：id＝那份字节的 sha256，所以"换个文件名再导同一本"落进**同一行**，
 * 而写入那一只手是「整行 put ＋ 章节先删再写 ＋ clearCache ＋ createdAt 刷成现在」——
 * 内容明明一个字没变，代价却全是白付的。这一档判的就是"跳过那一趟一处都不许动"。
 */
describe("同指纹已经在书架上就跳过，不许覆盖（乙）", () => {
  it("库里已有那一本且形状对得上：不落库、不清向量、不出网、不上架、不广播，只给一句「没动它」", async () => {
    const HASH = "c".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: HASH, title: "起风了", fileName: "起风了.txt", totalChars: 300, chapterCount: 2,
    } as never);
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("起风了(副本).txt", MB));
    });
    expect(returned).toBeNull();
    expect(findShelfNovelByHash).toHaveBeenCalledWith(HASH);
    expect(saveNovel, "跳过就是跳过：整行 put 会把文件名与 createdAt 一起换掉").not.toHaveBeenCalled();
    expect(clearCache, "那一本的向量不许被清").not.toHaveBeenCalled();
    expect(apiFetch, "不许把同一本再推给后端一次").not.toHaveBeenCalled();
    expect(addNovel).not.toHaveBeenCalled();
    expect(broadcast.send, "本机什么都没变，不该喊其他标签页重读").not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("已经在书架上"), "info");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("没动它"), "info");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("起风了"), "info");
    expect(result.current.error, "跳过不是失败，不许挂红字").toBeNull();
  });

  it("按 contentHash 那一格认出老行（被「指认原文件」补过指纹的）：回执照样报书名、照样一处不动", async () => {
    const HASH = "d".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: "legacy-uuid", title: "旧库那本", fileName: "旧.txt", totalChars: 300, chapterCount: 2,
    } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("旧库那本-重命名.txt", MB));
    });
    expect(saveNovel).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("旧库那本"), "info");
  });

  /**
   * 甲口径（制作人 2026-10-10「按你的推荐选甲」）：同一枚字节**不等于**同一个读法。
   * 编码选错再导一次，字节没变、解出来的形状变了——那是修那一本，不是重复导入，
   * 所以要照常写入（并清掉那一本的向量，这一次清是应该的），回执要把两边的章数与字数都念出来。
   */
  it("同一枚指纹但这次读出来的形状不同（选错编码再导）：照旧写入，回执点名「按这一次的读法重写那一本」", async () => {
    const HASH = "e".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: HASH, title: "繁體新事", fileName: "繁體新事.txt", totalChars: 88, chapterCount: 1,
    } as never);
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("繁體舊事.txt", MB), { encoding: "utf-8" });
    });
    expect(returned, "重写这一支要真上架").not.toBeNull();
    expect(saveNovel).toHaveBeenCalledTimes(1);
    expect(clearCache, "内容真的变了，这一次该清向量").toHaveBeenCalledTimes(1);
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("重写那一本"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("繁體新事"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("1 章／88 字"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("2 章／300 字"), "warn");
    expect(result.current.error).toBeNull();
  });

  /**
   * 格 1（制作人 2026-10-10「都要」，顺序先 2 再 1）拆的就是这一形：**字数一样、章被切歪**。
   * 它是真实会出现的——`totalChars` 是整份正文的长度（`parsers/txt.ts:233` 的 `normalized.length`），
   * 与切几刀无关，所以章节探测器换了切法、编码之外的那一类解析改动，都会留下"字数没变但章数变了"。
   * 之前只比字数 ⇒ 这一形被当重复跳过，那一本就永远停在切歪的样子。现在章数那格进了行上，要一起比。
   */
  it("字数相同、章数不同（切法换了）：也算换读法，要重写并点名两边的章数", async () => {
    const HASH = "f".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: HASH, title: "切歪的那本", fileName: "同一份.txt", totalChars: 300, chapterCount: 1,
    } as never);
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("同一份-换种切法.txt", MB));
    });
    expect(returned, "这一形今天要真重写，不许再当重复跳过").not.toBeNull();
    expect(saveNovel).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("这次读出来的形状不一样"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("1 章／300 字"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("2 章／300 字"), "warn");
  });

  /**
   * 「不知道」不等于"那次切成 0 章"：格 1 之前写下的行压根没有章数那一格（`findShelfNovelByHash` 回 null）。
   * 拿 null 当 0 的话，他库里那几本老书每重导一次都被读成"换种读法" ⇒ 整行重写＋向量清掉，
   * 正好把乙要避免的代价挨着一本本付一遍。所以这一格只能退回"只比字数"。
   */
  it("老行没记章数（回 null）＋字数对得上：仍按重复跳过，不许把不知道当 0", async () => {
    const HASH = "a".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: HASH, title: "升级之前那本", fileName: "老书.txt", totalChars: 300, chapterCount: null,
    } as never);
    const { result } = renderHook(() => useFileParser());
    let returned: unknown = "没调用";
    await act(async () => {
      returned = await result.current.parseFile(fileOf("老书-重导.txt", MB));
    });
    expect(returned).toBeNull();
    expect(saveNovel, "不知道章数就退回只比字数：这一形仍不许动那一行").not.toHaveBeenCalled();
    expect(clearCache).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("已经在书架上"), "info");
  });

  it("老行没记章数而字数不同：重写照走，回执要如实说那一次没记章数", async () => {
    const HASH = "b".repeat(64);
    hashImpl.mockResolvedValue(HASH);
    vi.mocked(findShelfNovelByHash).mockResolvedValue({
      id: HASH, title: "没记章数的那本", fileName: "老书.txt", totalChars: 88, chapterCount: null,
    } as never);
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("老书-换种读法.txt", MB));
    });
    expect(saveNovel).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("88 字（那一次没记章数）"), "warn");
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("2 章／300 字"), "warn");
  });

  it("对照臂：库里没有那一本时，落库／清向量／上传／上架／广播一处都不能少（跳过那两条不许站在空场上）", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("新书.txt", MB));
    });
    expect(findShelfNovelByHash).toHaveBeenCalledTimes(1);
    expect(saveNovel).toHaveBeenCalledTimes(1);
    expect(clearCache).toHaveBeenCalledTimes(1);
    // 第九轮 P3-2：重传/重导是显式解禁——清过缓存记名的那本书，交一遍新文件后
    // 自动下载腿必须重新工作（删掉 useFileParser.ts 那行 clearNoAutoDownload 就会红）
    expect(mClearNoAutoDownload, "重传/重导必须摘掉「清过别自动下」的记名").toHaveBeenCalledTimes(1);
    expect(mClearNoAutoDownload).toHaveBeenCalledWith(vi.mocked(saveNovel).mock.calls[0][0].id);
    expect(apiFetch).toHaveBeenCalled();
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(broadcast.send).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });

  it("查库这一发本身失败：不许把一本新书说成「已有」——照常入库（宁可重复也不误拒）", async () => {
    vi.mocked(findShelfNovelByHash).mockRejectedValue(new Error("IndexedDB 被别的标签页锁住"));
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("新书.txt", MB));
    });
    expect(saveNovel).toHaveBeenCalledTimes(1);
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });
});

/**
 * 导入那一发要把字节指纹送给后端（文档 §55.7，2026-10-10 真后端台架抓出来的）。
 *
 * 为什么值得单钉一条：POST `/api/novels` 在产品里有**三条**腿（这里的导入、
 * `syncJoinedNovels` 的自愈补传、`handleOrphaned` 的孤儿补传），而后端写入侧是
 * **fill-once**——先到那一发定身份。上一批只给自愈那条带上了指纹，真后端那一跑
 * 量回来是 12 行新记录 `content_hash` 全 NULL：因为**导入才是那行的第一次出现**。
 * 这一形假绿层看不出来（三条腿各在各自的调用点），jsdom 也只有自愈那条有判据。
 */
describe("导入那一发要把身份一起送上去", () => {
  it("POST /api/novels 的正文里要带 contentHash，且与 `id` 同源（口径丁：id 就是这枚指纹）", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("指纹.txt", MB));
    });
    const calls = vi.mocked(apiFetch).mock.calls as Array<[string, { method?: string; body?: string } | undefined]>;
    const upload = calls.find(([u, init]) => u === "/api/novels" && init?.method === "POST");
    expect(upload, "导入这一趟压根没往后端传书 ⇒ 这一判据量的就不是导入那条腿").toBeTruthy();
    const body = JSON.parse(upload![1]!.body!) as { novel: { id?: string; contentHash?: string } };
    expect(body.novel.contentHash, "不送指纹 ⇒ 后端那一副本永远空着那一格，别的腿再来也补不上第一次").toBe("a".repeat(64));
    expect(body.novel.id, "一格新格旧＝两台各认各的身份").toBe(body.novel.contentHash);
  });
});

/**
 * R4-5 的另一半：用户**自己**把这本弄回来时，那笔"这台退过它"必须当场作废。
 *
 * 主判据（`useSyncOrchestration-joined`）只钉了"退过的书同步那一趟不许搬回来"，而
 * `useFileParser` 落地那一刻那句 `clearRetired` **摘掉没有任何一条用例会红** —— 于是这条出口
 * 是死的：键是内容 sha256（同一个文件永远是同一个键），那本从此既不会被同步搬回来，
 * 连"本地章节缺失 ⇒ 从服务器自愈重下"那条路也一起被挡着，而用户手里明明有这本书。
 */
describe("R4-5：自己把书导回来 ⇒ 那笔「这台退过它」当场作废", () => {
  beforeEach(() => {
    localStorage.removeItem(RETIRED_BOOKS_KEY);
  });

  it("再导入同一份字节（同一个键）⇒ 记号消失", async () => {
    const HASH = "a".repeat(64);
    markRetired(HASH);
    expect(isRetired(HASH), "前置：记号得先真的记下了，否则下面那条绿是空的").toBe(true);

    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("弄回来了.txt", MB));
    });

    expect(addNovel, "前置：这一本得真的走到上架那一段（作废就是写在那一段里的）").toHaveBeenCalledTimes(1);
    expect(addNovel.mock.calls[0][0].id).toBe(HASH);
    expect(isRetired(HASH), "自己弄回来的书还被自己那条记号挡着：同步与自愈重下两条路一起是死的").toBe(false);
  });

  it("导入的是另一本：这一台其它记号一枚都不许动（不许写成「一导书就全清」）", async () => {
    const OTHER = "b".repeat(64);
    markRetired(OTHER);

    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("另一本.txt", MB));
    });

    expect(addNovel.mock.calls[0][0].id).toBe("a".repeat(64));
    expect(isRetired(OTHER), "清错对象＝刚退过的那几本又会被同步搬回来（正是 R4-5 要挡的事）").toBe(true);
  });
});

/**
 * 上传腿剩下的三种回执（此前只钉了"两次 500"那一形）：
 *  - 服务器 200 却没给 novelId ⇒ 必须当失败重试，不是"上传成功但没 id"；
 *  - hashDropped ⇒ 书上传成功，但指纹没落住必须说出来（正常导入唯一的提示路径）；
 *  - join 失败只是 join 失败，不许把已经传上去的书说成没传。
 * 以及云上那一跑的两种回执（成功上传 / 排队等补发）。
 */
describe("上传腿：没 novelId / hashDropped / join 失败 / 云端回执", () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as never);
  const posts = () => vi.mocked(apiFetch).mock.calls.filter(
    ([u, i]) => u === "/api/novels" && (i as { method?: string } | undefined)?.method === "POST",
  );

  it("第一次 200 但没 novelId ⇒ 重试；第二次拿到 id ⇒ 正常成功", async () => {
    let n = 0;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (url === "/api/novels" && (init as { method?: string } | undefined)?.method === "POST") {
        n += 1;
        return n === 1 ? ok({}) : ok({ novelId: "srv-1" });
      }
      return ok({});
    });

    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("重试.txt", MB)); });

    expect(n, "没 id 那一发不能算数").toBe(2);
    expect(posts()).toHaveLength(2);
    expect(vi.mocked(showToast).mock.calls.map((c) => String(c[0])).some((s) => s.includes("上传到服务器失败"))).toBe(false);
    expect(vi.mocked(apiFetch).mock.calls.some(([u]) => String(u).includes("/api/novels/srv-1/join"))).toBe(true);
  }, 20000);

  it("两次都 200 却没 novelId ⇒ 当上传失败，书仍留在本地并给承诺那半句", async () => {
    vi.mocked(apiFetch).mockResolvedValue(ok({}));

    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("无id.txt", MB)); });

    expect(posts()).toHaveLength(2);
    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      "小说已保存到本地，上传到服务器失败，将在有网络时自动同步",
      "warn",
    );
  }, 20000);

  it("hashDropped ⇒ 上传算成功，但必须点名「指纹没被收下」", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (url === "/api/novels") return ok({ novelId: "srv-1", hashDropped: true });
      return ok({});
    });

    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("掉指纹.txt", MB)); });

    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("内容指纹没被收下"),
      "warn",
    );
    expect(vi.mocked(showToast).mock.calls.map((c) => String(c[0])).some((s) => s.includes("上传到服务器失败"))).toBe(false);
  });

  it("join 那一发失败 ⇒ 书已经传上去了，不许说成上传失败", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (url === "/api/novels") return ok({ novelId: "srv-1" });
      if (String(url).endsWith("/join")) return { ok: false, status: 500, json: async () => ({}) } as never;
      return ok({});
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("join红.txt", MB)); });

    expect(addNovel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showToast).mock.calls.map((c) => String(c[0])).some((s) => s.includes("上传到服务器失败"))).toBe(false);
    expect(errSpy.mock.calls.flat().join(" ")).toContain("join failed");
    errSpy.mockRestore();
  });

  it("云端上传成功 ⇒ 回执报书名与体积；排队 ⇒ 说清没传上去、可去补发", async () => {
    cloud.loadCloudConfig.mockResolvedValue({ enabled: true });
    cloud.pushBookToCloud.mockResolvedValue({
      status: "uploaded", contentHash: "a".repeat(64), sizeBytes: 1024, alreadyThere: false,
    });
    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("上云.txt", MB)); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("已把《测试书》传到云端"), "success",
    ));

    vi.mocked(showToast).mockClear();
    cloud.pushBookToCloud.mockResolvedValue({ status: "queued", contentHash: "a".repeat(64), reason: "quota", usedBytes: 1 });
    const second = renderHook(() => useFileParser());
    await act(async () => { await second.result.current.parseFile(fileOf("排队.txt", MB)); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("暂时不上传"), "warn",
    ));
  });

  it("云开关关着 ⇒ 云端那一跑一发都不发", async () => {
    cloud.loadCloudConfig.mockResolvedValue({ enabled: false });
    const { result } = renderHook(() => useFileParser());
    await act(async () => { await result.current.parseFile(fileOf("不传云.txt", MB)); });
    await new Promise((r) => setTimeout(r, 0));
    expect(cloud.pushBookToCloud).not.toHaveBeenCalled();
  });
});
