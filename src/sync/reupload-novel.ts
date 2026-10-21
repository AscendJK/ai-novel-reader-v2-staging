/**
 * 「把这台的一本书（书＋章节）补传回服务器，并 join」——**一只共用的手**（H7，2026-10-15 夜）。
 *
 * 三处调它，形状必须逐字一致（所以收成一只）：①同步那一趟"本机有、服务器名单里没有"的补传
 * （`useSyncOrchestration.ts` 的循环）②H7 那个确认框里用户点了「补上去」③书架上那行
 * 「有 N 本服务器上没有」那颗可逆入口。
 *
 * 边界（点名，别当它是万能的）：
 * - 它**只管服务器**那一份；**云**上那份原文它推不了（那份字节只在导入／「指认原文件」那一刻在手上）。
 * - 指纹带上（`contentHash`）：写入侧是 fill-once（谁先空着谁被补，补上就不许改写），
 *   所以老书补传也能让服务器那一行长出身份；形状不合时后端回 `hashDropped`，由调用方决定怎么说。
 * - `join` 是 fire-and-forget：join 那一发红了不影响"书已经传上去了"这个事实（下次同步会再试）。
 */

import { getUserDB } from "@/db/database";
import { loadChapterTexts } from "@/db/repositories";
import { apiFetch } from "@/lib/api-client";

export interface ReuploadOutcome {
  /** 书与章节那一发成没成（`join` 不影响这个值） */
  ok: boolean;
  /** 后端收下了，但没能把内容指纹记下（形状不对 ⇒ 落 NULL）。调用方据此说一句实话 */
  hashDropped: boolean;
}

export async function reuploadNovelToServer(novelId: string): Promise<ReuploadOutcome> {
  const db = getUserDB();
  const local = await db.novels.get(novelId).catch(() => undefined);
  if (!local) return { ok: false, hashDropped: false };
  const chapters = await db.chapters.where("novelId").equals(novelId).sortBy("index");
  // A5：正文在另一张表上。这里刻意不走 `loadNovel`——那一只手会滤掉软删章，
  // 而后端那一套行是按表里原样送的（换了就是这次改动之外的行为变化）。
  const texts = await loadChapterTexts(novelId);

  let resp: Awaited<ReturnType<typeof apiFetch>>;
  try {
    resp = await apiFetch("/api/novels", {
      method: "POST",
      body: JSON.stringify({
        novel: {
          id: local.id, title: local.title, author: local.author,
          fileName: local.fileName, fileFormat: local.fileFormat,
          totalChars: local.totalChars, chapterCount: chapters.length,
          // 字节指纹只有这台算得出（后端收到的是解析后的正文，不是那份字节），不送它那边就永远没有身份，
          // 而对面按它挂进度／笔记那一格
          contentHash: local.contentHash ?? null,
          createdAt: local.createdAt, updatedAt: local.updatedAt,
        },
        chapters: chapters.map((ch) => ({
          id: ch.id, index: ch.index, title: ch.title, content: texts.get(ch.id) ?? "",
          startOffset: ch.startOffset, endOffset: ch.endOffset,
        })),
      }),
    });
  } catch {
    return { ok: false, hashDropped: false };
  }
  if (!resp.ok) return { ok: false, hashDropped: false };

  let hashDropped = false;
  try { hashDropped = (await resp.json())?.hashDropped === true; } catch { /* 桩/空体：不问 */ }
  await apiFetch(`/api/novels/${novelId}/join`, { method: "POST" }).catch(() => {});
  return { ok: true, hashDropped };
}
