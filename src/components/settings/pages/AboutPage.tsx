import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BookOpen, Keyboard } from "lucide-react";
import { APP_VERSION } from "@/config/version";
import { SettingsPage } from "./PageShell";

/** 第六页：关于与快捷键。纯静态，不读任何 store，也不发请求。 */
export function AboutPage() {
  return (
    <SettingsPage title="关于与快捷键" description="阅读时的键盘快捷键与版本信息。">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Keyboard className="h-4 w-4" /> 键盘快捷键
          </CardTitle>
          <CardDescription>阅读时可用的快捷键</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">滚动模式</p>
          {[
            ["← / →", "向上 / 向下翻页（每次约 0.8 屏）"],
            ["+ / −", "增大 / 减小字号"],
            ["i", "切换沉浸模式"],
          ].map(([key, desc]) => (
            <div key={key} className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{desc}</span>
              <kbd className="px-2 py-0.5 text-xs rounded border bg-muted font-mono">{key}</kbd>
            </div>
          ))}
          <p className="text-xs font-medium text-muted-foreground pt-2">翻页模式（单页/双页）</p>
          {[
            ["← / → / Space", "上一页 / 下一页"],
            ["+ / −", "增大 / 减小字号"],
            ["i", "切换沉浸模式"],
          ].map(([key, desc]) => (
            <div key={key} className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{desc}</span>
              <kbd className="px-2 py-0.5 text-xs rounded border bg-muted font-mono">{key}</kbd>
            </div>
          ))}
          <p className="text-xs font-medium text-muted-foreground pt-2">全局</p>
          {[
            ["t", "切换主题"],
            ["Esc", "关闭弹窗"],
            ["Shift + ?", "显示快捷键帮助"],
          ].map(([key, desc]) => (
            <div key={key} className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{desc}</span>
              <kbd className="px-2 py-0.5 text-xs rounded border bg-muted font-mono">{key}</kbd>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <BookOpen className="h-4 w-4" /> 关于
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">前端版本</span>
            <span className="font-mono text-sm">v{APP_VERSION}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            AI 小说精读助手 · 数据保存在浏览器本地，服务器在线时自动同步
          </p>
        </CardContent>
      </Card>
    </SettingsPage>
  );
}
