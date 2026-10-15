/**
 * 「补齐指纹」——老书（指纹功能上线之前导的）在本机与后端两处都没有 `content_hash`，
 * 而这一格是**云端五格与别的设备按内容认出这本**的唯一凭据。
 *
 * 为什么要有这一只手：指纹＝**导入那一刻原文字节的 sha256**（`src/cloud/write.ts`），
 * 而本机 `NovelRecord` 与后端 `novels` 都只留拆好的正文、不留那份字节 ⇒ 任何"自动重算"都算不回同一枚，
 * 只能请用户重新指认一次原文件（一次一本）。
 *
 * 它跟云**没有**关系（第五轮块 1 要解开的就是这个结）：
 * - 老实现把入口与那只手都长在「云端书库」那一块里（`cloudCfg.enabled === true` 才进 DOM、才不早退）
 *   ⇒ 不用云的人根本补不了指纹，之后想用云时那些旧内容也挂不上；
 * - 现在这一只是**共用组件**：书架那一栏（云开着才显示，守口径 ㉒）与设置页那只工具都用它。
 *   本机那一格照走，云那几发只在 `cloudOn` 时做——所以云关着时它一个字都不往公网发。
 *
 * 一次指认做四件事（顺序要紧）：
 * 1. 算指纹 → 落本机那一行（`setNovelContentHash`）；
 * 2. 补后端那一格（`PATCH /api/novels/:id/hash`，fill-once；`changed:false` 如实说"没改写"）；
 * 3. 云开着时把**那五格各推一发**——那几格是"数据一变动才发一发"，补完指纹只是把门打开，
 *    旧内容不会自己上去（本机没有那一类时那几发回 `skipped:empty`，零发，也不许拿"没有"去抹云上那一格）；
 * 4. 云开着时顺手把**原文那份字节**也送上云（`pushBookToCloud`）：云上那份原文原先只有"导入那一刻"送过，
 *    老书从来没送过 ⇒ 不补这一发，云端永远只有五格、没有正文。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { NovelMeta } from "@/parsers/types";
import { setNovelContentHash } from "@/db/repositories";
import { apiFetch } from "@/lib/api-client";
import { sha256Hex } from "@/cloud/content-hash";
import { loadCloudConfig } from "@/cloud/auth";
import { CLOUD_NOTES_KIND, CLOUD_SUMMARIES_KIND, CLOUD_MAPS_KIND, CLOUD_GRAPHS_KIND, type CloudConfig } from "@/cloud/client";
import { pushNovelProgress, progressPushText } from "@/cloud/progress";
import { pushNovelCell, CLOUD_CELL_LABEL, type CloudCellKind } from "@/cloud/cell";
import { pushNovelStack, CLOUD_STACK_LABEL, type CloudStackKind } from "@/cloud/stack";
import { pushBookToCloud, cloudReceiptText } from "@/cloud/write";

/**
 * iOS 检测（与书架那一档同一口径）：iOS Safari / iOS 版 Edge 的文件选择器会严格遵循 accept 属性，
 * 导致没有关联 App 的 .txt/.epub 被置灰无法选择 ⇒ iOS 上不设 accept，选入之后再按扩展名筛。
 */
const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** 云上那五格里除进度之外的四个（进度单独走 `pushNovelProgress`，它的回执另有话说） */const EXTRA_KINDS: Array<{ kind: CloudCellKind | CloudStackKind; label: string; push: (novelId: string) => Promise<{ status: string }> }> = [
  { kind: CLOUD_NOTES_KIND, label: CLOUD_CELL_LABEL.notes, push: (id) => pushNovelCell(id, CLOUD_NOTES_KIND) },
  { kind: CLOUD_SUMMARIES_KIND, label: CLOUD_CELL_LABEL.summaries, push: (id) => pushNovelCell(id, CLOUD_SUMMARIES_KIND) },
  { kind: CLOUD_MAPS_KIND, label: CLOUD_STACK_LABEL.maps, push: (id) => pushNovelStack(id, CLOUD_MAPS_KIND) },
  { kind: CLOUD_GRAPHS_KIND, label: CLOUD_STACK_LABEL.graphs, push: (id) => pushNovelStack(id, CLOUD_GRAPHS_KIND) },
];

export function HashBackfill({ novels, onAttached }: {
  /** 本机那份书架列表（与书架那一栏读的是同一份，别在这里自己再读一遍——两处各读一次就会漂） */
  novels: NovelMeta[];
  /** 补完之后告诉父组件"这一行的 `contentHash` 变了"，让它自己那份 state 跟上 */
  onAttached?: (novelId: string, hash: string) => void;
}) {
  const [cloudCfg, setCloudCfg] = useState<CloudConfig | null>(null);
  const [hashingId, setHashingId] = useState<string | null>(null);
  const [hashNotice, setHashNotice] = useState<string | null>(null);
  const hashInputRef = useRef<HTMLInputElement>(null);
  const hashTargetRef = useRef<string | null>(null);

  // 只读本机那一份配置（`loadCloudConfig` 是纯 IndexedDB 读，出现这一栏不打公网）
  useEffect(() => {
    let alive = true;
    loadCloudConfig().then((cfg) => { if (alive) setCloudCfg(cfg); }).catch(() => { /* 读不出＝当没开云 */ });
    return () => { alive = false; };
  }, []);

  const noHashNovels = novels.filter((n) => !n.contentHash);

  const startAttachHash = useCallback((novelId: string) => {
    hashTargetRef.current = novelId;
    setHashNotice(null);
    hashInputRef.current?.click();
  }, []);

  /**
   * 用户指认的那只文件就是锚点的来源。文件名与书架那本对不上时**先问一次**——
   * 按错的字节落指纹，这本在云端会认成另一本书，而那一发覆写下去回不来（别人读的也是同一枚哈希）。
   */
  const attachHash = useCallback(async (novelId: string, file: File) => {
    // 云那几发（进度／笔记／摘要／地图／图谱／原文）只在开关开着时做；
    // **本机那一格与后端那一格照走**——补指纹这件事不该被"开不开云"挡住（第五轮块 1）。
    const cloudOn = cloudCfg?.enabled === true;
    const novel = novels.find((n) => n.id === novelId);
    if (!novel) {
      setHashNotice("书架列表里没有这一本（刷新一次再试）");
      return;
    }
    if (file.name !== novel.fileName && !window.confirm(
      `这只文件叫「${file.name}」，和书架上《${novel.title}》记的文件名「${novel.fileName}」不一样。\n\n确定要按这只文件算指纹吗？\n按错了，这本在云端会认成另一本书。`)) {
      setHashNotice(`已取消，《${novel.title}》的指纹一个字都没改。`);
      return;
    }
    setHashingId(novelId);
    try {
      const hash = await sha256Hex(new Uint8Array(await file.arrayBuffer()));
      // 只写那一格（`setNovelContentHash` 只碰 `contentHash`）。回 false＝这台机器里没有那一行
      if (!(await setNovelContentHash(novelId, hash))) {
        setHashNotice(`《${novel.title}》的指纹没落住：这台机器里找不到那一本（刷新书架再看一次）`);
        return;
      }
      onAttached?.(novelId, hash);
      const parts: string[] = [];

      // 后端那一格：这一发补的是**别的设备**按内容认出这本的凭据（客户端只补得动自己那一行）。
      // 它红了不许动摇本机那一格（本机已经落住），但也不许静默——如实说一句。
      const backendNote = await patchBackendHash(novelId, hash);

      if (cloudOn) {
        parts.push(progressPushText(novel.title, await pushNovelProgress(novelId)));
        // 便宜件：那五格是"数据一变动才发一发"，补完指纹只是把门打开，旧内容不会自己上去。
        // 本机没有那一类时回 `skipped:empty`（零发），所以只有真推上去的才点名。
        const pushed: string[] = [];
        for (const extra of EXTRA_KINDS) {
          const outcome = await extra.push(novelId);
          if (outcome.status === "pushed") pushed.push(extra.label);
        }
        if (pushed.length) parts.push(`另把${pushed.join("、")}也推上云`);
        // 块 3：云上那份原文原先只有"导入那一刻"送过，老书从来没送过 ⇒ 不补这一发云端只有五格、没有正文
        const uploadLine = cloudReceiptText(await pushBookToCloud({
          novelId,
          title: novel.title,
          author: novel.author,
          fileName: novel.fileName,
          fileFormat: novel.fileFormat,
          totalChars: novel.totalChars,
          chapterCount: novel.chapterCount,
          bytes: file,
        }), novel.title);
        if (uploadLine) parts.push(uploadLine);
      } else {
        parts.push(`《${novel.title}》的指纹已补上`);
      }

      if (backendNote) parts.push(backendNote);
      setHashNotice(parts.join("；"));
    } catch (e) {
      setHashNotice(`《${novel.title}》的指纹没算出来：${e instanceof Error ? e.message : "读那只文件失败"}`);
    } finally {
      setHashingId(null);
    }
  }, [cloudCfg, novels, onAttached]);

  if (noHashNovels.length === 0 && !hashNotice) return null;

  return (
    <div className="space-y-1.5">
      {noHashNovels.length > 0 && (
        <div className="space-y-1.5 rounded border border-dashed p-3" data-hash-nohash-list>
          <p className="text-xs text-muted-foreground">
            有 {noHashNovels.length} 本没有指纹。指纹是导入那一刻的原文字节算出来的，
            本机与后端都没留那份字节——所以要请你重新指认一次原文件（一次一本）。
            {cloudCfg?.enabled === true
              ? "补上之后，这几本的阅读进度／笔记／摘要／地图／图谱才能跟着上云。"
              : "补上之后，以后要是开了云端书库，这几本的旧内容也能跟着上去。"}
          </p>
          {noHashNovels.map((n) => (
            <div key={n.id} className="flex items-center justify-between gap-2" data-hash-nohash={n.id}>
              <p className="text-xs truncate min-w-0">
                《{n.title}》<span className="text-muted-foreground">（{n.fileName}）</span>
              </p>
              <Button
                variant="outline"
                size="sm"
                data-hash-pick={n.id}
                onClick={() => startAttachHash(n.id)}
                disabled={hashingId !== null}
              >
                {hashingId === n.id ? (cloudCfg?.enabled === true ? "算指纹／上传中…" : "算指纹中…") : "指认原文件"}
              </Button>
            </div>
          ))}
        </div>
      )}
      {/* 回执留在名单**外面**：最后一本补完之后那一栏会消失，回执不能跟着一起没了 */}
      {hashNotice && <p className="text-xs text-muted-foreground" data-hash-notice>{hashNotice}</p>}
      <input
        ref={hashInputRef}
        type="file"
        id="novel-hash-input" name="novel-hash-input"
        aria-label="指认原文件"
        accept={isIOS ? undefined : ".txt,.epub"}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = hashTargetRef.current;
          // 立刻清掉：不清的话"再指认同一只文件"不再触发 change（同一只 input 的值没变）
          e.target.value = "";
          hashTargetRef.current = null;
          if (!file || !target) return;
          void attachHash(target, file);
        }}
      />
    </div>
  );
}

/**
 * 补后端那一格。返回**要拼进回执的那一句**（成功且真改了就不占字数）。
 * 这一发红了不影响本机那一格（已经落住），但必须说出来——静默丢弃是这仓库里最难查的一种。
 */
async function patchBackendHash(novelId: string, contentHash: string): Promise<string | null> {
  try {
    const res = await apiFetch(`/api/novels/${novelId}/hash`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contentHash }),
    });
    if (!res.ok) return `后端那一格没补上（HTTP ${res.status}）——下次上传这本时会自己再补一次`;
    const body = await res.json() as { changed?: boolean };
    return body.changed === false ? "后端那一格已经有一枚指纹了，没改写" : null;
  } catch (e) {
    return `后端那一格没补上（${e instanceof Error ? e.message : "连不上后端"}）——下次上传这本时会自己再补一次`;
  }
}
