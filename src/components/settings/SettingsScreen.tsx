import { useState, type ComponentType } from "react";
import { ArrowLeft, Brain, HardDrive, Info, Key, RefreshCw, Volume2, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiPage } from "./pages/ApiPage";
import { SyncPage } from "./pages/SyncPage";
import { VoicePage } from "./pages/VoicePage";
import { SearchPage } from "./pages/SearchPage";
import { DataPage } from "./pages/DataPage";
import { AboutPage } from "./pages/AboutPage";

export type SettingsPageId = "api" | "sync" | "voice" | "search" | "data" | "about";

/**
 * 设置屏的分类（制作人 2026-10-16 拍：按类别分页，**API 配置必须是第一个**）。
 *
 * 顺序＝左侧导航的顺序＝`PAGES[0]` 是进设置时的落地页。`label` 同时是那一页 `<h2>` 的标题
 * （`pages/PageShell.tsx`），两处不许各写一份。`data-settings-tab` 落在按钮上，e2e 靠它切页
 * （`e2e/pages/settings.ts` 的 `gotoSettingsPage`）——判据不按可见文案找，改文案不会连带改判据。
 */
const PAGES: { id: SettingsPageId; label: string; icon: LucideIcon; Comp: ComponentType }[] = [
  { id: "api", label: "API 配置", icon: Key, Comp: ApiPage },
  { id: "sync", label: "同步与云端", icon: RefreshCw, Comp: SyncPage },
  { id: "voice", label: "朗读", icon: Volume2, Comp: VoicePage },
  { id: "search", label: "检索", icon: Brain, Comp: SearchPage },
  { id: "data", label: "本机数据", icon: HardDrive, Comp: DataPage },
  { id: "about", label: "关于与快捷键", icon: Info, Comp: AboutPage },
];

/**
 * 设置屏的外壳：一条返回带 ＋ 左侧分类导航 ＋ 右侧当前页。
 *
 * 2026-10-16 之前它是一张长到要滚很久的单页（`ApiSettings.tsx`），六块内容各自一套头、
 * 中间用 `<Separator />` 硬分——用户找不到东西，加一块就再长一截。
 *
 * 两条布局约束：
 * ① **滚动归右侧那一屏**（`data-settings-page` 那只 div）：返回带与导航不跟着滚，
 *    否则滚到底想切页得先滚回去。`AppLayout` 因此不再给这一屏套 `overflow-auto`。
 * ② 窄屏（<md）导航收成顶上一条**可横滑**的标签条；`md` 以上才是竖排一列。
 *    两条都由同一份 `PAGES` 渲染，不存在"手机上少了某一类"。
 */
export function SettingsScreen({ onBack }: { onBack?: () => void }) {
  const [page, setPage] = useState<SettingsPageId>("api");
  const active = PAGES.find((p) => p.id === page) ?? PAGES[0];
  const Page = active.Comp;

  return (
    <div className="h-full flex flex-col">
      {onBack && (
        <div className="shrink-0 sticky top-0 z-20 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 border-b px-4 md:px-6 py-3">
          <Button variant="outline" size="sm" onClick={onBack}>
            <ArrowLeft className="h-4 w-4 mr-1.5" /> 返回
          </Button>
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        <nav
          data-settings-nav
          aria-label="设置分类"
          className="shrink-0 border-b md:border-b-0 md:border-r bg-muted/30 flex md:flex-col md:w-48 p-2 gap-1 overflow-x-auto md:overflow-y-auto"
        >
          {PAGES.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              data-settings-tab={id}
              aria-current={page === id ? "page" : undefined}
              onClick={() => setPage(id)}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm whitespace-nowrap shrink-0 md:w-full transition-colors ${
                page === id
                  ? "bg-primary/10 text-primary font-medium"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {label}
            </button>
          ))}
        </nav>

        <div className="flex-1 min-h-0 overflow-auto" data-settings-page={page}>
          <div className="max-w-2xl mx-auto px-4 md:px-6 py-6">
            <Page />
          </div>
        </div>
      </div>
    </div>
  );
}
