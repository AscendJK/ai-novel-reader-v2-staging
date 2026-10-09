// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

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
vi.mock("@/db/repositories", () => ({ saveNovel: vi.fn(async () => undefined) }));
vi.mock("@/lib/quota-guard", () => ({ isQuotaError: vi.fn(() => false) }));
vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/toast-store", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/broadcast", () => ({ broadcast: { send: vi.fn(), on: vi.fn(), close: vi.fn() } }));
vi.mock("@/rag/index", () => ({ clearCache: vi.fn() }));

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
import { saveNovel } from "@/db/repositories";
import { isQuotaError } from "@/lib/quota-guard";
import { apiFetch } from "@/lib/api-client";
import { showToast } from "@/lib/toast-store";
import { broadcast } from "@/lib/broadcast";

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
  vi.mocked(isQuotaError).mockReturnValue(false);
  vi.mocked(apiFetch).mockResolvedValue({ ok: true, status: 200, json: async () => ({ novelId: "srv-1" }) } as never);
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

  it(".pdf 要说清支持什么，而不是默默按 TXT 解", async () => {
    const { result } = renderHook(() => useFileParser());
    await act(async () => {
      await result.current.parseFile(fileOf("说明.pdf", MB));
    });
    expect(result.current.error).toContain("当前支持 .txt 和 .epub 格式");
    expect(parseTxt).not.toHaveBeenCalled();
    expect(parseEpub).not.toHaveBeenCalled();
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
