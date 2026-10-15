/**
 * 「云端书库」这一块设置：总开关＋地址与 key＋**就地的云端登录**＋那颗「检查」。
 *
 * 三条口径落在这一只组件里：
 * - **㉒ 可选**：这里的一切都不挡主链。云端没开／没登录，本地阅读与后端书库照旧，
 *   这一层不发任何请求。
 * - **㉒-a 甲**：登录嵌在本块，不做独立登录页、不新增路由。界面上会明说
 *   "云端账号 ≠ 后端登录名"，否则用户会以为登了后端就能看云。
 * - **㉓**：地址与 key 只从用户手上来；这里的占位符是假值，代码里没有真项目地址。
 *
 * 失败必须说准是哪一格（`client.ts` 那几枚 kinds 一对一翻成实话），
 * 沿用登录页 `aff23c0` 的写法：把"连不上"拆成能行动的那几句，不许合成一句假话。
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Cloud, Loader2, LogOut, PlugZap } from "lucide-react";
import {
  clearCloudSession,
  loadCloudConfig,
  loadCloudSession,
  saveCloudConfig,
  saveCloudSession,
  signInCloud,
} from "@/cloud/auth";
import { CLOUD_ERROR_TEXT, probeCloud, type CloudConfig, type CloudErrorKind, type CloudProbe } from "@/cloud/client";
import { CLOUD_PREFS_LABEL, prefsForkTakeText, prefsForkText, prefsRestoreText, prefsSupersededText, restoreSupersededPrefs, takeCloudPrefsFork } from "@/cloud/prefs";

type Phase = "loading" | "off" | "on-signed-out" | "on-signed-in";

function phaseOf(cfg: CloudConfig | null, hasSession: boolean): Phase {
  if (!cfg) return "loading";
  if (cfg.enabled !== true) return "off";
  return hasSession ? "on-signed-in" : "on-signed-out";
}

/** 界面只说"这一格是哪一种红"，不复述云端正文（正文里可能带用户填的地址） */
function errorText(kind: CloudErrorKind | undefined): string {
  return kind ? CLOUD_ERROR_TEXT[kind] : "";
}

export function CloudSettings() {
  const [cfg, setCfg] = useState<CloudConfig | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [draftKey, setDraftKey] = useState("");
  const [hasSession, setHasSession] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [busy, setBusy] = useState<"" | "save" | "login" | "probe" | "logout" | "prefs">("");
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<CloudProbe | null>(null);
  /**
   * 期末甲那一记：这一套口味被另一台整包换掉时，这一行话要看得见、换掉那套要能一键换回。
   * 读的是本机那一格（localStorage，同步）⇒ **不用效应**：挂载那一刻读一次就够，
   * 而取回那一趟发生在书架、这一面是读者之后自己打开的。文案只从 `prefsSupersededText()` 来，这里不另抄。
   */
  const [prefsNote, setPrefsNote] = useState(() => prefsSupersededText());
  const [prefsRestoreNote, setPrefsRestoreNote] = useState("");
  /**
   * 并发那一格那一只新手留下的两格读数（同一把理由：读的是本机 localStorage，同步、不用效应）。
   * `prefsForkNote` 是"云上还有一套不是这台放的"那一行话；`forkTakeNote` 是按了那颗新手之后的实话。
   */
  const [prefsForkNote, setPrefsForkNote] = useState(() => prefsForkText());
  const [forkTakeNote, setForkTakeNote] = useState("");

  /** 把"读到的两格本机记录"摊成界面状态的唯一一份写法：`refresh` 与挂载那一趟都走它 */
  const applyState = useCallback((nextConfig: CloudConfig, session: Awaited<ReturnType<typeof loadCloudSession>>) => {
    setCfg(nextConfig);
    setDraftUrl(nextConfig.baseUrl);
    setDraftKey(nextConfig.publishableKey);
    setHasSession(!!session);
    setExpiresAt(session?.expiresAt ?? null);
  }, []);

  const refresh = useCallback(async () => {
    applyState(await loadCloudConfig(), await loadCloudSession());
    // 登录／退出之后重读一次本机那一格：换回那一颗按钮该跟着"现在真留着哪一套"走
    setPrefsNote(prefsSupersededText());
    setPrefsForkNote(prefsForkText());
  }, [applyState]);

  /**
   * 挂载那一趟不写 `void refresh()`：`react-hooks` 那条规则红的是"effect 体内同步调一个
   * 会 setState 的函数"，仓库里别的面板都用 `.then(...)` 那一身（`ExportPanel.tsx:18`），
   * 跟着同一形状走，`lint --max-warnings=0` 才不至于靠注释压下去。
   */
  useEffect(() => {
    let alive = true;
    Promise.all([loadCloudConfig(), loadCloudSession()])
      .then(([nextConfig, session]) => { if (alive) applyState(nextConfig, session); })
      .catch(() => { /* 本机库读不到就停在"没配过云端"那一态，那本来就是默认态 */ });
    return () => { alive = false; };
  }, [applyState]);

  const phase = phaseOf(cfg, hasSession);

  const handleToggle = async (enabled: boolean) => {
    setError("");
    const saved = await saveCloudConfig({ enabled });
    setCfg(saved);
    if (!enabled) {
      // 关掉开关不等于退出：会话还在本机。但既然不许白打公网，这里把读数清掉，
      // 免得界面留着一句上一版的"能读到 3 本"骗人。
      setProbe(null);
    }
  };

  const handleSave = async () => {
    setError("");
    setBusy("save");
    try {
      const saved = await saveCloudConfig({ baseUrl: draftUrl, publishableKey: draftKey });
      setDraftUrl(saved.baseUrl);
      setCfg(saved);
      setProbe(null);
    } finally {
      setBusy("");
    }
  };

  const handleLogin = async () => {
    setError("");
    if (cfg?.enabled !== true) {
      setError("先打开云端开关，再登录云端账号");
      return;
    }
    setBusy("login");
    try {
      const effective: CloudConfig = { ...cfg, baseUrl: draftUrl || cfg.baseUrl, publishableKey: draftKey || cfg.publishableKey };
      // 登录这一步顺手把地址与钥匙落盘：不然登录成功后刷新一次状态，
      // 输入框会被"已保存的配置"（空的）盖回去，用户刚填的那格凭空没了。
      const saved = await saveCloudConfig(effective);
      setCfg(saved);
      const res = await signInCloud(saved, email, password);
      if (!res.ok) {
        setError(errorText(res.kind));
        return;
      }
      await saveCloudSession(res.session);
      setPassword("");
      await refresh();
    } finally {
      setBusy("");
    }
  };

  const handleLogout = async () => {
    setError("");
    setBusy("logout");
    try {
      await clearCloudSession();
      setProbe(null);
      await refresh();
    } finally {
      setBusy("");
    }
  };

  const handleProbe = async () => {
    setError("");
    // 开关那道闸在按钮上（`disabled={phase === "off"}`），但**代码路径也得有一道**：
    // 静态判据（`cloud-enable-gate.test.ts`）钉的就是"每一处云端出口顶上必有 enabled 闸"，
    // 只靠界面按住，下次有人挪按钮就把 ⑩ 破了而交互层测不出来。
    if (cfg?.enabled !== true) {
      setError("先打开云端开关，再检查云端");
      return;
    }
    setBusy("probe");
    try {
      const effective: CloudConfig = { baseUrl: draftUrl || cfg?.baseUrl || "", publishableKey: draftKey || cfg?.publishableKey || "", enabled: true };
      const session = await loadCloudSession();
      setProbe(await probeCloud(effective, session));
    } finally {
      setBusy("");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Cloud className="h-4 w-4" /> 云端书库
          {phase === "off" && <Badge variant="outline" className="text-[10px]">未开启</Badge>}
          {phase === "on-signed-out" && <Badge variant="outline" className="text-[10px]">已开启 · 未登录</Badge>}
          {phase === "on-signed-in" && <Badge className="text-[10px]">已登录</Badge>}
        </CardTitle>
        <CardDescription>
          云端是可选的第三份副本：不开、不登录，本地阅读与后端书库一点都不受影响。
          这里的地址与钥匙只由你自己填，只存在这台浏览器的本地库里，永不同步到后端。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="cloud-enabled" className="text-sm cursor-pointer">
            启用云端书库
            <span className="block text-xs text-muted-foreground">关掉之后这一层一发请求都不会发</span>
          </Label>
          <input
            id="cloud-enabled"
            name="cloud-enabled"
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={cfg?.enabled === true}
            disabled={!cfg || busy === "save"}
            onChange={(e) => void handleToggle(e.target.checked)}
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="cloud-baseurl" className="text-xs">项目地址</Label>
          <Input id="cloud-baseurl" name="cloud-baseurl" placeholder="https://（把你那朵云的项目地址整段粘进来）"
            value={draftUrl} onChange={(e) => setDraftUrl(e.target.value)} disabled={phase === "off"} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="cloud-key" className="text-xs">Publishable Key（可公开的那把）</Label>
          <Input id="cloud-key" name="cloud-key" type="password" placeholder="控制台里那把可公开的钥匙，只存本机"
            value={draftKey} onChange={(e) => setDraftKey(e.target.value)} disabled={phase === "off"} />
        </div>
        <Button variant="outline" size="sm" onClick={() => void handleSave()}
          disabled={phase === "off" || busy === "save"}>
          {busy === "save" ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : null} 保存地址与钥匙
        </Button>

        {phase !== "off" && phase !== "loading" && !hasSession && (
          <div className="space-y-2 border-t pt-3">
            <p className="text-xs text-muted-foreground">
              云端账号与后端登录名是两件事：这里的账号由使用者在云控制台创建，应用里没有注册入口。
            </p>
            <div className="space-y-1">
              <Label htmlFor="cloud-email" className="text-xs">云端邮箱</Label>
              <Input id="cloud-email" name="cloud-email" type="email" placeholder="reader@yourdomain.com"
                value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cloud-password" className="text-xs">云端密码</Label>
              <Input id="cloud-password" name="cloud-password" type="password" value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void handleLogin(); }} />
            </div>
            <Button size="sm" onClick={() => void handleLogin()} disabled={busy === "login" || !email || !password}>
              {busy === "login" ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : null} 登录云端
            </Button>
          </div>
        )}

        {phase === "on-signed-in" && (
          <div className="flex items-center justify-between gap-2 border-t pt-3">
            <p className="text-xs text-muted-foreground">
              已登录这台浏览器的云端账号
              {expiresAt ? ` · 会话到 ${new Date(expiresAt).toLocaleString()} 需要重新登录` : ""}
            </p>
            <Button variant="ghost" size="sm" onClick={() => void handleLogout()} disabled={busy === "logout"}>
              <LogOut className="h-4 w-4 mr-1.5" /> 退出云端
            </Button>
          </div>
        )}

        {prefsNote && (
          <div
            data-testid="cloud-prefs-notice"
            className="flex flex-wrap items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-600 dark:text-amber-400"
          >
            <span>{prefsNote}</span>
            <button
              type="button"
              // 文案只从 `CLOUD_PREFS_LABEL` 那一处来，这里不另抄一份"阅读口味"
              aria-label={`换回之前的${CLOUD_PREFS_LABEL}`}
              className="underline disabled:opacity-50"
              disabled={busy === "prefs"}
              onClick={async () => {
                setBusy("prefs");
                setPrefsRestoreNote("");
                try {
                  const out = await restoreSupersededPrefs();
                  // 换回那一趟整份落进本机并喊一嗓子，活着的字号／朗读跟着重读；这里只刷新这一行话
                  setPrefsNote(prefsSupersededText());
                  setPrefsRestoreNote(prefsRestoreText(out));
                } catch {
                  setPrefsRestoreNote(`${CLOUD_PREFS_LABEL}没换回来：这台机器读不出自己的设置`);
                } finally {
                  setBusy("");
                }
              }}
            >
              换回那一份
            </button>
            {prefsRestoreNote && <span data-testid="cloud-prefs-restore-note" className="w-full">{prefsRestoreNote}</span>}
          </div>
        )}

        {prefsForkNote && (
          <div
            data-testid="cloud-prefs-fork-notice"
            className="flex flex-wrap items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-600 dark:text-amber-400"
          >
            <span>{prefsForkNote}</span>
            <button
              type="button"
              // 与上面那颗同一把尺：文案只从 `CLOUD_PREFS_LABEL` 那一处来，这里不另抄
              aria-label={`换成云端的${CLOUD_PREFS_LABEL}`}
              className="underline disabled:opacity-50"
              disabled={busy === "prefs"}
              onClick={() => {
                const out = takeCloudPrefsFork();
                // 这一只手一发都不出（云上那一格装的本来就是这一套）：换完只刷新屏幕上那两行话，
                // 而字号／朗读那两处重读走的是 `applyPrefsSnapshot` 里那句 `fireApplied`
                setPrefsForkNote(prefsForkText());
                setPrefsNote(prefsSupersededText());
                setForkTakeNote(prefsForkTakeText(out));
              }}
            >
              换成云端那一份
            </button>
            {forkTakeNote && <span data-testid="cloud-prefs-fork-note" className="w-full">{forkTakeNote}</span>}
          </div>
        )}

        <div className="border-t pt-3 space-y-2">
          <Button variant="outline" size="sm" onClick={() => void handleProbe()} disabled={busy === "probe" || phase === "off"}>
            {busy === "probe" ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <PlugZap className="h-4 w-4 mr-1.5" />} 检查
          </Button>
          {probe && (
            <ul className="text-xs space-y-0.5">
              {/* 第一行只回答"云端有没有回话"。写成「地址与钥匙能用」是假话：钥匙不对时
                  云端照样答你（401 Invalid API key），`reachable` 也是 true，两行会当场打嘴。
                  反过来的假话也堵着：`offline`/`illegal_char` 连一发都没出去，不许报"有回话"。
                  原因写在第三行那一句里，这里不重复同一句话。 */}
              <li>{probe.reachable ? "✅ 云端有回话（地址能打通）" : "❌ 云端没有回话"}</li>
              <li>{probe.signedIn ? "✅ 有云端会话" : "⚠ 没有云端会话（下面的列表会是空的）"}</li>
              <li>{probe.readable ? `✅ 读得到目录：${probe.rows} 本` : `❌ ${errorText(probe.error)}`}</li>
              {/*
                这一颗**只答「读得到吗」**，写入那一格不在它的判据里（那一问要走导入／补发那条真路）。
                ⚠ 别再写成"写入要等上传功能上线"——那句从 P2 之后就是假话了：导入即推上云、
                没成的挂「还没上云 N 本」＋「补发」、指认原文件时连原文一起传，全都在跑。
              */}
              <li className="text-muted-foreground">ℹ 这一颗只验「读得到吗」；上传成不成看导入那一步的回执</li>
            </ul>
          )}
        </div>

        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      </CardContent>
    </Card>
  );
}
