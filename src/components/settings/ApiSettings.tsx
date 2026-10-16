import { useState, useEffect, useCallback } from "react";
import { useAPIStore } from "@/stores/api-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { ProviderSelect } from "./ProviderSelect";
import type { ProviderConfig, ProviderFormat } from "@/api/types";
import { getMatchedModelInfo } from "@/api/token-manager";
import { Key, Trash2, ArrowLeft, Plus, WifiOff, Wifi, Keyboard, Edit2, BookOpen, Fingerprint } from "lucide-react";
import { useUIStore } from "@/stores/ui-store";
import { syncClient } from "@/sync/sync-client";
import { saveCloudConfig } from "@/cloud/auth";
import { CLOUD_ERROR_TEXT } from "@/cloud/client";
import { clockText, useCloudStatusStore } from "@/cloud/status";
import { APP_VERSION } from "@/config/version";
import { RAGSettings } from "./RAGSettings";
import { TTSSettings } from "./TTSSettings";
import { CloudSettings } from "./CloudSettings";
import { ExportPanel } from "./ExportPanel";
import { StorageManager } from "./StorageManager";
import { HashBackfill } from "./HashBackfill";
import { loadAllNovelMeta } from "@/db/repositories";
import type { NovelMeta } from "@/parsers/types";

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function ApiSettings({ onBack }: { onBack?: () => void }) {
  const providers = useAPIStore((s) => s.providers);
  const addProvider = useAPIStore((s) => s.addProvider);
  const removeProvider = useAPIStore((s) => s.removeProvider);
  const activeProviderId = useAPIStore((s) => s.activeProviderId);
  const setActiveProvider = useAPIStore((s) => s.setActiveProvider);
  const offlineMode = useUIStore((s) => s.offlineMode);
  /** 云那一行的读数（探针那枚 store 写的；设置屏自己不发请求） */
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
  const setOfflineMode = useUIStore((s) => s.setOfflineMode);
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const modelInfo = editing?.model ? getMatchedModelInfo(editing.model) : null;

  /**
   * 「补齐指纹」那只工具的数据源：本机书架（**只读本机**，不发任何请求）。
   * 为什么要它在这儿：老书（指纹功能上线之前导的）在云端挂不住那五格，而补指纹**与云无关**——
   * 以前那只手长在书架「云端书库」那一块里，云不开就看不见、点了也白点（第五轮块 1 解开的正是这个结）。
   * `seenTool` 那枚闩：最后一本补完之后名单会空，但**回执不能跟着一起没**（用户刚点完得看得见结果）。
   */
  const [shelfNovels, setShelfNovels] = useState<NovelMeta[]>([]);
  const [seenTool, setSeenTool] = useState(false);
  /**
   * 重读本机那一份书架（**只读本机、不发请求**）。两处用它：挂载那一次，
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

  const handleAdd = () => {
    setEditing({
      id: newId(),
      format: "openai",
      name: "",
      apiKey: "",
      baseUrl: "",
      model: "",
    });
  };

  const handleEdit = (config: ProviderConfig) => {
    setEditing({ ...config });
  };

  const handleSave = () => {
    if (!editing || !editing.apiKey.trim()) return;
    // 门槛按 trim 判空，存进库的也必须是 trim 过的：地址的尾随空格进 URL 会编成 %20（服务商 404），
    // 模型名带首尾空格则匹配不上预算表（`getMatchedModelInfo` 只做精确 + startsWith，静默落兜底值）
    addProvider({
      ...editing,
      name: editing.name.trim(),
      apiKey: editing.apiKey.trim(),
      baseUrl: editing.baseUrl.trim(),
      model: editing.model.trim(),
    });
    setEditing(null);
  };

  const handleDelete = (id: string) => {
    if (!window.confirm("确认删除此 API 配置？")) return;
    removeProvider(id);
  };

  return (
    <div className="max-w-2xl mx-auto px-4 md:px-6 py-6 space-y-6">
      {onBack && (
        <div className="sticky top-0 z-10 -mx-6 -mt-6 px-6 py-3 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 border-b">
          <Button variant="outline" size="sm" onClick={onBack}>
            <ArrowLeft className="h-4 w-4 mr-1.5" /> 返回
          </Button>
        </div>
      )}

      <div>
        <h2 className="text-2xl font-semibold">API 设置</h2>
        <p className="text-sm text-muted-foreground mt-1">
          配置大模型 API。支持 OpenAI 和 Anthropic 两种接口格式。
        </p>
      </div>

      {/* Active provider selector */}
      {providers.filter((p) => p.apiKey).length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">当前使用的 API</CardTitle></CardHeader>
          <CardContent><ProviderSelect /></CardContent>
        </Card>
      )}

      {/* Provider list */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-medium">API 配置</h3>
          <Button variant="outline" size="sm" onClick={handleAdd}>
            <Plus className="h-4 w-4 mr-1" /> 添加 API
          </Button>
        </div>

        {providers.length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-4">暂无 API 配置，点击上方按钮添加</p>
        )}

        {providers.map((p) => (
          <Card key={p.id}
            className={`cursor-pointer transition-colors hover:bg-accent/50 ${activeProviderId === p.id ? "border-primary" : ""}`}
            onClick={() => setActiveProvider(p.id)}>
            <CardContent className="py-3 flex items-center justify-between">
              <div className="flex items-center gap-3 min-w-0">
                <Key className="h-4 w-4 text-muted-foreground shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-medium truncate">{p.name || "未命名"}</p>
                    <Badge variant="outline" className="text-[10px] shrink-0">
                      {p.format === "anthropic" ? "Anthropic" : "OpenAI"}
                    </Badge>
                    {activeProviderId === p.id && <Badge className="text-[10px] shrink-0">当前</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground truncate">
                    {p.apiKey ? `${p.model || "未设模型"} · ${p.baseUrl || "默认地址"}` : "未配置"}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                {/* 可访问名带上卡片那句名字：屏上几张卡片长得几乎一样（差一个「当前」徽章），
                    只念「编辑」/「删除」的话，读屏用户不知道按下去动的是哪一条配置 */}
                <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`编辑 ${p.name || "未命名"}`} onClick={() => handleEdit(p)}>
                  <Edit2 className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-destructive" aria-label={`删除 ${p.name || "未命名"}`} onClick={() => handleDelete(p.id)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Edit / Add form */}
      {editing && (
        <Card className="border-primary">
          <CardHeader>
            <CardTitle className="text-base">
              {providers.some((p) => p.id === editing.id) ? "编辑 API" : "添加 API"}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="api-format" className="text-xs">接口格式</Label>
              <select
                id="api-format" name="api-format"
                aria-label="接口格式"
                className="w-full text-sm border rounded px-3 py-1.5 bg-background"
                value={editing.format}
                onChange={(e) => setEditing((d) => d ? { ...d, format: e.target.value as ProviderFormat } : d)}
              >
                <option value="openai">OpenAI Chat Completions</option>
                <option value="anthropic">Anthropic Messages</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-name" className="text-xs">名称</Label>
              <Input id="api-name" name="api-name" placeholder="如：我的 DeepSeek" value={editing.name}
                onChange={(e) => setEditing((d) => d ? { ...d, name: e.target.value } : d)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-key" className="text-xs">API Key</Label>
              <Input id="api-key" name="api-key" type="password" placeholder="sk-..." value={editing.apiKey}
                onChange={(e) => setEditing((d) => d ? { ...d, apiKey: e.target.value } : d)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-baseurl" className="text-xs">Base URL</Label>
              <Input id="api-baseurl" name="api-baseurl" placeholder="https://api.example.com/v1" value={editing.baseUrl}
                onChange={(e) => setEditing((d) => d ? { ...d, baseUrl: e.target.value } : d)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-model" className="text-xs">模型名称</Label>
              <Input id="api-model" name="api-model" placeholder="gpt-4o / deepseek-chat / claude-sonnet-4-6" value={editing.model}
                onChange={(e) => setEditing((d) => d ? { ...d, model: e.target.value } : d)} />
              {editing.model && (
                modelInfo ? (
                  <p className="text-[10px] text-green-600 dark:text-green-500">
                    ✅ 匹配到 {modelInfo.matchedKey}，上下文 {modelInfo.budget.contextWindow.toLocaleString()} tokens
                  </p>
                ) : (
                  <p className="text-[10px] text-amber-600 dark:text-amber-500">
                    ⚠️ 未匹配到已知模型，默认使用 128,000 tokens。如果接口返回上下文超限错误，请在下方填写正确的上下文长度。
                  </p>
                )
              )}
            </div>
            <div className="space-y-1">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  name="provider-stream"
                  type="checkbox"
                  checked={editing.stream !== false}
                  onChange={(e) => setEditing((d) => d ? { ...d, stream: e.target.checked } : d)}
                  className="rounded border-input"
                />
                <span className="text-xs">流式响应</span>
              </label>
              <p className="text-[10px] text-muted-foreground pl-5">
                开启后通过 SSE 流式接收回答（默认开启）。ModelScope 等服务商强制要求流式；若你的 API 不支持流式（返回普通 JSON），请关闭此选项。
              </p>
            </div>
            <div className="space-y-1">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  name="provider-thinking"
                  type="checkbox"
                  checked={editing.thinking === false}
                  onChange={(e) => setEditing((d) => d ? { ...d, thinking: e.target.checked ? false : undefined } : d)}
                  className="rounded border-input"
                />
                <span className="text-xs">关闭思考（Thinking）</span>
              </label>
              <p className="text-[10px] text-muted-foreground pl-5 leading-relaxed">
                推理模型默认先思考再回答（DeepSeek、GLM 那一类），思考那段也算在输出预算里；预算不够时就只回思考、正文一个字都没有，地图/图谱这种大份输出最先倒在这里。
                勾上之后重发那一发会带 <code>thinking: disabled</code>，让模型直接写正文。
                <b>但不是每家都理这个参数</b>：实测 sensenova 与 Anthropic 这条腿认（思考确实关掉），ModelScope 那家带着它仍回一整篇思考、正文 0 字——
                碰上那种家只剩两条路：把上面的输出预算抬大，或者让它少写点。
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-ctx" className="text-xs">上下文窗口（可选）</Label>
              <Input id="api-ctx" name="api-ctx" type="number" min={1024} step={1024}
                placeholder={modelInfo ? String(modelInfo.budget.contextWindow) : "128000"}
                value={editing.contextWindow || ""}
                onChange={(e) => setEditing((d) => d ? { ...d, contextWindow: e.target.value ? parseInt(e.target.value) : undefined } : d)}
                className="h-7 text-xs" />
              <p className="text-[10px] text-muted-foreground leading-relaxed">
                模型的最大输入 token 数。留空则使用上方匹配到的默认值{modelInfo ? `（${modelInfo.budget.contextWindow.toLocaleString()}）` : "（128,000）"}，填写后优先使用。
                这是模型一次能看见的全部内容（指令 + 原文 + 它自己的回答）：窗口填得比模型真值大，请求会被服务商打回；填得小则送进模型的原文更少，问答的检索上下文会被裁短、范围总结会整章不送并在卡片上注明。
                <br />· 也不用你查表：服务商在报错里回过<b>真实窗口</b>之后，这一场会话里程序就按它说的那个数算（刷新后回到上面的默认值）。
              </p>
              <details className="text-[10px] text-muted-foreground">
                <summary className="cursor-pointer hover:text-foreground">查看常用模型参考值</summary>
                <div className="mt-1 pl-2 border-l-2 border-muted space-y-0.5">
                  <p className="font-medium">OpenAI</p>
                  <p>GPT-4.1 / 4.1-mini / 4.1-nano: 1,048,576</p>
                  <p>GPT-4o / 4o-mini: 128,000</p>
                  <p>O1 / O3 / O3-mini / O4-mini: 200,000</p>
                  <p className="font-medium mt-1">Anthropic</p>
                  <p>Claude 3.5 / 4.5 Sonnet / Haiku: 200,000</p>
                  <p className="font-medium mt-1">Google Gemini</p>
                  <p>Gemini 2.5 Pro / Flash: 1,048,576</p>
                  <p>Gemini 1.5 / 2.0 Flash: 1,048,576</p>
                  <p className="font-medium mt-1">DeepSeek</p>
                  <p>DeepSeek Chat / V3 / R1: 128,000</p>
                  <p className="font-medium mt-1">ModelScope 开源模型</p>
                  <p>Qwen3 全系列: 32,768</p>
                  <p>Llama 4 Scout / Maverick: 1,048,576</p>
                  <p>GLM-5.2 / 6B: 128,000</p>
                  <p>Step-3 / Step-3 Flash: 131,072</p>
                  <p>MiniMax-M3: 131,072</p>
                  <p>MiniMax-T1: 1,048,576</p>
                  <p className="font-medium mt-1">其他</p>
                  <p>Qwen Turbo/Plus/Max: 128,000</p>
                  <p>GLM-4: 128,000 / ERNIE 4.0: 128,000</p>
                  <p>Moonshot 128k: 131,072</p>
                  <p>Hunyuan: 256,000</p>
                </div>
              </details>
            </div>
            <div className="space-y-1">
              <Label htmlFor="api-max-output" className="text-xs">最大输出 token（可选）</Label>
              <Input id="api-max-output" name="api-max-output" type="number" min={128} step={128}
                placeholder="留空＝按任务该要多少要多少"
                value={editing.maxTokens || ""}
                onChange={(e) => setEditing((d) => d ? { ...d, maxTokens: e.target.value ? parseInt(e.target.value) : undefined } : d)}
                className="h-7 text-xs" />
              <p className="text-[10px] text-muted-foreground leading-relaxed">
                模型单次调用的最大输出 token 数。<span className="font-medium text-foreground">建议：留空。</span>
                <br />· 留空时每个任务按自己该要的量去要：范围总结与问答 2,048；一章摘要 4,096；全书总结与人物关系图谱
                8,192；人物关系分析、剧情时间线、小说地图 16,384。
                <br />· 撞了不用你试：厂商嫌多会回一句「最多只能给 N」，程序照它给的数缩一档重发，这一场会话里同一家都按它说的来。
                <br />· 填了就是一份<b>共用的天花板</b>管所有任务。好处：回答不会被截断（推理模型会先把这段预算花在「思考」上，
                太小就一个字都拿不到）。代价：填得比某个任务想要的少，那个任务就跟着少要——你填 8,192，
                地图本来要 16,384 也就只要 8,192，可能画到一半停住。
                <br />· 还有一笔在同一只窗口里的账：输出留得越多，喂给模型的原文就越少，送不进去的部分会在分析卡片上写明
                （如「另有 N 章原文没送出去」）。
                <br />所以只有两种情况值得动它：想让某档任务多写点，或者配额紧、宁可截断也要省。
              </p>
            </div>
            <div className="flex gap-2 pt-1">
              <Button size="sm" onClick={handleSave} disabled={!editing.apiKey.trim()}>保存</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* CORS note */}
      <div className="text-xs text-muted-foreground bg-muted/30 rounded p-2.5 space-y-1">
        <p className="font-medium text-foreground/70">关于浏览器直连与代理</p>
        <p>API 请求优先从浏览器直连服务商。部分提供商（如 Anthropic）可能因 CORS 限制拒绝浏览器请求，此时会自动通过服务器代理转发。</p>
        <p>离线模式下服务器代理不可用，OpenAI 兼容接口通常可直连，Anthropic 可能需要服务器在线。</p>
        <p className="mt-1.5 pt-1.5 border-t border-border/50">你的 API Key 仅存储在浏览器 IndexedDB 中，仅在调用对应 API 时使用。所有 API 调用直接从浏览器发起，不经过任何第三方服务器。</p>
      </div>

      <Separator />
      <RAGSettings />
      <Separator />
      <TTSSettings />
      <Separator />
      {/* 云端书库：整块可选，默认关。开关没开时这一层一发请求都不许发（判据见 §19-D-2） */}
      <CloudSettings />
      <Separator />

      {/* Keyboard shortcuts */}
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
            ["← / →", "上一章 / 下一章"],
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
      <Separator />

      <StorageManager />

      <Separator />

      {/*
        补齐指纹：与云**无关**的一只手（第五轮块 1）。老书（指纹功能上线之前导的）在本机与后端两处
        都没有那一格，而它是云端五格与别的设备按内容认出这本的唯一凭据。补法只有一种：请你重新指认
        同一只文件（指纹＝导入那一刻原文字节的 sha256，本机与后端都不留那份字节）。
        位置说明：与「存储管理」「导出备份」同属"本机数据"那一组，所以排在它们中间。
      */}
      {seenTool && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Fingerprint className="h-4 w-4" />补齐旧书的指纹
            </CardTitle>
            <CardDescription>
              导入较早的书没有内容指纹。补上之后，它们的阅读进度／笔记／摘要／地图／图谱在云端才有身份可挂；
              这件事不需要开云端书库，随时可以补。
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

      <Separator />

      <ExportPanel />

      {/* About / version */}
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
    </div>
  );
}
