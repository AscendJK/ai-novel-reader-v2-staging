import type { SummaryItem } from "@/stores/summary-store";
import type { NoteItem, MapRecord, GraphRecord } from "@/db/repositories";

export interface SyncData {
  summaries: SummaryItem[];
  notes: NoteItem[];
  maps: MapRecord[];
  graphs: GraphRecord[];
  settings: Record<string, unknown>;
  progress: {
    readingPositions: Record<string, { chapterId: string; chapterIndex: number; scrollTop?: number; updatedAt?: number }>;
    lastOpened: Record<string, number>;
  };
  joinedNovelIds?: string[];
}

export interface PushPayload {
  username: string;
  clientId: string;
  changes: Partial<SyncData>;
  lastSyncTime: number;
}

export interface RegisterResult {
  clientId: string;
  token: string;
  activeCount: number;
  data: (SyncData & { username: string; lastSyncAt: number }) | null;
  isNew: boolean;
}

export interface HeartbeatResult {
  activeCount: number;
}

export interface PushResult {
  merged: boolean;
  data: SyncData & { username: string; lastSyncAt: number };
  /** 服务器跳过入库的孤儿数据所属的 novelId（小说尚未上传到服务器），前端应补传后重试 */
  orphanedNovelIds?: string[];
  /** 服务器判为坏载荷而丢弃的记录数（缺 id/novelId 或 upsert 抛错）。>0 就要报警：静默丢数据最难查 */
  skippedRecords?: number;
  /**
   * H9（2026-10-15 夜）：服务器那四张表（摘要／笔记／地图／图谱）**各有多少行**。
   * 客户端拿它与本机行数比——少了就说明"我这边的历史在这边没了"（后端被清过／换过一台），
   * 于是下一趟全量重扫一次（水位的增量腿看不见这一形，带 24 小时节流，见 `sync-client.ts`）。
   */
  tableCounts?: Record<string, number>;
}
