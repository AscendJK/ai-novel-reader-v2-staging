import { useState, useCallback, useRef } from "react";
import { parseTxt } from "@/parsers/txt";
import { parseEpub } from "@/parsers/epub";
import { createNovel } from "@/parsers/utils";
import { saveNovel, findShelfNovelByHash } from "@/db/repositories";
import { isQuotaError } from "@/lib/quota-guard";
import { useNovelStore } from "@/stores/novel-store";
import { apiFetch } from "@/lib/api-client";
import { showToast } from "@/lib/toast-store";
import { broadcast } from "@/lib/broadcast";
import { clearCache } from "@/rag/index";
import { clearNoAutoDownload } from "@/rag/rag-no-auto-download";
import { cloudReceiptText, pushBookToCloud } from "@/cloud/write";
import { sha256HexOfBlob } from "@/cloud/content-hash";
import { loadCloudConfig } from "@/cloud/auth";
import { clearRetired } from "@/sync/retired-books";
import { cancelPendingRetreats } from "@/sync/pending-leave";
import type { Novel } from "@/parsers/types";

// 文件大小限制
const FILE_SIZE_WARNING = 10 * 1024 * 1024; // 10MB
const FILE_SIZE_LIMIT = 100 * 1024 * 1024; // 100MB

/**
 * 格式化文件大小
 */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useFileParser() {
  const [isParsing, setIsParsing] = useState(false);
  const parseCountRef = useRef(0);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const addNovel = useNovelStore((s) => s.addNovel);

  /**
   * @param options.encoding 手动指定 TXT 编码（"auto"/留空 = 自动识别）。
   *   自动识别有失败面（繁体 Big5 被判成 GBK 之类），这是用户唯一的纠错入口，
   *   所以必须从 UI 一路透传到 parseTxt（round 2 R-57）。
   * @param options.skipCloud 这本**不往云端推**。只有一处传它：书架「云端书库」那条读腿
   *   （`BookSelect.handleCloudImport`）——从云上下来的字节再传回去，等于白上一次天，
   *   而且会把"云端已有这一本"的幂等问话变成每本都问一次。默认（本机文件导入）＝推。
   */
  const parseFile = useCallback(async (file: File, options?: { encoding?: string; skipCloud?: boolean; expectedHash?: string }): Promise<Novel | null> => {
    setIsParsing(true);
    parseCountRef.current++;
    setProgress(0);
    setError(null);
    setWarning(null);

    try {
      // 检查文件大小
      if (file.size > FILE_SIZE_LIMIT) {
        throw new Error(`文件太大（${formatFileSize(file.size)}），最大支持 ${formatFileSize(FILE_SIZE_LIMIT)}`);
      }
      if (file.size > FILE_SIZE_WARNING) {
        setWarning(`文件较大（${formatFileSize(file.size)}），解析可能需要较长时间`);
      }

      const ext = file.name.split(".").pop()?.toLowerCase();
      let result;

      if (ext === "epub") {
        setProgress(30);
        result = await parseEpub(file);
      } else if (ext === "txt" || !ext) {
        setProgress(30);
        const encoding = options?.encoding?.trim();
        result = await parseTxt(file, encoding && encoding !== "auto" ? { encoding } : undefined);
      } else {
        throw new Error(`不支持的文件格式: .${ext}。当前支持 .txt 和 .epub 格式。`);
      }

      // 一个字都没有就不上架，与下面"本地存不下就中止、不留幽灵书"是同一条口径：
      // 宁可挡住，也不给书架留一本点开来是空白的卡片（AI 总结还会拿空正文去发请求）。
      // 判的是"去掉空白之后为空"，**不是**"太短"——短书是真实存在的内容，只有空不是。
      if (!result.chapters.some((c) => c.content.trim().length > 0)) {
        throw new Error("没读到任何正文：可能是纯图片/扫描版 EPUB，或 TXT 编码选错了（可手动指定编码重试）");
      }

      setProgress(70);

      // 口径丁：书的身份就是这份文件的 sha256，所以指纹得在入库**之前**拿到。
      // 算不出来就不上架（与上面"一个字都没有的解析结果不许上架"同一口径）——
      // 宁可不进书架，也不留一本只能靠名字猜身份的书；`createNovel` 那一侧还有一道同款闸。
      let contentHash: string;
      try {
        contentHash = await sha256HexOfBlob(file);
      } catch (e) {
        console.error("[useFileParser] 指纹没算出来:", e);
        throw new Error("算不出这份文件的指纹，这本没入库（大文件在内存紧张时会出现，重试一次看看）", { cause: e });
      }

      // 云端目录行给的指纹必须和真正收到的字节对得上。对不上＝这一份正文不是目录指的那本书
      // （对象被换过/传坏/目录行与池子不同步）。此时**在入库之前**就中止：先写再删会留一行
      // id 与 contentHash 分裂的书，之后它名下的五格会永远挂到别人不认识的 key 上。
      if (options?.expectedHash && contentHash !== options.expectedHash) {
        throw new Error("云端目录和正文对不上（指纹不一致），这本没有入库；请让上传它的设备重新上传一次");
      }

      const novel = createNovel(
        result,
        file.name,
        (ext === "epub" ? "epub" : "txt") as "txt" | "epub",
        contentHash
      );

      // 乙口径（制作人 2026-10-10 原话「我不希望发生覆盖，书本已经存在了就跳过」）＋甲的例外
      // （同一晚他「按你的推荐选甲」）：
      // 书的 id 就是那份字节的指纹，所以"重导同一本"落进的是**同一行**，而写入那一只手是
      // 「整行 put ＋ 章节先删再写 ＋ 清掉那一本的向量 ＋ 把进书架的时间刷成现在」——
      // 内容一个字没变，这几样代价全是白付的（最疼的是向量：下次语义检索要从头重建）⇒ 跳过。
      // 但"同一枚字节"不等于"同一个读法"：编码选错再导一次、或章节探测器换了切法，字节相同、解出来的样子不同，
      // 那是修那一本，不是重复导入 ⇒ 比形状，对不上就照旧写入并明说。
      // 形状比**行上存着的那两格**（`chapterCount` ＋ `totalChars`，上一次解析留下的快照）：
      // 都不现数章节——现数的话一旦比快照小（读者删过一章）就把普通重导误判成"换种读法"，顺手把他刚删的那章放回来。
      // 章数那一格是格 1（制作人 2026-10-10「都要」）才补进 `writeNovelOnce` 的，**老行没有它**：
      // 没有＝这台不知道，只能退回"只比字数"。不许把 null 当 0——那会让每一本老书重导一次就被重写一次。
      // 认两格：丁之后新行的 `id`，与老行被「指认原文件」补过的那格 `contentHash`。
      // 查库这一发自己失败就当"没有"继续入库：宁可重复，也不许把一本新书说成"已有"而拒了它。
      let onShelf: Awaited<ReturnType<typeof findShelfNovelByHash>> = null;
      try {
        onShelf = await findShelfNovelByHash(contentHash);
      } catch (e) {
        console.warn("[useFileParser] 按指纹查书架没成，按「没有」继续入库:", e);
      }
      if (onShelf) {
        const sameChapters = onShelf.chapterCount === null || onShelf.chapterCount === novel.chapterCount;
        if (sameChapters && onShelf.totalChars === novel.totalChars) {
          setProgress(100);
          showToast(`《${onShelf.title}》已经在书架上了（按内容认出是同一本，文件名一样也算、改了名字也算），这次没动它`, "info");
          return null;
        }
        // 那本老行没记章数时说「N 字（那一次没记章数）」：不能把不知道的那一格藏起来，
        // 也不能拿 0 去凑——凑出来的这句话是在骗人。
        const storedShape = onShelf.chapterCount === null
          ? `${onShelf.totalChars} 字（那一次没记章数）`
          : `${onShelf.chapterCount} 章／${onShelf.totalChars} 字`;
        showToast(
          `同一份文件，这次读出来的形状不一样（书架上那本《${onShelf.title}》按上一次的读法是 ${storedShape}，`
          + `这次是 ${novel.chapterCount} 章／${novel.totalChars} 字）——按这一次的读法重写那一本`,
          "warn"
        );
      }

      setProgress(90);
      try {
        await saveNovel(novel);
      } catch (e) {
        // 本地保存失败时中止导入：书不进书架、不上传服务器，
        // 避免用户看到章节内容缺失、无法打开的"幽灵书"
        console.error("[useFileParser] saveNovel failed:", e);
        throw new Error(
          isQuotaError(e)
            ? "浏览器存储空间不足，无法保存小说，请在设置 → 存储管理中清理后重试"
            : `保存小说失败: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e }
        );
      }

      // 内容变更后清除旧的 RAG 缓存（重新上传同 ID 小说时避免使用过期索引）
      try {
        clearCache(novel.id);
      } catch (e) { console.warn("[useFileParser] 清除 RAG 缓存失败:", e); }
      // 重传/重导＝显式要这本的新索引：摘掉「清过别自动下」的记名（第八轮 P2 收尾）
      clearNoAutoDownload(novel.id);

      // Upload to server + auto-join (await + retry, 修复根因2：fir-and-forget 导致小说未达服务器)
      const uploadToServer = async (retries = 2): Promise<boolean> => {
        for (let attempt = 1; attempt <= retries; attempt++) {
          try {
            const r = await apiFetch(`/api/novels`, {
              method: "POST",
              body: JSON.stringify({
                novel: {
                  id: novel.id, title: novel.title, author: novel.author,
                  fileName: novel.fileName, fileFormat: novel.fileFormat,
                  totalChars: novel.totalChars, chapterCount: novel.chapterCount,
                  // 导入这一发是后端那行的**第一次**出现，而写入侧是 fill-once（谁先空着谁被补，补上就不许改写）
                  // ⇒ 这一发不送，后端那一副本就一直是"没身份的那一行"，自愈那条腿也带不回来（真后端台架量到 12 行全 NULL）
                  contentHash: novel.contentHash ?? null,
                  createdAt: novel.createdAt,
                },
                chapters: novel.chapters.map((c) => ({
                  id: c.id, novelId: c.novelId, index: c.index,
                  title: c.title, content: c.content,
                  startOffset: c.startOffset, endOffset: c.endOffset,
                })),
              }),
            });
            if (!r?.ok) {
              console.error(`[upload] ${novel.title} attempt ${attempt}/${retries} failed: HTTP ${r?.status}`);
              if (attempt < retries) await new Promise(r => setTimeout(r, 2000));
              continue;
            }
            const data = await r.json();
            const nid = data.novelId;
            if (!nid) {
              console.error(`[upload] ${novel.title}: no novelId in response`);
              if (attempt < retries) await new Promise(r => setTimeout(r, 2000));
              continue;
            }
            // 后端收下了这本、但没能把指纹记下（形状不对 ⇒ 落 NULL）时要说出来（2026-10-15 审查 E9）：
            // 静默丢等于这本在云端永远挂不住那一格，而界面上一个字都没有。
            // ⚠ 这一腿才是**正常导入**的上传路径（同步那一腿只管"本机有、服务器名单里没有"的补传）
            // ——真浏览器复演抓到：只挂在同步那一腿上时，正常导入的用户永远看不到这句话。
            if (data.hashDropped) {
              showToast(`《${novel.title}》已上传到后端，但内容指纹没被收下——它在云端那一格会挂不上`, "warn");
            }
            // Auto-join。第八轮 P1：这是用户亲手导入的腿，带 rejoin:true 摘账号级删除墓碑
            try {
              const jr = await apiFetch(`/api/novels/${nid}/join`, { method: "POST", body: JSON.stringify({ rejoin: true }) });
              if (!jr?.ok) console.error(`[upload] ${novel.title} join failed: HTTP ${jr?.status}`);
            } catch (e) {
              console.error(`[upload] ${novel.title} join error:`, e);
            }
            return true;
          } catch (e) {
            console.error(`[upload] ${novel.title} attempt ${attempt}/${retries} error:`, e);
            if (attempt < retries) await new Promise(r => setTimeout(r, 2000));
          }
        }
        return false;
      };
      const uploaded = await uploadToServer();
      if (!uploaded) {
        console.warn(`[upload] ${novel.title} all retries exhausted, data will sync when server becomes available`);
        showToast("小说已保存到本地，上传到服务器失败，将在有网络时自动同步", "warn");
      }

      setProgress(100);
      // 用户自己把这本弄回来了 ⇒ 那笔"这台退过它"作废（R4-5）。不做的话，这一本的键
      // （`novelId`＝内容 sha256，同一个文件永远是同一个键）会被自己那条记录挡着，
      // 之后同步那一趟再也不会把它搬回来（连"本地章节缺失 ⇒ 从服务器自愈重下"那条路也一起挡住）。
      clearRetired(novel.id);
      // 第八轮 P1：删除账两半（leave/云摘格）也一起作废——旧行挡着 enqueue，重导后再删
      // 那句 leave 永远说不出去。
      cancelPendingRetreats(novel.id);
      addNovel(novel);
      // 通知同浏览器的其他标签页重读书架：它们内存里那份列表是各自开机时读的，
      // 不喊一声就一直停在"还没有这本书"（本地库是同一份，缺的只是重读）
      broadcast.send("data-changed", { kind: "novel-added", id: novel.id });

      // ㉔-A 上架不等云端：卡片已经在书架上了，这一跑**不 await**。云端挂了、库被 paused、
      // 21 MB 那本要算一秒指纹，都不许把"导入一本书"这件事变慢或变红（实测：本机纯 TS 算 21 MB ≈ 0.98 秒）。
      // 失败就挂在「设置 → 云端书库」那一栏等手动补发（㉖-A），这里只补一句实话的 toast。
      // ⚠ 不许复制上面那句「将在有网络时自动同步」：同步载荷里根本没有小说，对上云更是假话（方案 §5）。
      if (options?.skipCloud !== true && (await loadCloudConfig()).enabled === true) {
        void pushBookToCloud({
          novelId: novel.id,
          title: novel.title,
          author: novel.author,
          fileName: novel.fileName,
          fileFormat: novel.fileFormat,
          totalChars: novel.totalChars,
          chapterCount: novel.chapterCount,
          bytes: file,
        })
          .then((outcome) => {
            const text = cloudReceiptText(outcome, novel.title);
            if (!text) return;
            const ok = outcome.status === "uploaded" || outcome.status === "already_there";
            showToast(text, ok ? "success" : "warn");
          })
          .catch((e) => console.error("[cloud] 上云这一跑抛了:", e));
      }
      return novel;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "文件解析失败";
      setError(msg);
      return null;
    } finally {
      parseCountRef.current--;
      if (parseCountRef.current <= 0) setIsParsing(false);
    }
  }, [addNovel]);

  return { parseFile, isParsing, progress, error, warning };
}
