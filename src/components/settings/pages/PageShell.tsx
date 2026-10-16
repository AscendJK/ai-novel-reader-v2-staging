import type { ReactNode } from "react";

/**
 * 设置屏里每一页的外壳：一个标题＋一句说明，下面是自己那块内容。
 *
 * 为什么要这只壳：六页各写一遍 `<h2>`/`<p>` 的话，字号、间距、说明那句会有六份副本，
 * 将来改一处就漂一处（这一屏的旧版正是"所有块堆在一页、每块自己一套头"）。
 * `title` 与左侧导航那条的文案同源（`SettingsScreen.tsx` 的 `PAGES`），改一处就够。
 */
export function SettingsPage({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold">{title}</h2>
        {description && <p className="text-sm text-muted-foreground mt-1">{description}</p>}
      </div>
      {children}
    </div>
  );
}
