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
import { CLOUD_ERROR_TEXT, CLOUD_NOTES_KIND, CLOUD_SUMMARIES_KIND, CLOUD_MAPS_KIND, CLOUD_GRAPHS_KIND, type CloudConfig } from "@/cloud/client";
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

export function HashBackfill({ novels, onAttached, cloudCatalogue, onDone }: {
  /** 本机那份书架列表（与书架那一栏读的是同一份，别在这里自己再读一次——两处各读一次就会漂） */
  novels: NovelMeta[];
  /** 补完之后告诉父组件"这一行的 `contentHash` 变了"，让它自己那份 state 跟上 */
  onAttached?: (novelId: string, hash: string) => void;
  /**
   * H7 云那半（2026-10-15 夜制作人拍「可以扩」）：**云上目录里有的那几枚指纹**。
   * 只有它给出来时第二类名单（本机有指纹、云上却没这一份）才成立——书架那一栏在
   * 「读取云端书库」之后把它递进来（`cloudBooks` 的 `content_hash`）；设置页那只工具不给
   * ⇒ 那一类不在设置页出现（那边没有云目录可读，凭空说"云上缺"就是编）。
   * 为什么需要这一类：云上那份**原文**只有"导入那一刻"与这一只手能送，而删过之后
   * 重新导入同一份字节会认亲、压根不再上传 ⇒ 不扩这一格，云上那份就永远补不回来。
   */
  cloudCatalogue?: ReadonlySet<string>;
  /**
   * 这一回指认**真做成了**之后叫一声（取消／被拦下／抛错都不叫）。调用方据此把这一页的读数重读一次：
   * 补完这一格，云上目录、书架卡片、待上云／待补发那两本账、后端那一趟都跟着变，而它们都不是这组件
   * 的 state——不叫这一声，用户得自己刷一次页面才看得见（2026-10-16 制作人在真机上提的这条）。
   */
  onDone?: () => void;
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

  /**
   * 第二类：**本机有指纹、云上目录里却没有这一份**（被管理页删过、或换过一朵云）。
   * 只在调用方把云目录递进来时成立（见 `cloudCatalogue` 的注释）。
   */
  const cloudMissingNovels = cloudCfg?.enabled === true && cloudCatalogue
    ? novels.filter((n) => !!n.contentHash && !cloudCatalogue.has(n.contentHash))
    : [];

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
      `所选文件叫「${file.name}」，和书架上《${novel.title}》记录的文件名「${novel.fileName}」不一样。\n\n确定要用这个文件识别这本书吗？\n选错了，它在云端会被认成另一本书。`)) {
      setHashNotice(`已取消，《${novel.title}》没有做任何更改。`);
      return;
    }
    setHashingId(novelId);
    try {
      const hash = await sha256Hex(new Uint8Array(await file.arrayBuffer()));
      // H7 云那半：这本**已经有指纹**（第二类名单）⇒ 这是"把云上缺的那一份原文补回来"，不是补指纹。
      // 硬前提：这只文件算出来的指纹必须与书架上那本**逐字符相同**——不同就是另一本书，
      // 拿它去推等于把别人的字节挂在这本的目录行上（那一发覆写下去回不来：别人读的也是同一枚哈希）。
      const reuploadingCloudCopy = !!novel.contentHash;
      if (reuploadingCloudCopy && hash !== novel.contentHash) {
        setHashNotice(`所选文件与《${novel.title}》书架上记录的原始文件不一致——它会被认成另一本书，所以这次没有做任何更改。（要补的是当初导入的那份原文件。）`);
        return;
      }
      // 只写那一格（`setNovelContentHash` 只碰 `contentHash`）。回 false＝这台机器里没有那一行
      if (!reuploadingCloudCopy && !(await setNovelContentHash(novelId, hash))) {
        setHashNotice(`《${novel.title}》没能完成识别：这台设备上找不到这一本（刷新书架再试一次）`);
        return;
      }
      if (!reuploadingCloudCopy) onAttached?.(novelId, hash);
      const parts: string[] = [];

      // 后端那一格：这一发补的是**别的设备**按内容认出这本的凭据（客户端只补得动自己那一行）。
      // 它红了不许动摇本机那一格（本机已经落住），但也不许静默——如实说一句。
      const backendNote = await patchBackendHash(novelId, hash);

      if (cloudOn) {
        const prog = await pushNovelProgress(novelId);
        if (reuploadingCloudCopy) {
          // 这一支**不是**"补指纹"（它本来就有）：进度那一句按它自己的话说，别借用`progressPushText`
          // 那句以"指纹已补上"开头的文案（判据②当场抓到过这句假话）。
          if (prog.status === "pushed") parts.push("阅读进度也已同步到云端");
          else if (prog.status === "failed") parts.push(`阅读进度没能同步：${CLOUD_ERROR_TEXT[prog.reason] ?? "云端回了一个没认出来的错"}`);
        } else {
          parts.push(progressPushText(novel.title, prog));
        }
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
      } else if (reuploadingCloudCopy) {
        parts.push(`《${novel.title}》云端缺少的那一份没有补上：云端书库开关是关的`);
      } else {
        parts.push(`《${novel.title}》已重新识别完成`);
      }

      if (backendNote) parts.push(backendNote);
      if (reuploadingCloudCopy && cloudOn) parts.push(`《${novel.title}》云端缺少的那一份（书目与原文）已补上`);
      setHashNotice(parts.join("；"));
      // 收工那一声：先让人看见回执，再让调用方去重读它自己那份（本机书架／云目录／两本账）。
      // 放在 setHashNotice 之后、且在 finally 之前——这一格已经是"真做成了"，下面没有能翻案的步骤了。
      // **这一声抛了也不许改回执**（外面那个 catch 会把回执写成"指纹没算出来"，而指纹明明算出来了）：
      // 重读是调用方的事，它自己坏了不该反过来诬陷这一格。
      try { onDone?.(); } catch (e) { console.warn("[hash] 指认之后那一声重读抛了:", e); }
    } catch (e) {
      setHashNotice(`没能识别《${novel.title}》：${e instanceof Error ? e.message : "读取文件失败"}`);
    } finally {
      setHashingId(null);
    }
  }, [cloudCfg, novels, onAttached, onDone]);

  if (noHashNovels.length === 0 && cloudMissingNovels.length === 0 && !hashNotice) return null;

  return (
    <div className="space-y-1.5">
      {noHashNovels.length > 0 && (
        <div className="space-y-1.5 rounded border border-dashed p-3" data-hash-nohash-list>
          <p className="text-xs text-muted-foreground">
            有 {noHashNovels.length} 本较早导入的书缺少识别标记。识别标记在导入那一刻由原文件内容算出，
            本机与服务器都没留存那份原始文件——所以需要请你重新选择一次原文件（一次一本）。
            {cloudCfg?.enabled === true
              ? "补上之后，这几本的阅读进度／笔记／摘要／地图／图谱才能同步到云端。"
              : "补上之后，以后要是开启云端书库，这几本的旧内容也能跟着同步上去。"}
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
                {hashingId === n.id ? (cloudCfg?.enabled === true ? "识别并上传中…" : "识别中…") : "选择原文件"}
              </Button>
            </div>
          ))}
        </div>
      )}
      {cloudMissingNovels.length > 0 && (
        <div className="space-y-1.5 rounded border border-dashed p-3" data-hash-cloud-missing-list>
          <p className="text-xs text-muted-foreground">
            有 {cloudMissingNovels.length} 本在云端缺少原文（可能被管理员删除过，或更换过云项目）。
            云端那份原文只在导入时上传，所以需要请你重新选择一次当初的原文件——文件内容必须与书架上这本一致，
            否则会被认成另一本书（不一致时不会做任何更改）。
          </p>
          {cloudMissingNovels.map((n) => (
            <div key={n.id} className="flex items-center justify-between gap-2" data-hash-cloud-missing={n.id}>
              <p className="text-xs truncate min-w-0">
                《{n.title}》<span className="text-muted-foreground">（{n.fileName}）</span>
              </p>
              <Button
                variant="outline"
                size="sm"
                data-hash-cloud-pick={n.id}
                onClick={() => startAttachHash(n.id)}
                disabled={hashingId !== null}
              >
                {hashingId === n.id ? "上传原文中…" : "选择原文件"}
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
        aria-label="选择原文件"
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
    if (!res.ok) {
      // 401／403 ＝ 后端说"这一发没登录"（会话过期／这台压根没连上后端那条腿），不是"这一格写坏了"。
      // 那一句「下次同步会自己再补一次」在没有会话之前是句空话——**会话先回来，同步那一趟才谈得上**，
      // 所以这一支要把前提说出来（2026-10-16 制作人在真机上撞到的就是这一形：他离线时指认，
      // 回执只写着"下次同步会自己再补"，读起来像"马上就补"）。
      if (res.status === 401 || res.status === 403) {
        return `服务器上的记录没能更新（HTTP ${res.status}：当前未登录或登录已过期）——重新连上服务器后，同步时会自动再试一次`;
      }
      return `服务器上的记录没能更新（HTTP ${res.status}）——下次同步时会自动再试一次`;
    }
    const body = await res.json() as { changed?: boolean };
    return body.changed === false ? "服务器上已经有这本书的识别标记，没有改动" : null;
  } catch (e) {
    return `服务器上的记录没能更新（${e instanceof Error ? e.message : "连不上服务器"}）——下次同步时会自动再试一次`;
  }
}
