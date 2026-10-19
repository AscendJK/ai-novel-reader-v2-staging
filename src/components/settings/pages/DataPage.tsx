import { useState, useEffect, useCallback } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Fingerprint } from "lucide-react";
import { StorageManager } from "../StorageManager";
import { ExportPanel } from "../ExportPanel";
import { HashBackfill } from "../HashBackfill";
import { loadAllNovelMeta } from "@/db/repositories";
import type { NovelMeta } from "@/parsers/types";
import { SettingsPage } from "./PageShell";

/**
 * 第五页：本机数据（存储占用、导出备份、给旧书补指纹）。
 *
 * 这一页的三块都是"只碰本机、不发请求"的手：存储清理清的是浏览器缓存、备份读写的是 IndexedDB、
 * 补指纹读的是本机书架。所以这一页与云端开关无关——云关着也能用（第五轮块 1 解开的正是那个结）。
 */
export function DataPage() {
  /**
   * 「补齐指纹」那只工具的数据源：本机书架（**只读本机**，不发任何请求）。
   * `seenTool` 那枚闩：最后一本补完之后名单会空，但**回执不能跟着一起没**（用户刚点完得看得见结果）。
   */
  const [shelfNovels, setShelfNovels] = useState<NovelMeta[]>([]);
  const [seenTool, setSeenTool] = useState(false);
  /**
   * 重读本机那一份书架（**只读本机、不发请求**）。两处用它：这一页挂载那一次，
   * 以及「指认原文件」做成之后那一声（`HashBackfill` 的 `onDone`）——
   * 指纹那一格是本机库里改的，名单与它读的是同一份库，不重读就停在旧读数上。
   */
  const reloadShelfNovels = useCallback(() => {
    loadAllNovelMeta()
      .then((rows) => {
        setShelfNovels(rows);
        // 闩只在**真见过**没指纹的书时才落下（不是"读完了就落"），免得给新用户平白多挂一张空卡片
        if (rows.some((n) => !n.contentHash)) setSeenTool(true);
      })
      // 读不出（没登录／库被别的标签页锁住）就当"没有"：这一格是顺手的工具，不许把设置页顶掉
      .catch(() => { /* 当没有 */ });
    // 两个 setter 都是 useState 那对稳定引用：列进依赖是为了让 React Compiler 那套推断对得上，
    // 列上之后这个 callback 的引用仍然一辈子不变（下面那个 effect 因此只跑一次）
  }, [setShelfNovels, setSeenTool]);
  useEffect(() => {
    reloadShelfNovels();
  }, [reloadShelfNovels]);

  return (
    <SettingsPage title="本机数据" description="浏览器本地存储、导出备份，以及为较早导入的书补充识别标记。这三件事都只在本机完成，与云端开不开无关。">
      <StorageManager />

      <ExportPanel />

      {/*
        补齐指纹：与云**无关**的一只手（第五轮块 1）。老书（指纹功能上线之前导的）在本机与后端两处
        都没有那一格，而它是云端五格与别的设备按内容认出这本的唯一凭据。补法只有一种：请你重新指认
        同一只文件（指纹＝导入那一刻原文字节的 sha256，本机与后端都不留那份字节）。
      */}
      {seenTool && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Fingerprint className="h-4 w-4" />为旧书补充识别标记
            </CardTitle>
            <CardDescription>
              较早导入的书缺少识别标记。补上之后，它们的阅读进度／笔记／摘要／地图／图谱在云端才有归属；
              这件事不需要开启云端书库，随时可以补。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <HashBackfill
              novels={shelfNovels}
              onAttached={(novelId, hash) =>
                setShelfNovels((prev) => prev.map((n) => (n.id === novelId ? { ...n, contentHash: hash } : n)))}
              onDone={reloadShelfNovels}
            />
          </CardContent>
        </Card>
      )}
    </SettingsPage>
  );
}
