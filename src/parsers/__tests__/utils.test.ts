/**
 * parsers/utils 测试
 * uuid() 和 createNovel()
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { uuid, createNovel } from "../utils";

describe("uuid", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const originalCrypto = globalThis.crypto;

  afterEach(() => {
    // 恢复全局 crypto
    Object.defineProperty(globalThis, "crypto", {
      value: originalCrypto,
      writable: true,
      configurable: true,
    });
  });

  it("返回符合 UUID v4 格式的字符串", () => {
    const id = uuid();
    expect(id).toMatch(UUID_RE);
  });

  it("每次调用返回不同的值", () => {
    const ids = new Set(Array.from({ length: 100 }, () => uuid()));
    expect(ids.size).toBe(100);
  });

  it("crypto.randomUUID 可用时使用它", () => {
    const mock = vi.fn(() => "00000000-0000-4000-8000-000000000000");
    Object.defineProperty(globalThis, "crypto", {
      value: { randomUUID: mock },
      writable: true,
      configurable: true,
    });
    expect(uuid()).toBe("00000000-0000-4000-8000-000000000000");
    expect(mock).toHaveBeenCalledOnce();
  });

  it("crypto.randomUUID 抛出异常时降级到 fallback", () => {
    const mock = vi.fn(() => { throw new Error("crypto unavailable"); });
    Object.defineProperty(globalThis, "crypto", {
      value: { randomUUID: mock },
      writable: true,
      configurable: true,
    });
    const id = uuid();
    expect(id).toMatch(UUID_RE);
    expect(mock).toHaveBeenCalledOnce();
  });

  it("crypto 不存在时降级到 fallback", () => {
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      writable: true,
      configurable: true,
    });
    const id = uuid();
    expect(id).toMatch(UUID_RE);
  });

  it("crypto.randomUUID 不存在时降级到 fallback", () => {
    Object.defineProperty(globalThis, "crypto", {
      value: {},
      writable: true,
      configurable: true,
    });
    const id = uuid();
    expect(id).toMatch(UUID_RE);
  });
});

describe("createNovel", () => {
  const parseResult = {
    title: "测试小说",
    author: "测试作者",
    totalChars: 1000,
    chapters: [
      { title: "第一章", content: "第一章内容" },
      { title: "第二章", content: "第二章内容" },
      { title: "", content: "无标题章节内容" },
    ],
  };

  it("返回正确的 Novel 结构", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    expect(novel.id).toBeDefined();
    expect(novel.id.length).toBeGreaterThan(0);
    expect(novel.title).toBe("测试小说");
    expect(novel.author).toBe("测试作者");
    expect(novel.fileName).toBe("test.txt");
    expect(novel.fileFormat).toBe("txt");
    expect(novel.totalChars).toBe(1000);
    expect(novel.chapterCount).toBe(3);
    expect(novel.chapters).toHaveLength(3);
    expect(novel.createdAt).toBeGreaterThan(0);
    expect(novel.updatedAt).toBeGreaterThan(0);
  });

  it("每个章节都有唯一的 ID", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    const ids = novel.chapters.map((c) => c.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("章节 index 从 0 开始递增", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    expect(novel.chapters[0].index).toBe(0);
    expect(novel.chapters[1].index).toBe(1);
    expect(novel.chapters[2].index).toBe(2);
  });

  it("所有章节的 novelId 与小说 ID 一致", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    for (const ch of novel.chapters) {
      expect(ch.novelId).toBe(novel.id);
    }
  });

  it("无标题章节使用默认标题", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    expect(novel.chapters[0].title).toBe("第一章");
    expect(novel.chapters[2].title).toBe("第3章");
  });

  it("startOffset/endOffset 正确", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", "f".repeat(64));
    expect(novel.chapters[0].startOffset).toBe(0);
    expect(novel.chapters[0].endOffset).toBe("第一章内容".length);
  });

  it("标题为空时使用文件名", () => {
    const novel = createNovel(
      { ...parseResult, title: "" } as never,
      "《我的小说》.txt",
      "txt",
      "f".repeat(64)
    );
    expect(novel.title).toBe("我的小说");
  });

  it("只传文件名作为标题", () => {
    const novel = createNovel(
      { ...parseResult, title: "" } as never,
      "novel.txt",
      "txt",
      "f".repeat(64)
    );
    expect(novel.title).toBe("novel");
  });

  it("支持 epub 格式", () => {
    const novel = createNovel(parseResult as never, "test.epub", "epub", "f".repeat(64));
    expect(novel.fileFormat).toBe("epub");
  });

  it("没有章节时返回空数组", () => {
    const novel = createNovel(
      { ...parseResult, chapters: [] } as never,
      "test.txt",
      "txt",
      "f".repeat(64)
    );
    expect(novel.chapters).toHaveLength(0);
    expect(novel.chapterCount).toBe(0);
  });
});

/**
 * 口径丁（制作人 2026-10-10）：**书的身份＝那份字节本身**。
 * 旧形状是导入那一刻现造的随机 UUID（每台、每次各一枚），于是"同一本书在不同设备上是不是同一本"
 * 只能靠猜——猜的代价全落在云端那六类格子上：云上只认「第几章」，回到另一台就得重映射，
 * 对不上的那条在界面上没有落点（文档 §45.8）。派生 id 之后两边天然同 id，那一整层不需要了。
 * ①本机旧库②后端③已发包④旧 `.json` 备份**全都不兼容**（制作人原话「①②③ 全都不兼容」＋「旧 .json 也废掉」），
 * 所以这里不写迁移，只钉新形状。
 */
describe("createNovel·身份派生自字节（口径丁）", () => {
  const bytes = "a".repeat(64);
  const other = "b".repeat(64);
  const parseResult = {
    title: "测试小说",
    author: "测试作者",
    totalChars: 1000,
    chapters: [
      { title: "第一章", content: "第一章内容" },
      { title: "第二章", content: "第二章内容" },
      { title: "", content: "无标题章节内容" },
    ],
  };

  it("书 id 就是那份字节的 sha256，不再现造随机串", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", bytes);
    expect(novel.id).toBe(bytes);
    expect(novel.contentHash).toBe(bytes);
  });

  it("章节 id＝`书id-ch索引`（与服务器补的那一枚同一个形状，`server/routes/novels.js:92`）", () => {
    const novel = createNovel(parseResult as never, "test.txt", "txt", bytes);
    expect(novel.chapters.map((c) => c.id)).toEqual([`${bytes}-ch0`, `${bytes}-ch1`, `${bytes}-ch2`]);
    expect(novel.chapters.map((c) => c.novelId)).toEqual([bytes, bytes, bytes]);
  });

  it("同一份字节换个文件名再导＝同一本；换一枚字节就是另一本", () => {
    expect(createNovel(parseResult as never, "test.txt", "txt", bytes).id)
      .toBe(createNovel(parseResult as never, "改了个名字.txt", "txt", bytes).id);
    expect(createNovel(parseResult as never, "test.txt", "txt", other).id).not.toBe(bytes);
  });

  it("拿不到指纹不许退回随机串——两制并存正是这批要消灭的东西", () => {
    expect(() => createNovel(parseResult as never, "test.txt", "txt", "")).toThrow(/指纹/);
  });
});