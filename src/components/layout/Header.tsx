import { useState, memo } from "react";
import { ArrowLeft, Book, Cloud, CloudOff, Settings, Moon, Sun, LogOut, User, StickyNote, WifiOff, Wifi, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { syncClient } from "@/sync/sync-client";
import { saveCloudConfig } from "@/cloud/auth";
import { CLOUD_ERROR_TEXT } from "@/cloud/client";
import { clockText, useCloudStatusStore } from "@/cloud/status";

interface HeaderProps {
  inBook: boolean;
  bookTitle?: string;
  onBack: () => void;
  onSettings: () => void;
  onNotes: () => void;
}

/** 一条腿的一格：颜色＋图标＋文案（顶栏只放图标与短文案，面板里说全） */
type Tone = "ok" | "paused" | "bad" | "idle";
const TONE_CLASS: Record<Tone, string> = {
  ok: "text-green-500",
  paused: "text-blue-500",
  bad: "text-amber-500",
  idle: "text-muted-foreground",
};

interface LegView {
  tone: Tone;
  label: string;
  /** 面板里那一行细说（后端/云各一句） */
  detail: string;
  /** 这一格此刻能不能被"暂停/恢复"那一类动作碰到 */
  actionable: boolean;
}

export const Header = memo(function Header({ inBook, bookTitle, onBack, onSettings, onNotes }: HeaderProps) {
  const theme = useUIStore((s) => s.theme);
  const toggleTheme = useUIStore((s) => s.toggleTheme);
  const offlineMode = useUIStore((s) => s.offlineMode);
  const setOfflineMode = useUIStore((s) => s.setOfflineMode);
  const cloud = useCloudStatusStore();
  const username = syncClient.user || localStorage.getItem("sync-username");
  const [showUser, setShowUser] = useState(false);
  const [showPanel, setShowPanel] = useState(false);

  /*
    两条腿各自的读数（2026-10-16 制作人拍：顶栏要把云端也算进来）。
    **语义没变**：离线模式仍然只管后端那条腿，云端只认它自己的开关——这里多出来的是**显示**，
    以及面板里那两枚各自的动作（含"连云端一起停"这一个组合动作）。
  */
  const isManualOffline = offlineMode && !syncClient.isAutoOffline;

  const backend: LegView = !username
    ? { tone: "idle", label: "未登录", detail: "还没登录账号，后端同步没有运行。登录之后这台才会与服务器同步。", actionable: false }
    : isManualOffline
      ? { tone: "paused", label: "后端已暂停", detail: "你手动暂停的：后端同步已停止，阅读／笔记／AI 直连照常。", actionable: true }
      : offlineMode
        ? { tone: "bad", label: "后端离线", detail: "服务器暂时连不上（已自动进入离线）：等它恢复会自动重连，也可以手动切回在线。", actionable: true }
        : { tone: "ok", label: "后端在线", detail: "正在与后端服务器保持同步。", actionable: true };

  const cloudLeg: LegView = (() => {
    if (cloud.gate === "off") return { tone: "idle", label: "云端未开", detail: "云端书库这个开关没开：进度／笔记／摘要／地图／图谱只保存在本机。要开启请到设置里打开。", actionable: false };
    if (cloud.gate === "signed_out") return { tone: "idle", label: "云端未登录", detail: "开关开着、但没登录云账号：数据只保存在本机；登录之后才会上传。", actionable: false };
    if (cloud.gate === "loading") return { tone: "idle", label: "云端待命", detail: "正在检查云端连接……", actionable: false };
    if (cloud.leg === "degraded") {
      const why = cloud.reason ? CLOUD_ERROR_TEXT[cloud.reason] : "云端回了一个没认出来的错";
      return { tone: "bad", label: "云端故障", detail: `现在连接不上云端：${why}`, actionable: true };
    }
    if (cloud.leg === "online") {
      const pending = cloud.pending > 0 ? `；还有 ${cloud.pending} 处改动没上传` : "";
      return { tone: "ok", label: "云端在线", detail: `最近一次连通：${clockText(cloud.lastOkAt) || "打开应用后第一次"}${pending}。`, actionable: true };
    }
    return { tone: "idle", label: "云端待命", detail: "正在检查云端连接……", actionable: false };
  })();

  /** 面板里做完一件事就把它收起来：那层 `fixed inset-0` 遮罩开着时，底下的书架是点不到的 */
  const closePanel = () => setShowPanel(false);

  const handleToggleBackend = () => {
    closePanel();
    if (offlineMode) {
      // 切换回在线模式 — 重置自动离线状态
      syncClient.resetAutoOffline();
      setOfflineMode(false);
      // 触发同步
      if (syncClient.isLoggedIn) {
        syncClient.pushNow();
      }
    } else {
      setOfflineMode(true);
    }
  };

  /** 把云端那条腿停掉（＝关掉「启用云端书库」这个总开关；地址与钥匙留着，下次开还是这套） */
  const stopCloud = async () => {
    closePanel();
    await saveCloudConfig({ enabled: false });
  };

  /** 「连云端一起停」：后端也置停 ＋ 云也停（两枚开关各自的语义不变，这只是把它们一起按了） */
  const stopBoth = async () => {
    if (!offlineMode) setOfflineMode(true);
    await stopCloud();
  };

  const handleLogout = async () => {
    if (!window.confirm("确定退出登录？\n\n数据保留在本地，重新登录同一用户名可恢复。")) return;
    // logout() 会发送 disconnect 请求、清除定时器、重置所有状态
    syncClient.logout();
    window.location.reload();
  };

  const panelTitle = `后端：${backend.label} · 云端：${cloudLeg.label} - 点击查看详情`;

  return (
    <header className="border-b bg-card px-4 py-2.5 flex items-center justify-between shrink-0 safe-area-top">
      <div className="flex items-center gap-2 min-w-0">
        {inBook ? (
          <>
            <Button variant="outline" size="sm" onClick={onBack} className="shrink-0">
              <ArrowLeft className="h-4 w-4 md:mr-1.5" />
              <span className="hidden md:inline">书架</span>
            </Button>
            <span className="hidden md:block w-px h-5 bg-border mx-1" />
            <Book className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-sm font-semibold truncate max-w-[150px] md:max-w-[300px]">《{bookTitle}》</h1>
          </>
        ) : (
          <>
            <Book className="h-5 w-5 text-primary" />
            <h1 className="text-base font-semibold hidden md:block">AI 小说精读助手</h1>
          </>
        )}
      </div>

      <div className="flex items-center gap-2 md:gap-3">
        {/*
          两条腿那一枚（2026-10-16 制作人拍）。**它不再"点一下就进离线"**：点击只开面板，
          动作都写在面板里（各自暂停／连云端一起停／恢复）——一次误点不再把同步关掉。
        */}
        <div className="relative">
          {/*
            一整枚按钮、**上下两行**（2026-10-16 制作人拍：横排那版太长，两行叠起来、字号收小）。
            两行各是某一格自己的颜色：一眼能看出"哪条腿断了"。动作仍不在这一枚上——点它只开面板。
          */}
          <button
            className="flex flex-col items-start leading-tight text-[10px] px-1.5 py-1 rounded mr-1 transition-colors bg-muted/60 hover:bg-muted"
            onClick={() => setShowPanel((v) => !v)}
            title={panelTitle}
            aria-label={panelTitle}
          >
            <span data-leg="backend" className={`flex items-center gap-1 whitespace-nowrap ${TONE_CLASS[backend.tone]}`}>
              {backend.tone === "ok" ? <Wifi className="h-3 w-3 shrink-0" /> : <WifiOff className="h-3 w-3 shrink-0" />}
              {backend.label}
            </span>
            <span data-leg="cloud" className={`flex items-center gap-1 whitespace-nowrap ${TONE_CLASS[cloudLeg.tone]}`}>
              {cloudLeg.tone === "ok" ? <Cloud className="h-3 w-3 shrink-0" /> : <CloudOff className="h-3 w-3 shrink-0" />}
              {cloudLeg.label}
            </span>
          </button>

          {showPanel && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setShowPanel(false)} />
              <div
                className="fixed inset-x-4 top-16 sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-1.5 z-50 bg-popover border rounded-md shadow-md p-3 text-xs sm:w-[22rem]"
                data-legs-panel
              >
                <div className="space-y-3">
                  {/* 后端那一行 */}
                  <div className="space-y-1">
                    <p className="font-medium flex items-center gap-1">
                      <span className={TONE_CLASS[backend.tone]}>
                        {backend.tone === "ok" ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                      </span>
                      后端服务器：{backend.label}
                    </p>
                    <p className="text-muted-foreground">{backend.detail}</p>
                    {backend.actionable && (
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={handleToggleBackend}>
                        {offlineMode ? "恢复后端同步" : "暂停后端同步"}
                      </Button>
                    )}
                  </div>

                  {/* 云那一行 */}
                  <div className="space-y-1 border-t pt-2">
                    <p className="font-medium flex items-center gap-1">
                      <span className={TONE_CLASS[cloudLeg.tone]}>
                        {cloudLeg.tone === "ok" ? <Cloud className="h-3 w-3" /> : <CloudOff className="h-3 w-3" />}
                      </span>
                      云端书库：{cloudLeg.label}
                    </p>
                    <p className="text-muted-foreground">{cloudLeg.detail}</p>
                    {cloudLeg.actionable && (
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void stopCloud()} data-stop-cloud>
                        暂停云端上传与取回
                      </Button>
                    )}
                  </div>

                  {/* 这两句是这一整块的口径（离线模式只管后端服务器，云是另一处独立连接） */}
                  <p className="text-muted-foreground border-t pt-2">
                    两处连接互不影响：「暂停后端同步」只管后端服务器；要停云端书库，关掉设置里的「启用云端书库」开关即可。
                  </p>

                  {offlineMode && cloud.gate !== "off" && cloud.gate !== "signed_out" && (
                    <Button
                      size="sm"
                      className="w-full h-7 text-xs"
                      data-stop-both
                      onClick={() => void stopBoth()}
                    >
                      <CloudOff className="h-3 w-3 mr-1" />
                      云端也一起停
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* 模型下载状态 */}
        <ModelDownloadIndicator />

        {/* Username + logout */}
        {username && (
          <div className="flex items-center gap-2 mr-1 relative">
            <button
              className="text-xs text-muted-foreground flex items-center gap-1 bg-muted px-2 py-1 rounded hover:bg-accent transition-colors"
              onClick={() => setShowUser((v) => !v)}
              title={username}
            >
              <User className="h-3 w-3" />
              <span className="hidden md:inline">{username}</span>
            </button>
            {showUser && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowUser(false)} />
                <div className="absolute top-full left-0 mt-1.5 z-50 bg-popover border rounded-md shadow-md px-3 py-1.5 text-xs whitespace-nowrap">
                  {username}
                </div>
              </>
            )}
            {/* relative z-50：用户名菜单展开时那层 fixed inset-0 z-40 是"点外面关掉菜单"的
                遮罩，没有层叠上下文的按钮会被它盖住——症状是"退出登录点一次只关菜单"。 */}
            <Button variant="ghost" size="icon" className="relative z-50 min-h-[44px] min-w-[44px] p-1 md:h-8 md:w-8 md:p-0" onClick={handleLogout} title="退出登录">
              <LogOut className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
        {!inBook && (
          <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] p-1 md:h-8 md:w-8 md:p-0" onClick={onNotes} title="全部笔记">
            <StickyNote className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] p-1 md:h-8 md:w-8 md:p-0" onClick={onSettings} title="设置">
          <Settings className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="min-h-[44px] min-w-[44px] p-1 md:h-8 md:w-8 md:p-0"
          onClick={toggleTheme}
          title={theme === "light" ? "暗色模式" : "亮色模式"}
        >
          {theme === "light" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
        </Button>
      </div>
    </header>
  );
});

function ModelDownloadIndicator() {
  const currentDownload = useRAGStore((s) => s.currentDownload);
  const downloadProgress = useRAGStore((s) => s.downloadProgress);

  if (!currentDownload) return null;

  const engineName = currentDownload.split("/").pop() || currentDownload;

  return (
    <div className="flex items-center gap-1 px-1.5 py-0.5 rounded text-xs text-blue-500" title={downloadProgress}>
      <Loader2 className="h-3 w-3 animate-spin" />
      <span className="hidden md:inline max-w-[150px] truncate">
        {downloadProgress || `下载 ${engineName}...`}
      </span>
    </div>
  );
}
