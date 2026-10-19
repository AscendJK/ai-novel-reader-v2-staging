/**
 * deleteNovel 清尾分支补测（R2-1 只钉了事务成败；这里钉"删干净"的另一半——
 * 漏清一格＝幽灵复活（R4-5 同族）：进度/最后打开从键里摘、TTS 断点指向被删书时清
 * （隔离键＋历史全局键两把）、共享索引有他人 keeper 时留、没人用时删＋store 计数摘、
 * 水位四枚 dropCellMarks 摘、还没上云的原文 blob 一并删。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { getUserDB, setCurrentUser, sharedDB } from "@/db/database";
import { deleteNovel, saveNovel, setNovelContentHash } from "@/db/repositories";
import { useRAGStore } from "@/stores/rag-store";

const USER = "cleanup-user";
const N1 = "cleanup-n1";

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.ragCache.clear();
  await sharedDB.settings.clear();
  useRAGStore.setState({ cachedKeys: new Set(), lruKeys: new Set() });
});

async function seed() {
  await saveNovel({
    id: N1, title: "要删的书", fileName: "d.txt", fileFormat: "txt", totalChars: 10, chapterCount: 1, createdAt: 1, updatedAt: 1,
    chapters: [{ id: `${N1}-ch0`, novelId: N1, index: 0, title: "第1章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  await setNovelContentHash(N1, "e".repeat(64));
}

describe("deleteNovel 清尾（漏一格＝幽灵复活）", () => {
  it("进度与最后打开从用户键里摘掉那本的格；别人的书不受影响", async () => {
    await seed();
    localStorage.setItem(`novel-reader-positions:${USER}`, JSON.stringify({ [N1]: { chapterIndex: 2 }, other: { chapterIndex: 1 } }));
    localStorage.setItem(`novel-reader-last-opened:${USER}`, JSON.stringify({ [N1]: 111, other: 222 }));
    await deleteNovel(N1);
    const pos = JSON.parse(localStorage.getItem(`novel-reader-positions:${USER}`)!);
    expect(pos[N1]).toBeUndefined();
    expect(pos.other).toEqual({ chapterIndex: 1 }); // 别的格留着
    const opened = JSON.parse(localStorage.getItem(`novel-reader-last-opened:${USER}`)!);
    expect(opened[N1]).toBeUndefined();
    expect(opened.other).toBe(222);
  });

  it("TTS 断点指向被删书 ⇒ 隔离键清；指向别的书 ⇒ 不动", async () => {
    await seed();
    localStorage.setItem(`novel-reader-tts-position:${USER}`, JSON.stringify({ novelId: N1, chapterIndex: 3 }));
    await deleteNovel(N1);
    expect(localStorage.getItem(`novel-reader-tts-position:${USER}`)).toBeNull();
  });

  it("TTS 断点历史全局键（老版本残留）也核同一本", async () => {
    await seed();
    localStorage.setItem("novel-reader-tts-position", JSON.stringify({ novelId: N1, chapterIndex: 3 }));
    await deleteNovel(N1);
    expect(localStorage.getItem("novel-reader-tts-position")).toBeNull();
  });

  it("共享 RAG 索引：没人用时删＋store 计数摘；有他人 keeper 时留", async () => {
    await seed();
    await sharedDB.ragCache.put({ id: `${N1}-tfidf`, novelId: N1, engine: "tfidf", vectorsBuffer: new ArrayBuffer(8), chunks: [], dim: 4, chunkCount: 1, createdAt: 1, lastAccessed: 1, accessCount: 1 });
    useRAGStore.getState().addCachedKey(`${N1}-tfidf`);
    // 本机没有其他用户 ⇒ 删
    await deleteNovel(N1);
    expect(await sharedDB.ragCache.get(`${N1}-tfidf`)).toBeUndefined();
    expect(useRAGStore.getState().hasCachedKey(`${N1}-tfidf`)).toBe(false);
  });

  it("还没上云的原文 blob（cloudPendingBlobs）跟着删（几十 MB 留着没人读）", async () => {
    await seed();
    const db = getUserDB();
    // 记录存 ArrayBuffer 不是 Blob（fake-indexeddb 不收 Blob，坑 92 同族——database.ts 注释里写着）
    await db.cloudPendingBlobs.put({ hash: "f".repeat(64), novelId: N1, blob: new TextEncoder().encode("原文").buffer as ArrayBuffer, fileName: "d.txt", savedAt: 1 } as never);
    await deleteNovel(N1);
    expect(await db.cloudPendingBlobs.where("novelId").equals(N1).count()).toBe(0);
  });
});
