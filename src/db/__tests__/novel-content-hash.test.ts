/**
 * 本机那一行的内容指纹（`novels.contentHash`）——口径 ㉜ 第 3 步的落点（制作人 2026-10-09「3和4都同意」）。
 *
 * 为什么这一格要在库这一层单独钉：书架上「同一本」这件事**只认 `content_hash`、不认文件名**，
 * 而哈希是**内容的事实**，不是"上云成功了"的回执——所以它必须能独立于云端存在：
 * ①`saveNovel` 那条正常入库路要把它带上；②上云那一腿与从云端取回那一腿都要能事后补写；
 * ③**那一本已经不在了就不许凭空长出一行**（补发路上书早被删掉是真会发生的事）；
 * ④不许把已有哈希改成空串（空串在界面上等于"不知道内容"，会让同一本被当成两本）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { saveNovel, loadAllNovelMeta, loadNovel, setNovelContentHash } from "../repositories";
import { setCurrentUser, deleteUserDB } from "../database";
import type { Novel } from "@/parsers/types";

const USER = "content-hash-user";

function makeNovel(id: string, title: string): Novel {
  const now = Date.now();
  return {
    id, title, author: "作者", fileName: `${title}.txt`, fileFormat: "txt",
    totalChars: 20, chapterCount: 1, createdAt: now, updatedAt: now,
    chapters: [{ id: `${id}-ch-0`, novelId: id, index: 0, title: "第一章", content: "第一章\n正文。", startOffset: 0, endOffset: 7 }],
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
});

afterEach(async () => {
  localStorage.clear();
  try { await deleteUserDB(USER); } catch { /* 库没开过就没得删 */ }
});

describe("novels.contentHash：内容指纹的三条路", () => {
  it("① `saveNovel` 带着哈希入库 → 书架那一列读得回来（按内容认出同一本的凭据）", async () => {
    const novel = { ...makeNovel("n1", "起风了"), contentHash: "aa11" };
    await saveNovel(novel);
    const meta = await loadAllNovelMeta();
    expect(meta.find((m) => m.id === "n1")?.contentHash).toBe("aa11");
  });

  it("② 事后补写：只动那一本的那一格，章节与正文一个字都不许碰", async () => {
    await saveNovel(makeNovel("n1", "起风了"));
    await saveNovel(makeNovel("n2", "洛阳旧事"));

    expect(await setNovelContentHash("n1", "aa11")).toBe(true);

    const one = await loadAllNovelMeta();
    expect(one.find((m) => m.id === "n1")?.contentHash).toBe("aa11");
    // 对照臂：另一本必须**没有**被写上（恒真的"写对了"要有一条"没写错别人"来撑）
    expect(one.find((m) => m.id === "n2")?.contentHash ?? null).toBeNull();
    const full = await loadNovel("n1");
    expect(full?.chapters.map((c) => c.content)).toEqual(["第一章\n正文。"]);
  });

  it("③ 那一本早被删了（补发路上真会这样）→ 返回 false，不许凭空长出一行", async () => {
    await saveNovel(makeNovel("n1", "起风了"));
    expect(await setNovelContentHash("gone", "bb22")).toBe(false);
    const all = await loadNovel("gone");
    expect(all).toBeFalsy();
    expect((await loadAllNovelMeta()).map((m) => m.id)).toEqual(["n1"]);
  });

  it("④ 空串哈希不许落（落了就等于把已知的那本退回成「不知道内容」）", async () => {
    await saveNovel({ ...makeNovel("n1", "起风了"), contentHash: "aa11" });
    expect(await setNovelContentHash("n1", "")).toBe(false);
    expect((await loadAllNovelMeta()).find((m) => m.id === "n1")?.contentHash).toBe("aa11");
  });
});
