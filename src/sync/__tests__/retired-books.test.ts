/**
 * 「这台退过哪几本」那本账（R4-5）本体的判据。
 *
 * 主判据在 `useSyncOrchestration-joined.test.ts`（同步那一趟读它）与 `useFileParser-guards.test.ts`
 * （自己弄回来时清它）——但**这个模块自己一条直接判据都没有**。它的读点长在最不能出事的地方：
 * `syncJoinedNovels` 那一趟从头到尾都在读它，所以这里最要紧的不是"记没记住"，而是
 * **它什么情况下都不许抛**：读抛＝整趟同步断在半路，写抛＝用户按下的删除变成失败。
 */
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  RETIRED_BOOKS_KEY, markRetired, isRetired, clearRetired, pruneRetired,
} from "../retired-books";
import { userKey } from "@/lib/user-utils";

const ALICE = "alice";
const BOB = "bob";

/** 存储里那把键（不带登录名时就是基名，见 `userKey`） */
const raw = () => localStorage.getItem(userKey(RETIRED_BOOKS_KEY));
const stored = (): string[] => JSON.parse(raw() ?? "[]") as string[];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", ALICE);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("记一笔", () => {
  it("记下能读回来；同一本记两次只留一条（去重）", () => {
    markRetired("book-1");
    markRetired("book-1");
    markRetired("book-2");
    expect(stored()).toEqual(["book-1", "book-2"]);
    expect(isRetired("book-1")).toBe(true);
  });

  it("对照臂：没记过的那本返 false（否则「一律返 true」也能骗过上面那条）", () => {
    markRetired("book-1");
    expect(isRetired("book-2")).toBe(false);
  });

  it("空串不记（调用点给不出 id 时不许往账上塞一条空的）", () => {
    markRetired("");
    expect(raw()).toBeNull();
  });

  it("两个登录名各退各的：换个人就看不见上一任那笔账", () => {
    markRetired("book-1");
    localStorage.setItem("sync-username", BOB);
    expect(isRetired("book-1"), "B 看见 A 退过的书＝B 那几本来路不明的书永远搬不下来").toBe(false);
    markRetired("book-2");
    localStorage.setItem("sync-username", ALICE);
    expect(stored()).toEqual(["book-1"]);
  });
});

describe("自己弄回来时清一笔", () => {
  it("只摘那一枚，别的还在；没记过的调用是 no-op（不抛、不凭空写出一条空账）", () => {
    markRetired("book-1");
    markRetired("book-2");
    clearRetired("book-1");
    expect(stored()).toEqual(["book-2"]);

    clearRetired("book-9");
    expect(stored()).toEqual(["book-2"]);
  });

  it("账上是空的时调它也不抛（不许凭空写出一条 []）", () => {
    clearRetired("book-1");
    expect(raw()).toBeNull();
  });
});

describe("拿到成功名单后收账", () => {
  it("只留服务器仍说 joined 的那些：名单里没有的、说 false 的，一律划掉", () => {
    markRetired("book-1");
    markRetired("book-2");
    markRetired("book-3");
    pruneRetired(new Set(["book-1"]));
    expect(stored()).toEqual(["book-1"]);
  });

  it("服务器一个都不认（管理页硬删／账号已退干净）⇒ 一本不留", () => {
    markRetired("book-1");
    pruneRetired(new Set());
    expect(raw(), "留着一个服务器已经不认的 id ＝他说的那种死数据").toBe("[]");
  });
});

/**
 * 下面两条钉的是"什么情况下都不许抛"。读点长在同步那一趟里，抛一次就是整趟同步断掉；
 * 写点长在用户按下的删除那一发上，抛一次就是"删除失败了"（其实书早退了）。
 */
describe("坏数据与写不进去都不许抛", () => {
  it("账上是一段坏 JSON：读它返 false，再记一笔能盖掉它（不是整本账永久作废）", () => {
    localStorage.setItem(userKey(RETIRED_BOOKS_KEY), "{这不是 JSON");
    expect(isRetired("book-1")).toBe(false);
    markRetired("book-1");
    expect(stored()).toEqual(["book-1"]);
  });

  it("账上不是数组（被别的代码写成对象／字符串）：同样当空账读，不抛", () => {
    for (const junk of ['{"a":1}', '"book-1"', "null", "42"]) {
      localStorage.setItem(userKey(RETIRED_BOOKS_KEY), junk);
      expect(isRetired("book-1"), `坏形状 ${junk} 让读点抛了＝同步整趟断在这里`).toBe(false);
    }
  });

  it("配额满／这台机器拒绝写：记不下就记不下，绝不把用户的删除变成一次失败", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(() => markRetired("book-1")).not.toThrow();
    expect(() => clearRetired("book-1")).not.toThrow();
    expect(() => pruneRetired(new Set())).not.toThrow();
  });
});
