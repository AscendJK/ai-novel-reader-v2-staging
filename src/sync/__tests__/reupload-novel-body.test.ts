/**
 * `reuploadNovelToServer` 的本体（H7 三处共用的补传手）。
 *
 * 三个调用点（同步循环、确认框、书架「补上传」）的测试都把这一只整个桩掉了，
 * 所以真实实现此前一次都没执行。它坏了不报错：书看起来补上了，服务器那头却
 * 没有指纹、章节顺序乱、或者 join 把成功也一起拖红。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ apiFetch: m.apiFetch }));

import { reuploadNovelToServer } from "../reupload-novel";
import { getUserDB, setCurrentUser } from "@/db/database";

const USER = "reupload-user";
const NOVEL = "reupload-n1";
const HASH = "c".repeat(64);

const localNovel = {
  id: NOVEL, title: "补传那本", author: "作者", fileName: "r.txt", fileFormat: "txt" as const,
  totalChars: 100, chapterCount: 3, contentHash: HASH, createdAt: 5, updatedAt: 9,
};

async function seed() {
  const db = getUserDB();
  await db.novels.put(localNovel as never);
  // 故意乱序写入：取回来时必须按 index 排好
  for (const i of [2, 0, 1]) {
    // A5：目录行不带正文，正文在 `chapterBodies`——这一只的判据正是"送出去的那一发里有没有全文"，
    // 所以两张表都得有，少一边就变成"重传把空章节送上去"这种假绿。
    await db.chapters.put({
      id: `${NOVEL}-ch${i}`, novelId: NOVEL, index: i, title: `第${i + 1}章`,
      startOffset: i * 10, endOffset: i * 10 + 4,
    } as never);
    await db.chapterBodies.put({ id: `${NOVEL}-ch${i}`, novelId: NOVEL, content: `正文${i}` } as never);
  }
}

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as never);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.novels, db.chapters, db.chapterBodies].map((t) => t.clear()));
  m.apiFetch.mockReset();
  m.apiFetch.mockImplementation(async (url: string) => {
    if (String(url).endsWith("/join")) return ok({});
    return ok({ hashDropped: false });
  });
});

describe("reuploadNovelToServer", () => {
  it("本地没有这本 ⇒ 回失败，一发请求都不打", async () => {
    const out = await reuploadNovelToServer("missing");
    expect(out).toEqual({ ok: false, hashDropped: false });
    expect(m.apiFetch).not.toHaveBeenCalled();
  });

  it("成功后：指纹随正文上去、章数按章表算、章节按 index 排序", async () => {
    await seed();
    const out = await reuploadNovelToServer(NOVEL);

    expect(out).toEqual({ ok: true, hashDropped: false });
    const post = m.apiFetch.mock.calls.find(([u]) => u === "/api/novels")!;
    const body = JSON.parse((post[1] as { body: string }).body);
    expect(body.novel).toMatchObject({
      id: NOVEL, title: "补传那本", contentHash: HASH, chapterCount: 3, createdAt: 5, updatedAt: 9,
    });
    expect(body.chapters.map((c: { index: number }) => c.index)).toEqual([0, 1, 2]);
    expect(body.chapters[0]).toMatchObject({ id: `${NOVEL}-ch0`, content: "正文0", startOffset: 0, endOffset: 4 });
    expect(m.apiFetch.mock.calls.some(([u]) => String(u).endsWith(`/api/novels/${NOVEL}/join`))).toBe(true);
  });

  it("后端回 hashDropped=true ⇒ 原样透传给调用方", async () => {
    await seed();
    m.apiFetch.mockImplementation(async (url: string) =>
      String(url).endsWith("/join") ? ok({}) : ok({ hashDropped: true }));

    expect(await reuploadNovelToServer(NOVEL)).toEqual({ ok: true, hashDropped: true });
  });

  it("HTTP 失败 / 网络异常 ⇒ 回失败，join 也不打", async () => {
    await seed();
    m.apiFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as never);
    expect(await reuploadNovelToServer(NOVEL)).toEqual({ ok: false, hashDropped: false });
    expect(m.apiFetch.mock.calls.some(([u]) => String(u).endsWith("/join"))).toBe(false);

    m.apiFetch.mockReset();
    m.apiFetch.mockRejectedValue(new Error("offline"));
    expect(await reuploadNovelToServer(NOVEL)).toEqual({ ok: false, hashDropped: false });
  });

  it("join 失败不影响「书已经传上去」这个事实", async () => {
    await seed();
    m.apiFetch.mockImplementation(async (url: string) =>
      String(url).endsWith("/join")
        ? ({ ok: false, status: 500, json: async () => ({}) } as never)
        : ok({ hashDropped: false }));

    expect(await reuploadNovelToServer(NOVEL)).toEqual({ ok: true, hashDropped: false });
  });

  it("后端回包不是 JSON（空体/坏体）⇒ 只有 ok:true，hashDropped 不许炸", async () => {
    await seed();
    m.apiFetch.mockImplementation(async (url: string) =>
      String(url).endsWith("/join")
        ? ok({})
        : ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } } as never));

    expect(await reuploadNovelToServer(NOVEL)).toEqual({ ok: true, hashDropped: false });
  });
});
