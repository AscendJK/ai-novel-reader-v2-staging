/**
 * 问答 Tab 组件
 * 从 SummaryPanel.tsx 中提取
 *
 * 这一屏的形状（2026-10-15 制作人拍）：
 * **上面是流、下面是钉住的操作区**，像他用惯的那些 AI 工具那样——
 *  · 流：从上往下读，旧的在上、新的在下（数据层仍是"新在前"存的，这里只翻显示顺序；
 *    发给模型的历史顺序由 `useQA` 那一侧 `.reverse()` 对齐，两边的约定别动）；
 *  · 操作区：**范围总结那一行与提问框合成一块**钉在面板底部，不再各自飘在上面
 *    （原来「范围总结」顶着一张 Card 压在输入框上面，看着是两件事，其实是同一件事的两个入口）；
 *  · 范围总结生成出来的结果卡落在**流的尾巴上**（临时结果，`新会话`一清就走）——
 *    放流尾是因为操作区钉底之后，用户的视线就在最下面，生成完必须看得见。
 */

import { useState, useRef, useEffect } from "react";
import { Loader2, MessageSquare, PlusCircle, Bookmark, ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MarkdownRenderer } from "../shared/MarkdownRenderer";
import { MiniCard } from "../shared/MiniCard";
import type { useQA } from "../hooks/useQA";

interface QATabProps {
  /** QA hook 返回值 */
  qaHook: ReturnType<typeof useQA>;
  /** 是否正在加载 */
  loading: boolean;
  /** 小说章节数量 */
  chapterCount: number;
  /** 当前选中的章节 ID */
  selectedChapterId: string | null;
  /** 收藏 AI 回答到笔记 */
  onBookmark: (title: string, content: string, chapterId: string, scope?: "chapter" | "book") => void;
}

export function QATab({
  qaHook,
  loading,
  chapterCount,
  selectedChapterId,
  onBookmark,
}: QATabProps) {
  const [rangeExpanded, setRangeExpanded] = useState(true);
  const streamRef = useRef<HTMLDivElement>(null);

  /**
   * 新一条落进流里就得看得见：滚到底（答案与范围结果都算）。
   * `qaLoading` 也在依赖里：等待时那颗转圈停在流尾，不跟着滚下去也看不见。
   */
  const tailCount = qaHook.qaMessages.length + qaHook.rangeResults.length;
  useEffect(() => {
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tailCount, qaHook.qaLoading]);

  // 流里从上往下＝旧的新后：数据是"新在前"存的（`useQA.addMessage`），显示这一层翻过来
  const messagesInOrder = [...qaHook.qaMessages].reverse();

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-qa-shell>
      {/* ====== 流：从上往下（旧的在上、新的在下） ====== */}
      <div
        ref={streamRef}
        className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2 space-y-1.5"
        data-qa-stream
      >
        {/* 聊天（旧→新） */}
        {messagesInOrder.map((m) => (
          <div
            key={m.id}
            className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
          >
            <div
              className={`max-w-[90%] rounded-lg px-2 py-1 text-xs ${
                m.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted"
              }`}
            >
              <MarkdownRenderer content={m.content} variant="chat" />
            </div>
            {/* 模型只看过最近几轮时，"答不上来"不该让用户去猜原因 */}
            {m.role === "assistant" && !!m.droppedTurns && (
              <span className="max-w-[90%] text-[10px] text-muted-foreground">
                更早 {m.droppedTurns} 条对话超出上下文预算，这一答没带上
              </span>
            )}
            {m.role === "assistant" && (
              <div className="flex gap-1 mt-0.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-5 text-xs text-muted-foreground hover:text-primary"
                  disabled={!selectedChapterId}
                  onClick={() =>
                    selectedChapterId && onBookmark("AI 回答", m.content, selectedChapterId, "chapter")
                  }
                >
                  <Bookmark className="h-2.5 w-2.5 mr-0.5" />
                  收藏到本章
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-5 text-xs text-muted-foreground hover:text-primary"
                  onClick={() => onBookmark("AI 回答", m.content, "__book__", "book")}
                >
                  <Bookmark className="h-2.5 w-2.5 mr-0.5" />
                  收藏到全书
                </Button>
              </div>
            )}
          </div>
        ))}

        {/* 范围总结的临时结果：落在流的尾巴上（生成完就在眼前） */}
        {qaHook.rangeResults.map((r) => (
          <MiniCard
            key={r.id}
            title={r.title}
            content={r.content}
            tokens={r.tokensUsed}
            date={r.createdAt}
            metadata={r.metadata}
            isTemp
            onRemove={() =>
              qaHook.setRangeResults((p) => p.filter((x) => x.id !== r.id))
            }
            onBookmark={() => onBookmark(r.title, r.content, "__book__", "book")}
          />
        ))}

        {/* 等待中的那一答就落在这里（流尾） */}
        {qaHook.qaLoading && <Loader2 className="h-3 w-3 animate-spin mx-auto" data-qa-pending />}
      </div>

      {/* ====== 操作区：范围总结与提问框合成一块，钉在底部 ====== */}
      <div className="shrink-0 border-t px-2.5 py-2 space-y-1.5" data-qa-composer>
        <div>
          <div
            className="flex items-center justify-between cursor-pointer select-none"
            onClick={() => setRangeExpanded(!rangeExpanded)}
          >
            <p className="text-xs font-medium">范围总结</p>
            {rangeExpanded ? (
              <ChevronDown className="h-3 w-3 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3 w-3 text-muted-foreground" />
            )}
          </div>
          {rangeExpanded && (
            <div className="flex items-center gap-1 pt-1">
              <span className="text-xs text-muted-foreground">第</span>
              <Input
                id="range-from"
                name="range-from"
                aria-label="起始章节"
                className="h-6 text-xs w-16 text-center"
                placeholder="1"
                value={qaHook.rangeFrom}
                onChange={(e) => qaHook.setRangeFrom(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">-</span>
              <Input
                id="range-to"
                name="range-to"
                aria-label="结束章节"
                className="h-6 text-xs w-16 text-center"
                placeholder={String(chapterCount)}
                value={qaHook.rangeTo}
                onChange={(e) => qaHook.setRangeTo(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">章</span>
              <Button
                size="sm"
                className="h-6 text-xs"
                onClick={qaHook.handleRangeSummary}
                disabled={loading}
              >
                生成
              </Button>
            </div>
          )}
        </div>

        <Textarea
          id="qa-input"
          name="qa-input"
          aria-label="提问"
          className="text-xs min-h-[40px]"
          placeholder="输入问题，支持追问..."
          value={qaHook.customQuestion}
          onChange={(e) => qaHook.setCustomQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              qaHook.handleSubmitQuestion();
            }
          }}
        />

        <div className="flex gap-1">
          <Button
            size="sm"
            className="h-6 text-xs flex-1"
            onClick={qaHook.handleSubmitQuestion}
            disabled={loading || !qaHook.customQuestion.trim()}
          >
            <MessageSquare className="h-3 w-3 mr-1" />
            发送
          </Button>
          {qaHook.qaMessages.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              className="h-6 text-xs"
              onClick={() => qaHook.handleClearQaCache()}
            >
              <PlusCircle className="h-3 w-3 mr-1" />
              新会话
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
