/**
 * 软互踢的界面那半（甲方案）：发现同账号另一台设备在线 ⇒ 顶上一条横幅，
 * 自动实时合并已让位；用户点「这台继续读」夺回（对面还在的话两边会互相覆盖——如实放行）。
 * 别台下线 ⇒ 自动夺回，横幅自己消失。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { MonitorSmartphone } from "lucide-react";
import { onSoftKick, requestTakeover, softKickState, type SoftKickState } from "@/cloud/soft-kick";

export function SoftKickBanner() {
  const [state, setState] = useState<SoftKickState>(softKickState());
  useEffect(() => onSoftKick(setState), []);
  if (!state.peerOnline || !state.yielded) return null;
  return (
    <div className="flex items-start justify-between gap-3 rounded border border-amber-500/50 bg-amber-500/5 p-3" data-soft-kick-banner>
      <div className="flex items-start gap-2 min-w-0">
        <MonitorSmartphone className="h-4 w-4 mt-0.5 shrink-0 text-amber-500" />
        <p className="text-xs text-muted-foreground">
          另一台设备（{state.peerName}）正在使用这个云端账号，这台的自动同步已暂停——手动同步仍可用，但两边的进度会互相覆盖。
        </p>
      </div>
      <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" data-soft-kick-takeover onClick={() => requestTakeover()}>
        这台继续读
      </Button>
    </div>
  );
}
