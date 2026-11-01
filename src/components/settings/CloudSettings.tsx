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
import { reconcileCloudAfterSignIn } from "@/cloud/after-signin";
import { onCloudGateChanged } from "@/cloud/status";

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

/**
 * 「这一格红字**该怎么修**」——一行可行动的话（2026-10-16 制作人真事：他自己撞的是 `key_bad` 那一格，
 * 而当时的界面只说"地址或 key 不对"，没说去哪核对什么）。红字回答"哪儿不对"，这句回答"下一步做什么"。
 * 分辨不出来时**不编**（返回 null，界面上就不出现这一行）。
 */
function cloudFixHint(kind: CloudErrorKind | undefined): string | null {
  switch (kind) {
    case "key_bad":
      return "多半是「项目地址」与「Publishable Key」不是同一个云项目，或者地址抄错了一位：到云控制台 Settings → API 里各复制一次，点「保存地址与密钥」，再重新登录一次。";
    case "not_signed_in":
      return "登录已过期或这台设备还没登录：点右边「退出云端」→ 填云端邮箱与密码 → 点「登录云端」。";
    case "offline":
      return "地址没连上：先把「项目地址」整串核对一遍（域名抄错一位就解析不出来），再看这台设备能不能访问外网。";
    case "table_missing":
    case "data_table_missing":
    case "bucket_missing":
    case "policy_missing":
    case "grant_missing":
    case "data_grant_missing":
      return "云端书库还没配置完成：照 CLOUD-SETUP.md 指南把初始化脚本在云控制台跑一遍（缺哪一样，红字里会点名）。";
    case "bad_credentials":
      return "云端账号或密码不对：这个账号要在云控制台里建（应用里没有注册入口）。";
    default:
      return null;
  }
}

export function CloudSettings() {
  const [cfg, setCfg] = useState<CloudConfig | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [draftKey, setDraftKey] = useState("");
  const [hasSession, setHasSession] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [busy, setBusy] = useState<"" | "save" | "login" | "probe" | "logout">("");
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<CloudProbe | null>(null);
  /** 「检查」那一格红的时候给的那句"该怎么修"（没有可行动的话时是 null，界面上就不出现那一行） */
  const fixHint = probe && !probe.readable ? cloudFixHint(probe.error) : null;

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

  // 第七轮 P2：gate 通知（SyncPage 的「暂停云端上传与取回」、软踢等都会喊一嗓子）时把
  // cfg 重读一遍——cfg 只在挂载时读的话，这块停在旧态：开关看着勾着、一次点不回"开"
  // （用户按提示去开开关，第一下发出的还是 enabled:false）。直接挂通知监听器：
  // 探针 hook 不一定挂载着，store 值也不保证有人翻。
  useEffect(() => {
    let alive = true;
    const reread = () => {
      loadCloudConfig().then((c) => { if (alive) setCfg(c); }).catch(() => { /* 读不到就保持现状 */ });
    };
    reread();
    const unsub = onCloudGateChanged(reread);
    return () => { alive = false; unsub(); };
  }, []);

  const phase = phaseOf(cfg, hasSession);

  const failMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  const handleToggle = async (enabled: boolean) => {
    setError("");
    try {
      const saved = await saveCloudConfig({ enabled });
      setCfg(saved);
      if (!enabled) {
        // 关掉开关不等于退出：会话还在本机。但既然不许白打公网，这里把读数清掉，
        // 免得界面留着一句上一版的"能读到 3 本"骗人。
        setProbe(null);
      }
    } catch (e) {
      // 这一腿原先连 try 都没有：rejection 漏出去＝开关无声弹回（第八轮 P3 深审）
      setError(`开关没存上（${failMsg(e)}），请重试`);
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
    } catch (e) {
      setError(`地址与密钥没存上（${failMsg(e)}），请重试`);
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
      // 登录这一步顺手把地址与钥匙落盘：不然登录成功后刷新一次状态，
      // 输入框会被"已保存的配置"（空的）盖回去，用户刚填的那格凭空没了。
      // **不带 `enabled`**：这发在飞的时候用户可能把开关关掉，登录只关心地址与钥匙，
      // 不许拿点登录那一刻的旧开关值去覆盖（2026-10-22 审计第 8 条）。
      const saved = await saveCloudConfig({
        baseUrl: draftUrl || cfg.baseUrl,
        publishableKey: draftKey || cfg.publishableKey,
      });
      setCfg(saved);
      const res = await signInCloud(saved, email, password);
      if (!res.ok) {
        setError(errorText(res.kind));
        return;
      }
      await saveCloudSession(res.session);
      // 登录前掉线期间改的那几格：先拉后补（没有待补账时这一句零公网）
      await reconcileCloudAfterSignIn().catch((e) => console.warn("[cloud] 登录后补账异常（不影响登录）:", e));
      setPassword("");
      await refresh();
    } catch (e) {
      // saveCloudSession 是 fail-closed（清账手炸了会话就不写）：把实话给到屏上，
      // 不许静默无反应——用户看到的不能只是 busy 复位（第八轮 P3 深审）
      setError(`登录没完成（${failMsg(e)}）——账号没有换过去，请重试`);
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
    } catch (e) {
      // clearCloudSession 先删会话后清账：走到这里盘上多半已经退出——界面按真话重读，
      // 再把没做完的那半句说出去（第八轮 P3 深审）
      await refresh().catch(() => {});
      setError(`退出没做完（${failMsg(e)}）——界面已按当前状态重读，请重试`);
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
    } catch (e) {
      setError(`检查没做成（${failMsg(e)}），请重试`);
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
          这里的地址与密钥只由你自己填，只保存在这台浏览器的本地存储里，永不同步到后端。
          书是全用户共用的：同一云项目里别人传的书你也能取回来看；你的笔记、摘要、图谱、进度是各自独立的，别人看不见。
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
          <Input id="cloud-baseurl" name="cloud-baseurl" placeholder="https://（把你的云项目地址整段粘进来）"
            value={draftUrl} onChange={(e) => setDraftUrl(e.target.value)} disabled={phase === "off"} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="cloud-key" className="text-xs">Publishable Key（可公开的密钥）</Label>
          <Input id="cloud-key" name="cloud-key" type="password" placeholder="云控制台里那把可公开的密钥，只保存在本机"
            value={draftKey} onChange={(e) => setDraftKey(e.target.value)} disabled={phase === "off"} />
        </div>
        <Button variant="outline" size="sm" onClick={() => void handleSave()}
          disabled={phase === "off" || busy === "save"}>
          {busy === "save" ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : null} 保存地址与密钥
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
            <div className="space-y-0.5">
              <p className="text-xs text-muted-foreground">
                已登录这台浏览器的云端账号
                {expiresAt ? ` · 登录有效期到 ${new Date(expiresAt).toLocaleString()}，到期后需要重新登录` : ""}
              </p>
              {/* 两个身份最容易混：书架顶上那个本地用户名跟这朵云没关系。已登录之后登录框收起来了，
                  所以这一句在**这一支**也要写一遍（2026-10-16 制作人就是在这儿问的）。 */}
              <p className="text-xs text-muted-foreground">
                这个账号是你在云控制台建的那个（与书架上那个本地用户名是两件事）；要换账号或重登，点右边「退出云端」。
              </p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => void handleLogout()} disabled={busy === "logout"}>
              <LogOut className="h-4 w-4 mr-1.5" /> 退出云端
            </Button>
          </div>
        )}

        {/*
          这里原来有两块：被另一台换掉那套口味时的「换回那一份」、以及并发分叉那行话＋「换成云端那一份」。
          2026-10-15 制作人拍「乙」＝口味不上云 ⇒ 那一整套（连同云上 `key=global` 那一格、`cloud/prefs.ts`、
          `useCloudPrefsSync.ts`、`lib/prefs.ts` 里的 superseded／fork／known 三枚记录）一起撤了。
          理由与代价在 `docs/三端同步情形总表.md` §K.6。
        */}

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
              <li>{probe.reachable ? "✅ 云端连接正常" : "❌ 云端没有响应"}</li>
              <li>{probe.signedIn ? "✅ 已登录云端账号" : "⚠ 还没登录云端账号（下面的列表会是空的）"}</li>
              <li>{probe.readable ? `✅ 能读到云端书库：${probe.rows} 本` : `❌ ${errorText(probe.error)}`}</li>
              {/*
                这一颗**只答「读得到吗」**，写入那一格不在它的判据里（那一问要走导入／补发那条真路）。
                ⚠ 别再写成"写入要等上传功能上线"——那句从 P2 之后就是假话了：导入即推上云、
                没成的挂「还没上云 N 本」＋「补发」、指认原文件时连原文一起传，全都在跑。
              */}
              <li>ℹ 这里只检查「能否读取云端」；上传是否成功，以导入那一步的提示为准</li>
              {!probe.readable && fixHint && (
                <li className="text-muted-foreground" data-cloud-fix-hint>👉 {fixHint}</li>
              )}
            </ul>
          )}
        </div>

        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      </CardContent>
    </Card>
  );
}
