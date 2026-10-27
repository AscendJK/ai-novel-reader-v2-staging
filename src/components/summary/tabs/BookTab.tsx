/**
 * 全书分析 Tab 组件
 * 从 SummaryPanel.tsx 中提取
 */

import { useState, useEffect } from "react";
import { Clock, Users, BookOpen, Unlink } from "lucide-react";
import { SubItem } from "../shared/SubItem";
import { MiniCard } from "../shared/MiniCard";
import { NovelMapSection } from "../shared/NovelMapSection";
import { CharacterGraphSection } from "../shared/CharacterGraphSection";
import { CloudStackNotice } from "../shared/CloudStackNotice";
import type { SummaryItem } from "@/stores/summary-store";
import type { GraphData } from "@/hooks/useSummarizer";
import type { MapData } from "@/agents/types";
import { loadMap } from "@/db/repositories";

interface BookTabProps {
  /** 小说 ID */
  novelId: string;
  /** 时间线总结 */
  timelineSummaries: SummaryItem[];
  /** 人物分析总结 */
  characterSummaries: SummaryItem[];
  /** 全书总览总结 */
  globalSummaries: SummaryItem[];
  /** 当前展开的子项 */
  bookSub: string | null;
  /** 设置展开的子项 */
  setBookSub: (sub: string | null) => void;
  /** 是否正在加载（其他功能） */
  loading: boolean;
  /** 时间线是否正在加载 */
  timelineLoading?: boolean;
  /** 人物分析是否正在加载 */
  characterLoading?: boolean;
  /** 全书总览是否正在加载 */
  globalLoading?: boolean;
  /** 地图是否正在加载 */
  mapLoading?: boolean;
  /** 图谱是否正在加载 */
  graphLoading?: boolean;
  /** 图谱数据 */
  characterGraphData: GraphData | null;
  /** 生成时间线 */
  onGenerateTimeline: () => void;
  /** 重新生成时间线 */
  onRegenerateTimeline: () => void;
  /** 生成人物分析 */
  onGenerateCharacters: () => void;
  /** 重新生成人物分析 */
  onRegenerateCharacters: () => void;
  /** 生成图谱 */
  onGenerateGraph: () => Promise<void>;
  /** 重新生成图谱 */
  onRegenerateGraph: () => Promise<void>;
  /** 生成全书总览 */
  onGenerateGlobal: () => void;
  /** 重新生成全书总览 */
  onRegenerateGlobal: () => void;
  /** 生成小说地图 */
  onGenerateMap: () => Promise<MapData | null>;
  /** 重新生成小说地图 */
  onRegenerateMap: () => Promise<MapData | null>;
  /** 地图数据变化回调（同步到 SummaryPanel） */
  onMapDataChange?: (data: MapData | null) => void;
  /**
   * 把图谱那一叠重新从库里读一遍（三期甲：按「换回那一份」之后要重画。
   * 图谱的数据在 SummaryPanel 的 state 里，这一只 Tab 只有 props，所以重挂的手得从上面伸下来。）
   */
  onReloadGraph?: () => void;
  /**
   * 从云上取回来、但**在本机挂不上任何一章**的那几条章节总结（口径丁的兜底出口）。
   * 它们既不在「本章分析」（那栏只找当前章）也不在「全书总览」那三组里（只按 `type` 收），
   * 不给这一张卡就落在库里谁也看不见。
   */
  unanchoredSummaries?: SummaryItem[];
  /** 删掉其中一条（软删＋墓碑跟着整叠上云，㉝③） */
  onRemoveUnanchored?: (id: string) => void;
}

export function BookTab({
  novelId,
  timelineSummaries,
  characterSummaries,
  globalSummaries,
  bookSub,
  setBookSub,
  loading,
  timelineLoading = false,
  characterLoading = false,
  globalLoading = false,
  mapLoading = false,
  graphLoading = false,
  characterGraphData,
  onGenerateTimeline,
  onRegenerateTimeline,
  onGenerateCharacters,
  onRegenerateCharacters,
  onGenerateGraph,
  onRegenerateGraph,
  onGenerateGlobal,
  onRegenerateGlobal,
  onGenerateMap,
  onRegenerateMap,
  onMapDataChange,
  onReloadGraph,
  unanchoredSummaries = [],
  onRemoveUnanchored,
}: BookTabProps) {
  // 地图数据状态
  const [mapData, setMapData] = useState<MapData | null>(null);
  const [mapUpdatedAt, setMapUpdatedAt] = useState<number | undefined>();
  const [loadingMap, setLoadingMap] = useState(true);
  // 按了「换回那一份」要把那一叠重新读一遍：库里的行已经换了，而画的是 state 里那一份
  const [mapReloadTick, setMapReloadTick] = useState(0);

  // 从 IndexedDB 加载地图数据
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoadingMap(true);
      try {
        const { data, updatedAt } = await loadMap(novelId);
        if (!cancelled) {
          setMapData(data);
          setMapUpdatedAt(updatedAt);
          onMapDataChange?.(data);
        }
      } catch {
        if (!cancelled) {
          setMapData(null);
          setMapUpdatedAt(undefined);
          onMapDataChange?.(null);
        }
      } finally {
        if (!cancelled) {
          setLoadingMap(false);
        }
      }
    };
    load();
    return () => { cancelled = true; };
  }, [novelId, onMapDataChange, mapReloadTick]);

  return (
    <div className="px-2.5 pt-2 pb-2 space-y-1">
      {/* 剧情时间线 */}
      <SubItem
        label="剧情时间线"
        icon={<Clock className="h-3 w-3" />}
        isOpen={bookSub === "timeline"}
        onClick={() => setBookSub(bookSub === "timeline" ? null : "timeline")}
        summaries={timelineSummaries}
        onGenerate={onGenerateTimeline}
        onRegenerate={onRegenerateTimeline}
        loading={loading}
        selfLoading={timelineLoading}
        emptyLabel="生成剧情时间线"
      />

      {/* 全书人物关系（文字分析） */}
      <SubItem
        label="全书人物关系"
        icon={<Users className="h-3 w-3" />}
        isOpen={bookSub === "characters"}
        onClick={() => setBookSub(bookSub === "characters" ? null : "characters")}
        summaries={characterSummaries}
        onGenerate={onGenerateCharacters}
        onRegenerate={onRegenerateCharacters}
        loading={loading}
        selfLoading={characterLoading}
        emptyLabel="生成人物关系分析"
      />

      {/* 人物关系分析图（独立入口，永远可见） */}
      <CharacterGraphSection
        isOpen={bookSub === "graph"}
        onClick={() => setBookSub(bookSub === "graph" ? null : "graph")}
        loading={loading}
        selfLoading={graphLoading}
        graphData={characterGraphData}
        onGenerate={onGenerateGraph}
        onRegenerate={onRegenerateGraph}
      />

      {/* 三期甲：这台的关系图被云上那叠整叠换掉时，这一行话要看得见、换掉的份要能一键换回 */}
      <CloudStackNotice novelId={novelId} kind="graphs" onRestored={onReloadGraph} />

      {/* 全书总览 */}
      <SubItem
        label="全书总览"
        icon={<BookOpen className="h-3 w-3" />}
        isOpen={bookSub === "global"}
        onClick={() => setBookSub(bookSub === "global" ? null : "global")}
        summaries={globalSummaries}
        onGenerate={onGenerateGlobal}
        onRegenerate={onRegenerateGlobal}
        loading={loading}
        selfLoading={globalLoading}
        emptyLabel="生成全书总览"
      />

      {/* 小说地图 */}
      <NovelMapSection
        novelId={novelId}
        isOpen={bookSub === "map"}
        onClick={() => setBookSub(bookSub === "map" ? null : "map")}
        loading={loading || loadingMap}
        selfLoading={mapLoading}
        mapData={mapData}
        updatedAt={mapUpdatedAt}
        onGenerate={async () => {
          try {
            const result = await onGenerateMap();
            if (result) {
              setMapData(result);
              setMapUpdatedAt(Date.now());
              onMapDataChange?.(result);
            }
          } catch (err) {
            console.error("Map generation failed:", err);
          }
        }}
        onRegenerate={async () => {
          try {
            const result = await onRegenerateMap();
            if (result) {
              setMapData(result);
              setMapUpdatedAt(Date.now());
              onMapDataChange?.(result);
            } else {
              // 第七轮 P3：重生成失败（旧图已在 deleteMap 里删掉）⇒ 界面必须跟着空——
              // 显着旧图而库里已空，刷新即消失，界面说了假话
              setMapData(null);
              onMapDataChange?.(null);
            }
          } catch (err) {
            console.error("Map regeneration failed:", err);
            setMapData(null);
            onMapDataChange?.(null);
          }
        }}
      />

      {/* 三期甲：这台的地图被云上那叠整叠换掉时的提示（换回来的那只按钮重跑上面那个 effect） */}
      <CloudStackNotice novelId={novelId} kind="maps" onRestored={() => setMapReloadTick((t) => t + 1)} />

      {/* 口径丁的兜底出口：从云上取回来、在这一台挂不上任何一章的那几条章节总结。
          它们既进不了「本章分析」（那一栏只找当前章）也进不了上面那三组（只按 `type` 收），
          不给这张卡就是"数据在库里、界面上一格都看不见"——而这一台恰恰最需要在场。 */}
      {unanchoredSummaries.length > 0 && (
        <div className="pt-1.5 border-t space-y-1">
          <div className="flex items-center gap-1 text-xs font-medium text-amber-600">
            <Unlink className="h-3 w-3 shrink-0" />
            挂不上本章的总结（{unanchoredSummaries.length}）
          </div>
          <p className="text-[10px] text-muted-foreground leading-snug">
            这几条从云上取回来时，那一章在这一台对不上（第几章与章名都不符）。正文一个字没丢，只是不知道归哪一章。
          </p>
          <div className="space-y-1.5 pl-4">
            {unanchoredSummaries.map((s) => (
              <MiniCard
                key={s.id}
                title={s.chapterTitle || "云上没写章名"}
                content={s.content}
                tokens={s.tokensUsed}
                date={s.updatedAt || s.createdAt}
                loading={loading}
                usedFallback={s.usedFallback}
                onRemove={onRemoveUnanchored ? () => onRemoveUnanchored(s.id) : undefined}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
