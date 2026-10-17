import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Wifi, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";
import { useUIStore } from "@/stores/ui-store";
import { syncClient } from "@/sync/sync-client";
import { saveCloudConfig, loadCloudConfig } from "@/cloud/auth";
import { CLOUD_ERROR_TEXT, type CloudConfig } from "@/cloud/client";
import { clockText, useCloudStatusStore } from "@/cloud/status";
import { CloudSettings } from "../CloudSettings";
import { CloudAdminSection } from "./CloudAdminSection";
import { SoftKickBanner } from "../SoftKickBanner";
import { SettingsPage } from "./PageShell";

/**
 * 第二页：同步与云端。
 *
 * 两块：上面「云端书库」是**配置**（开关、地址、钥匙、登录），下面「两条腿」是**状态与出口**
 * （后端／云各一行，各停各的）。顺序不能反——两条腿那一块里有两句相对位置的话
 * （"要开就到上面那块打开"、"按下面这颗"），反过来就成了指错地方的说明书。
 */
export function SyncPage() {
  const offlineMode = useUIStore((s) => s.offlineMode);
  const setOfflineMode = useUIStore((s) => s.setOfflineMode);
  /** 云那一行的读数（探针那枚 store 写的；这一屏自己不发请求） */
  const cloudStatus = useCloudStatusStore();
  const cloudLine = cloudStatus.gate === "off" ? "未开"
    : cloudStatus.gate === "signed_out" ? "未登录"
      : cloudStatus.leg === "degraded" ? "故障"
        : cloudStatus.leg === "online" ? "在线" : "待命";
  const cloudDetail = cloudStatus.gate === "off"
    ? "云端书库这个开关没开：那五格只在本机。要开就到上面那块打开。"
    : cloudStatus.gate === "signed_out"
      ? "开关开着、但没登录云账号：登录之后才会上去。"
      : cloudStatus.leg === "degraded"
        ? `这一格现在不通：${cloudStatus.reason ? CLOUD_ERROR_TEXT[cloudStatus.reason] : "云端回了一个没认出来的错"}`
        : cloudStatus.leg === "online"
          ? `最近一次探通：${clockText(cloudStatus.lastOkAt) || "开机后第一次"}${cloudStatus.pending > 0 ? `；还有 ${cloudStatus.pending} 处改动没上去` : ""}。`
          : "还没探过（开机会先探一发）。";
  /** 把云那条腿停掉（＝关掉「启用云端书库」这个总开关；地址与钥匙留着） */
  const stopCloud = async () => { await saveCloudConfig({ enabled: false }); };

  /** 管理块要的那份配置：读一次即可（开关翻动会经 CloudSettings 里的 notify 重新探一发，gate 跟着变） */
  const [cloudCfgForAdmin, setCloudCfgForAdmin] = useState<CloudConfig | null>(null);
  useEffect(() => {
    void loadCloudConfig().then(setCloudCfgForAdmin);
  }, [cloudStatus.gate]);

  return (
    <SettingsPage
      title="同步与云端"
      description="这一台跟外面的两条腿：后端服务器与云端书库。阅读、笔记、AI 直连这三样本机就能跑，这一页管的是这台往不往外传。"
    >
      {/* 云端书库：整块可选，默认关。开关没开时这一层一发请求都不许发（判据见 §19-D-2） */}
      <CloudSettings />

      {/*
        两条腿那一块（2026-10-16 制作人拍：设置里那两枚开关要更好懂）。
        为什么换成"两行 + 行内提示"：原来那枚按钮点下去弹一堵五行字的 confirm 墙，而墙里最要紧的
        半句（"云端照旧在传"）藏在中间。现在**两行各说各的**，暂停后端那一下**当场**在下面写一句
        "云端还开着"＋一颗「连云端一起停」——口径一个字没变（离线只管后端那条腿），变的是显眼程度。
      */}
      <Card className={offlineMode ? "border-amber-500/50" : ""}>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            {offlineMode ? <WifiOff className="h-4 w-4 text-amber-500" /> : <Wifi className="h-4 w-4" />}
            两条腿：后端服务器 ／ 云端书库
          </CardTitle>
          <CardDescription>
            阅读、笔记、AI 直连这三样本机就能跑；这一块管的是这台往不往外传——它是两条腿，各停各的。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* 后端那一行 */}
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <p className="text-sm font-medium" data-backend-leg>
                后端服务器：{offlineMode ? (syncClient.isAutoOffline ? "离线（自动）" : "已暂停") : "在线"}
              </p>
              <p className="text-xs text-muted-foreground">
                {offlineMode
                  ? "已开启。这一项只管后端服务器：这台不再与它通信，后端同步已停止。云端书库是另一条腿——开着就照旧上传与取回。"
                  : "服务器不可用时会自动开启（3 次心跳失败后）。手动切换会重置自动检测。"}
              </p>
              {offlineMode && (
                <p className="text-xs text-muted-foreground/80">
                  已缓存的嵌入索引仍可用，但不能新建索引；退出登录需要服务器在线。
                </p>
              )}
            </div>
            <Button
              variant={offlineMode ? "outline" : "default"}
              size="sm"
              className="shrink-0"
              onClick={() => {
                // 顺序是硬的：先清自动检测，再翻档（反了的话检测那条路会立刻把它拨回去）
                syncClient.resetAutoOffline();
                setOfflineMode(!offlineMode);
              }}
            >
              {offlineMode ? "恢复后端同步" : "暂停后端同步"}
            </Button>
          </div>

          {/* 云那一行（这一块只说状态与出口；开关本身在上面「云端书库」那块） */}
          <div className="flex items-start justify-between gap-3 border-t pt-3">
            <div className="space-y-1">
              <p className="text-sm font-medium" data-cloud-leg>云端书库：{cloudLine}</p>
              <p className="text-xs text-muted-foreground" data-cloud-leg-detail>{cloudDetail}</p>
            </div>
            {cloudStatus.gate !== "off" && (
              <Button variant="outline" size="sm" className="shrink-0" data-stop-cloud onClick={() => void stopCloud()}>
                暂停云端上传与取回
              </Button>
            )}
          </div>

          {/* 暂停后端之后当场说的那一句（替掉原来那堵 confirm 墙）＋ 一键一起停 */}
          {offlineMode && cloudStatus.gate !== "off" && cloudStatus.gate !== "signed_out" && (
            <div className="space-y-2 rounded border border-dashed p-2" data-legs-hint>
              <p className="text-xs text-muted-foreground">
                后端停了，云端还开着：你的改动仍会上传／取回。要一起停，按下面这颗（或把上面「启用云端书库」关掉）。
              </p>
              <Button size="sm" className="h-7 text-xs" data-stop-both onClick={() => void stopCloud()}>
                连云端一起停
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 软互踢横幅（甲方案）：同账号另一台设备活跃时出现，自动实时合并已让位 */}
      <SoftKickBanner />

      {/* 云端管理块：只对管理员会话渲染（组件内部按盘点读数判，非 admin 一发多余的请求都不发不显示） */}
      <CloudAdminSection cloudCfg={cloudCfgForAdmin} enabled={cloudStatus.gate === "ready"} />
    </SettingsPage>
  );
}
