/**
 * 云端书库唯一会打公网的一层。
 *
 * **口径 ㉓（制作人 2026-10-08）**：项目地址与 key 一律由用户在界面上自己填，
 * 所以这一层里**不许出现任何云域名、项目 ref 或密钥字面量**——所有地址都从
 * `CloudConfig.baseUrl` 长出来。有一条静态判据扫 `src/`＋`server/`＋`dist/` 钉这件事。
 * 表名／桶名留在代码里是**数据结构**不是凭证：用户按我们给的建库 SQL 建出来的
 * 就叫这两个名，换厂商也一样（真要改的是那一层拼 URL 的手）。
 *
 * 三条读数来自 10-08 深夜在真云上的实测（`docs/云端书库方案.md` §10.9）：
 * ① 错误正文在浏览器里**读得回来**（`access-control-allow-origin: *` 无条件发），
 *    所以下面这些分类是按真状态码＋真正文写的，不是猜的；
 * ② 无请求体的请求**不许带 `Content-Type`**（带上去 `Body cannot be empty` 400）；
 * ③ 匿名（没会话）读表回 401、读文件回 400 `AccessDenied` ⇒ "开了云端但没登录"
 *    在界面上必须是一种独立状态，不能混成"云端没有书"。
 */

/** 用户在"云端"那块设置里填的两格（＋一枚总开关） */
export interface CloudConfig {
  /** 用户自己填的项目地址（整段，含协议）；空串＝没配。代码里不许出现任何真地址 */
  baseUrl: string;
  publishableKey: string;
  /** 口径 ⑩：云总开关**默认关**，关掉之后所有云代码路径一发请求都不发 */
  enabled?: boolean;
}

export interface CloudSession {
  accessToken: string;
  refreshToken: string;
  /** 毫秒 epoch，由 `expires_in` 换算（实测 `exp-iat = 3600`） */
  expiresAt: number;
  /** RLS 那边给行／文件盖章的就是它 */
  userSub: string;
}

export const CLOUD_TABLE_BOOKS = "cloud_books";

export const CLOUD_BUCKET = "library";

/** 桶里的原文路径形状：`novels/<content_hash>.<ext>`（见方案 §4.2） */
export function cloudNovelObjectPath(contentHash: string, ext: string): string {
  return `novels/${contentHash}.${ext}`;
}

/**
 * 规范化用户填的云地址：补协议、去尾斜杠。
 *
 * **为什么不复用 `lib/api-client.ts` 的 `normalizeServerUrl`**：那个函数在无端口时
 * 会补 `:5173`／`:8443`（那是自家后端的默认端口）。云地址补端口等于把请求打到
 * 一个不存在的端口上——症状是"连不上"，而用户看不出是自己填的锅。
 */
export function normalizeCloudUrl(input: string): string {
  const trimmed = (input ?? "").trim().replace(/[/]+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function objectUrl(baseUrl: string, storagePath: string): string {
  const segments = storagePath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `${baseUrl}/storage/v1/object/${CLOUD_BUCKET}/${segments}`;
}

/** REST 一条 URL 的拼法（导出给 rag-vectors 那层复用——同一只手拼出来的 URL 形状才不会漂） */
export function restUrlOf(baseUrl: string, table: string, query: string): string {
  return restUrl(baseUrl, table, query);
}

function restUrl(baseUrl: string, table: string, query: string): string {
  return `${baseUrl}/rest/v1/${table}${query ? `?${query}` : ""}`;
}

export interface CloudHeaderBag {
  [name: string]: string;
}

/**
 * 三件套：`apikey` 每次必带，会话有就带 `Authorization`。
 *
 * ⚠ 没有 body 的请求不要在这里塞 `Content-Type`（实测会 400 `Body cannot be empty`）。
 */
export function cloudHeaders(cfg: CloudConfig, session?: CloudSession | null, extra?: CloudHeaderBag): CloudHeaderBag {
  const headers: CloudHeaderBag = { apikey: cfg.publishableKey, Accept: "application/json", ...(extra ?? {}) };
  if (session?.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
  return headers;
}

/** 红要分得开：这几 kinds 是从真读数倒推出来的，一种红对应一句实话（照登录页 `aff23c0` 的写法） */
export type CloudErrorKind =
  | "no_config"
  | "key_bad"
  | "not_signed_in"
  | "not_owner"
  | "not_found"
  | "table_missing"
  | "grant_missing"
  | "bucket_missing"
  | "policy_missing"
  | "object_exists"
  | "bad_credentials"
  | "illegal_char"
  | "data_table_missing"
  | "data_grant_missing"
  | "rpc_missing"
  | "bad_kind"
  | "server"
  | "offline";

export const CLOUD_ERROR_TEXT: Record<CloudErrorKind, string> = {
  no_config: "还没填云端地址与密钥",
  key_bad: "地址或密钥不对（云端回：Invalid API key）",
  not_signed_in: "云端还没登录，或登录已过期",
  not_owner: "那不是你的文件（云端拒绝了这次访问）",
  not_found: "云端没有这个文件",
  table_missing: "云端书库还没有初始化（云端说找不到 cloud_books）——请按 CLOUD-SETUP.md 指南在云控制台运行初始化脚本",
  grant_missing: "云端没有给这个账号授权（数据表存在，但登录的账号读不到它）——请在云控制台运行 CLOUD-SETUP.md 指南里的授权语句（云端自己提示的 anon 授权不要照做，那会把数据对全网打开）",
  bucket_missing: "云端存放原文的存储空间还没有建立（云端说找不到 library）——请在云控制台的存储里创建名为 library 的私有存储桶",
  policy_missing: "云端拒绝了这次写入（数据表或存储的访问规则还没配置）——请完整运行 CLOUD-SETUP.md 指南里的初始化脚本",
  object_exists: "云端已经有这一份原文了（位置相同）",
  bad_credentials: "邮箱或密码不对（云端账号由管理员在控制台创建，应用里没有注册入口）",
  illegal_char: "填写的内容里有无法发送的字符：地址与密钥只能用英文半角字符，不能包含中文或全角空格",
  data_table_missing: "云端存放阅读数据的表还没有建立（云端说找不到 cloud_data）——请按 CLOUD-SETUP.md 指南在云控制台运行初始化脚本",
  data_grant_missing: "云端没有给这个账号授权那张数据表（表存在，但登录的账号读不到它）——请在云控制台运行 CLOUD-SETUP.md 指南里的授权语句（云端自己提示的 anon 授权不要照做，那会把数据对全网打开）",
  rpc_missing: "云端还没升级云端写入函数（笔记/摘要的合并、进度/地图/图谱的版本比较）——请在云控制台重新运行 CLOUD-SETUP.md 里的建库脚本；升级前这五类改动不会上云",
  bad_kind: "云端不认识这类数据（请把应用更新到最新版本）",
  server: "云端回了一个没认出来的错",
  offline: "连不上云端（网络或地址不通）",
};

export class CloudError extends Error {
  readonly kind: CloudErrorKind;
  readonly status: number;
  readonly detail: string;

  constructor(kind: CloudErrorKind, status: number, detail: string) {
    super(CLOUD_ERROR_TEXT[kind]);
    this.name = "CloudError";
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

/**
 * 状态码＋错误正文 → 那一格到底是哪不通。
 *
 * 云商家把原因写在正文里（`message`／`error`），而且**错误响应也带 CORS 头**，
 * 所以浏览器能读到它——这是把"云端没有书"和"你没登录"分开说的唯一依据。
 */
export function classifyCloudResponse(status: number, bodyText: string, hadSession: boolean): CloudErrorKind {
  const body = (bodyText ?? "").toLowerCase();
  if (status === 401) {
    if (body.includes("invalid api key")) return "key_bad";
    // 2026-10-09 建完表之后在他云上量到的第二格（文档 §25.2）：表在、角色没被授权时 REST 回
    // **401 `42501 permission denied for table cloud_books`**。这一句说的是授权，不是钥匙——
    // 钥匙真不对的话云商家先一步就挡在门外（回的是 Invalid API key），所以归成 key_bad 会把人支去改地址。
    // 没会话时仍说「云端还没登录」：那一格才是真因。
    if (body.includes("permission denied") || body.includes("42501")) return hadSession ? "grant_missing" : "not_signed_in";
    return hadSession ? "key_bad" : "not_signed_in";
  }
  if (status === 400 || status === 403) {
    // 2026-10-09 制作人真云实测（文档 §26）：同路径第二次上传回的是 **HTTP 400**，409 只写在正文里
    // （`{"statusCode":"409","error":"Duplicate","message":"The resource already exists","code":"KeyAlreadyExists"}`）。
    // 只看 HTTP 码的话这一发一路掉到底，界面会说「云端回了一个没认出来的错」并把这本记成待传红账——
    // 可它根本不是失败：**那份原文已经在云上了**。
    // 认的是正文里那两句原话（`The resource already exists`／`KeyAlreadyExists`），不认 `statusCode:"409"`
    // 那种内层码：正文是云商家自己写的文本，拿字符串抠 JSON 会跟着对方的序列化改动一起碎。
    if (body.includes("already exists") || body.includes("keyalreadyexists")) return "object_exists";
    // ⚠ 顺序有讲究：`NoSuchBucket` 那句正文里就带 "Bucket not found"，
    //   先判 `not found` 会把"桶还没建"报成"没有这个文件"（同 §22 那条坑：一格实话被另一格吃掉）
    if (body.includes("nosuchbucket") || body.includes("bucket not found")) return "bucket_missing";
    if (body.includes("not found") || body.includes("nosuchkey")) return "not_found";
    if (!hadSession) return "not_signed_in";
    // 写这一格的真读数我们只量到"第二次上传被 403 挡"，**正文原话没逐字抄回来**（§10.4），
    // 所以这里认三种线索而不是死比一句：认不出来一律归 `server`，宁可少说一句实话也不编一句。
    if (body.includes("row-level security") || body.includes("row level security") || body.includes("policies") || body.includes("violates")) return "policy_missing";
    if (body.includes("access denied") || body.includes("accessdenied")) return "not_owner";
    return "server";
  }
  // 同路径重复创建：㉕-A 那一格在**写之前**判，走到这一步说明对象已经在了＝目的达成，不是失败
  if (status === 409) {
    if (body.includes("already exists") || body.includes("duplicate")) return "object_exists";
    return "server";
  }
  if (status === 404) {
    // 2026-10-09 真云只读实测（文档 §22）：库里**没建 `cloud_books` 那张表**时 REST 回 404 `PGRST205`。
    // 这跟"某个对象不存在"是两格不同的实话——写成「云端没有这个文件」会让人以为是自己路径填错，
    // 而真正的原因是他还没在云端跑建表 SQL。
    if (body.includes("pgrst205") || body.includes("could not find the table")) return "table_missing";
    return "not_found";
  }
  if (status === 0) return "offline";
  return "server";
}

/**
 * 请求头的值**只许 ASCII**（`Headers` 规范）。用户在 key 那格粘进全角空格或中文时，
 * 浏览器在 `fetch` 里当场抛出——**什么都没发出去**，而旧读数是「连不上云端（网络或地址不通）」，
 * 那是假话：坏的是那一格，不是网络。（e2e 的 BC5 第一次把这一格撞出来。）
 */
export function sendable(cfg: CloudConfig): boolean {
  return !/[^\x20-\x7e]/.test(cfg.publishableKey ?? "");
}

export function assertSendable(cfg: CloudConfig): void {
  if (!sendable(cfg)) throw new CloudError("illegal_char", 0, "");
}

export interface CloudListRow {
  content_hash: string;
  title: string;
  author?: string | null;
  file_name?: string | null;
  file_format?: string | null;
  size_bytes?: number | null;
  storage_path: string;
  total_chars?: number | null;
  chapter_count?: number | null;
  status?: string | null;
  uploaded_at?: string | null;
  /**
   * 这一本是谁传的。**由云端盖章**（建表 SQL 里 `DEFAULT (auth.jwt() ->> 'sub')`，客户端填不进去，
   * 别人名下那一行填了会回 403——§26 量过），所以界面可以拿它分「我传的」与「别人传的」。
   * 认人只认这一列，不许退回去按书名认（㉜：同名两本分属两个人是合法状态）。
   */
  owner_id?: string | null;
}

/** 注入点：单测与假云台架换掉它，产品代码一律用默认值 */
export type CloudFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * 列云端书库那一张池子。**这里不写任何按人过滤的条件**——客户端自报的过滤条件是装饰，
 * 不是闸门（§10.9 S2：A 读到 1 行、B 读到 1 行、互相看不见）。
 *
 * 看见的是"谁的行"由**云那侧的策略**说，产品代码不猜：今天的 `select` 仍是 `owner ∪ admin`，
 * ㉚㉜ 要的那一版（全用户共用池子）在第 4 步的策略 SQL 落地之后才成立——那一发不改这里的任何代码，
 * 只是这里回的行从"我名下那几本"变成"全用户那几本"。所以界面上每本都带 `owner_id` 那个标签。
 */
/**
 * 读回来的正文必须是**一个 JSON 数组**。空正文（`""`）不是"没有数据"：真云无行时回的是 `[]`
 * （非空正文），"200 却一个字节都没有"是这一发没拿到东西。以前写成 `JSON.parse(text || "[]")`
 * 把这两件事合成一件，于是下游把"没拿到"读成"云上没有"——退仓那条链据此把从没执行的摘格
 * 记成"已送达"、那句"下次同步再说一遍"从此永不兑现（2026-10-15 审查 E2）。
 */
function parseArrayBody(text: string, status: number): unknown[] {
  if (!text.trim()) throw new CloudError("server", status, "云端回了空正文");
  let rows: unknown;
  try { rows = JSON.parse(text); } catch { throw new CloudError("server", status, text); }
  if (!Array.isArray(rows)) throw new CloudError("server", status, text);
  return rows;
}

export async function listCloudBooks(
  cfg: CloudConfig,
  session: CloudSession | null,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number } = {},
): Promise<CloudListRow[]> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);

  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  // 总超时只给这种短请求加；下载那一腿另走（长请求被总超时掐断是 api-client 那边已经付过的学费）
  const init: RequestInit = { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) };
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, "select=*&order=uploaded_at.desc&status=eq.ok"), init);
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  return parseArrayBody(text, res.status) as CloudListRow[];
}

/** 取一本的原文字节。**成功判据是字节数，不是"没报错"**（坑账 85：回 `error:null` 也可能什么都没拿到） */
export async function fetchCloudObject(
  cfg: CloudConfig,
  session: CloudSession | null,
  storagePath: string,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Blob> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  // 第二遍审查黄条：这是全层唯一没有超时闸的云请求——弱网半开连接会永久挂住
  // 「下载中」转圈。整本书字节量大，闸放宽到 120s（其他短请求是 15s），
  // 上游 signal 与内部超时合成（与 searchCloudVectors 同一套 any() 语义）。
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 120_000, signal } = deps;
  const effective = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await cloudFetch(objectUrl(baseUrl, storagePath), { headers: cloudHeaders(cfg, session), signal: effective });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  }
  const blob = await res.blob();
  if (blob.size === 0) throw new CloudError("server", res.status, "云端回了 0 字节");
  return blob;
}

/**
 * 落到本机时用的文件名。**格 3（2026-10-10）之后只有 `cloudFileFromDownload` 读它**——
 * 原先书架那侧"同名就别重复下载"那道闸也读这一只手（两处各写一遍会漂，漂了的症状是明明有这本还再下一遍），
 * 那道闸已摘：丁之后同名不再等于同一本。仍导出是因为单测直接钉它的兜底那三支。
 */
export function cloudObjectName(row: CloudListRow): string {
  return row.file_name?.trim() || row.storage_path.split("/").pop() || `${row.content_hash}.txt`;
}

/**
 * 云字节交给现有导入链的唯一一座桥：`parseFile()` 只碰 `file.arrayBuffer()` 与
 * `file.name`（`parsers/txt.ts:194`、`parsers/epub.ts:31`），所以包成 `File` 就够了。
 * 以后谁再加第二条入库入口，就必须先过这条桥——判据钉这一处。
 */
export function cloudFileFromDownload(row: CloudListRow, blob: Blob): File {
  return new File([blob], cloudObjectName(row), { type: row.file_format === "epub" ? "application/epub+zip" : "text/plain" });
}

/** 「检查」按钮那一发的读数：三条各报各的，不许合并成一句"云端没有书" */
export interface CloudProbe {
  reachable: boolean;
  signedIn: boolean;
  readable: boolean;
  rows: number;
  error?: CloudErrorKind;
}

export async function probeCloud(cfg: CloudConfig, session: CloudSession | null, deps: { cloudFetch?: CloudFetch } = {}): Promise<CloudProbe> {
  try {
    const rows = await listCloudBooks(cfg, session, deps);
    return { reachable: true, signedIn: !!session, readable: true, rows: rows.length };
  } catch (e) {
    const kind = e instanceof CloudError ? e.kind : "server";
    // offline 与 illegal_char 都**没有收到过云端的回话**：第一行要是仍然报"有回话"就成了假话
    const answered = kind !== "offline" && kind !== "illegal_char";
    return { reachable: answered, signedIn: !!session && kind !== "not_signed_in", readable: false, rows: 0, error: kind };
  }
}

/**
 * 「云那条腿**现在**通不通」——顶栏那格周期探测用的一发（2026-10-16 制作人拍：顶栏要把两条腿都算进来）。
 *
 * 为什么**不复用 `probeCloud`**：那只列**全目录**（`select=*&order=…`）还顺手带两读，用来判"通不通"太重，
 * 而这只探针是周期发的。这里只要一行、一列：`select=content_hash&limit=1`。
 * **实测**（他真云，`cloud_books` 有书）：一发往返 ≈ **2.2 KB**（其中 795 字节是 JWT）⇒ 3 分钟一发时
 * 一台设备每月几 MB，占免费档 egress（5 GB）的零头。
 *
 * 返回"通"或"错在哪一类"（错类就用 `classifyCloudResponse` 那套，与别处同一口径 ⇒ 面板上能照
 * `CLOUD_ERROR_TEXT` 说人话）。
 */
export async function pingCloud(
  cfg: CloudConfig,
  session: CloudSession | null,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number } = {},
): Promise<{ ok: true } | { ok: false; kind: CloudErrorKind }> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) return { ok: false, kind: "no_config" };
  try { assertSendable(cfg); } catch (e) { return { ok: false, kind: e instanceof CloudError ? e.kind : "server" }; }

  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 10_000 } = deps;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, "select=content_hash&limit=1"), {
      headers: cloudHeaders(cfg, session),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // 与 `listCloudBooks` 同一口径：抛出来就是"没收到过回话" ⇒ offline（不是 server）
    return { ok: false, kind: "offline" };
  }
  if (res.ok) return { ok: true };
  const text = await res.text().catch(() => "");
  return { ok: false, kind: classifyCloudResponse(res.status, text, !!session) };
}

// ─────────────────────────────────────────────────────────────────────────────
// 写腿（P2，口径 ㉔-A／㉕-A／㉖-A／㉗-A）。这五只手是**只有** `write.ts` 会调的原语：
// 编排（幂等、pending、配额）不放在这一层，免得"打公网的一层"里混进本机决策。
//
// 成功判据一律断言**载荷**，不写"没抛错就算成"（坑账 81／85：外部接口回 OK、
// 甚至回 `error:null`，都可能什么都没落到那一行）。
// ─────────────────────────────────────────────────────────────────────────────

/** 上传／删除这类要把整本字节搬出去的请求，不能用列目录那 15 秒的表——21 MB 在 3.3 MB/s 上就要 7 秒 */
export const CLOUD_WRITE_TIMEOUT_MS = 300_000;

/** 要往 `cloud_books` 写的那一行（字段名就是 §4.1 那张表的列名，不另造一套话） */
export interface CloudBookWriteRow {
  content_hash: string;
  title: string;
  author?: string | null;
  file_name: string;
  file_format: string;
  size_bytes: number;
  storage_path: string;
  total_chars?: number | null;
  chapter_count?: number | null;
  status?: string;
}

/** 只依赖 `fetch` 与 `AbortSignal.timeout` 的那点公共形状，测试里换成假云 */
interface WriteDeps {
  cloudFetch?: CloudFetch;
  timeoutMs?: number;
}

/**
 * 按 `content_hash` 问云端有没有这一本（㉕-A 的幂等问话）。
 *
 * RLS 只回自己的行，所以"有"＝**这个人**云上已经有这一本；别人传过同一本不算。
 * 表还没建／没登录这类红照原样抛（`table_missing` 那格是 §22 真云实测的形状）。
 */
export async function findCloudBookByHash(
  cfg: CloudConfig,
  session: CloudSession | null,
  contentHash: string,
  deps: WriteDeps = {},
): Promise<CloudListRow | null> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  // `status=eq.ok` 与 `listCloudBooks`（书架读的那一发）同口径：不问这一格的话，一行"下架"
  // 的云端行会让这一手回"已有"，写腿据此回「没重传」，而书架上看不见它——用户拿到一句
  // 「云端已有」却怎么都读不到那本（2026-10-15 审查 E4）
  const query = `select=*&content_hash=eq.${encodeURIComponent(contentHash)}&status=eq.ok&limit=1`;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, query), { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  const rows = parseArrayBody(text, res.status);
  if (rows.length === 0) return null;
  return rows[0] as CloudListRow;
}

/**
 * 传原文字节。**幂等靠 `content_hash` 当路径**（§4.2：`novels/<hash>.<ext>`），
 * 所以同路径第二次创建（409）不是失败而是"已经在那儿了"——返回值把这两格分开说。
 */
export async function putCloudObject(
  cfg: CloudConfig,
  session: CloudSession | null,
  storagePath: string,
  bytes: Uint8Array,
  deps: WriteDeps = {},
): Promise<"uploaded" | "already_there"> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = CLOUD_WRITE_TIMEOUT_MS } = deps;
  let res: Response;
  try {
    res = await cloudFetch(objectUrl(baseUrl, storagePath), {
      method: "POST",
      // 带 body 的请求才许写 Content-Type（§10.9：无 body 还带 JSON 头会 400 `Body cannot be empty`）；
      // 原文一律按**二进制**送，txt 也不当文本——一次字符转换就会把 epub 打死。
      headers: cloudHeaders(cfg, session, { "Content-Type": "application/octet-stream" }),
      body: bytes as unknown as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const kind = classifyCloudResponse(res.status, text, !!session);
    if (kind === "object_exists") return "already_there";
    throw new CloudError(kind, res.status, text);
  }
  // 载荷校一把：云端报回来的对象名要指到我们送上去的那个对象。认不出它给的是哪一格字段时**不强判**
  // （这一发的成功正文只在临时策略那一次跑过，没逐字段抄下来——宁可少判也不瞎判）。
  // 只比**末段**（`<hash>.<ext>`）：桶名前缀各家写法不同，而末段带着幂等锚，才是这一格要的东西。
  const keyField = /"(?:key|path|name)"\s*:\s*"([^"]+)"/i.exec(text)?.[1];
  const baseName = storagePath.split("/").pop() ?? storagePath;
  if (keyField && !keyField.includes(baseName)) {
    throw new CloudError("server", res.status, `云端回的对象与送上去的不是同一本：${keyField}`);
  }
  return "uploaded";
}

/**
 * 写／更新目录那一行。**按主键 `content_hash` 去重**（PostgREST 的 `on_conflict`＋
 * `resolution=merge-duplicates`），并把那一行**要回来**逐字段核对——
 * 「回了 200」与「那一行长在那儿」是两件事（坑 81）。
 */
export async function upsertCloudBook(
  cfg: CloudConfig,
  session: CloudSession | null,
  row: CloudBookWriteRow,
  deps: WriteDeps = {},
): Promise<CloudListRow> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  let res: Response;
  try {
    res = await cloudFetch(`${restUrl(baseUrl, CLOUD_TABLE_BOOKS, `on_conflict=${encodeURIComponent("content_hash")}`)}`, {
      method: "POST",
      headers: cloudHeaders(cfg, session, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation",
      }),
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  const rows = parseArrayBody(text, res.status) as CloudListRow[];
  const written = rows.find((r) => r.content_hash === row.content_hash);
  if (!written) throw new CloudError("server", res.status, `云端没把那一行还回来（写了 ${row.content_hash} 却说没有）：${text.slice(0, 200)}`);
  if (written.storage_path !== row.storage_path) {
    throw new CloudError("server", res.status, `云端那一行的对象路径与送上去的不一致：${written.storage_path}`);
  }
  return written;
}

/**
 * 云端这一个人已经占的原文字节（配额闸用）。表里**所有**状态都算——下架的书照样占存储。
 *
 * `unknownSize` 是「有几行的 `size_bytes` 是空的」（R2-5）：那一列可以缺（管理页／旧数据／
 * 手工插的行），把它当 0 算会让界面那句「已用 X/Y」偏小、闸门也拦不住——**算不准要说出来，
 * 不许静默报一个小数**。调用方据此在回执里点名。
 *
 * `maxKnownBytes` 是"已经记了大小的那些行里最大的一本"：闸门把每一行没记大小的行按它估
 * （2026-10-15 审查 E3——只报不说是不够的，闸门自己也得把这一份算进去）。
 */
export async function fetchCloudUsageBytes(
  cfg: CloudConfig,
  session: CloudSession | null,
  deps: WriteDeps = {},
): Promise<{ usedBytes: number; rows: number; unknownSize: number; maxKnownBytes: number }> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, "select=size_bytes"), { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  const list = parseArrayBody(text, res.status) as Array<{ size_bytes?: number | string | null }>;
  let usedBytes = 0;
  let unknownSize = 0;
  let maxKnownBytes = 0;
  for (const r of list) {
    const n = Number(r.size_bytes);
    if (r.size_bytes === null || r.size_bytes === undefined || !Number.isFinite(n)) unknownSize += 1;
    else {
      usedBytes += n;
      if (n > maxKnownBytes) maxKnownBytes = n;
    }
  }
  return { usedBytes, rows: list.length, unknownSize, maxKnownBytes };
}

// 2026-10-09 口径 ㉝：这里原来有**两支删除网络原语**（删桶里那一份原文、删目录那一行），
// 供 App 上那颗「从云端删除」用。云端那一池原文现在是全用户共用的（㉚），从 App 删它会把别人
// 书架上的一本一起打掉，所以那一族名字整个从产品代码里撤掉，只留在 `server/admin.html`（管理员那一档）。
// 有一条静态判据按源码扫着钉这件事：`src/cloud/__tests__/cloud-no-user-facing-delete.test.ts`
// （那条判据扫的是**含注释的源码**，所以这里只描述、不把那些名字再写一遍——写一遍就把自己判红了）。

// ── 小数据那张通用表 `public.cloud_data`（口径 ①／②／㉚／㉛；2026-10-09 第 5 步在他真云建好的那张）──

export const CLOUD_TABLE_DATA = "cloud_data";

/**
 * 云端那一列的 CHECK 只收这**五枚**。第 5 步 A7 在他真云量到：送一枚不在清单里的 kind，
 * REST 回 **400 `23514` `cloud_data_kind_in`**——所以这一列不能靠调用方随手填字符串。
 *
 * ⚠ 2026-10-15 制作人拍「乙」＝**口味不上云** ⇒ 原来那第六枚 `preferences` 从这里、从 `cloud-schema.sql`
 * 的 CHECK、从管理页那份名单上一起撤了（那五类都按书走，`key` 一律＝那本书的 `content_hash`）。
 * 建库脚本对**老库**是先删掉可能存在的 `preferences` 行再收紧 CHECK，见那份脚本 §3 的注释。
 */
export const CLOUD_DATA_KINDS = ["progress", "notes", "summaries", "maps", "graphs"] as const;
export type CloudDataKind = (typeof CLOUD_DATA_KINDS)[number];
// 形状与下面四枚对齐（`as const satisfies`）：戴 `: CloudDataKind` 那顶帽子会把类型放宽成**五枚全集**，
// 于是"从这枚常量上取一个更窄的联合"（`unsent.ts` 的 `UnsentKind`）会悄悄变成"五类都收"，
// 而 `CLOUD_DATA_KINDS` 那张 Record／switch 的穷尽性也跟着失效。
export const CLOUD_PROGRESS_KIND = "progress" as const satisfies CloudDataKind;
/**
 * 二期那两类（制作人 2026-10-09 深夜拍「一格装这本书的这一类整叠」，文档 §34／§43.5）。
 *
 * 写成字面量再 `satisfies`，而不是直接戴 `: CloudDataKind` 那顶帽子：帽子会把类型放宽成**五枚全集**，
 * 于是 `CloudCellKind` 跟着变成"五类都收"，编译期那道"这一层只管两类"的闸（`CLOUD_CELL_LABEL` 那个 Record）当场失效
 * ——这是 typecheck 真抓到的一格，不是猜的。
 */
export const CLOUD_NOTES_KIND = "notes" as const satisfies CloudDataKind;
export const CLOUD_SUMMARIES_KIND = "summaries" as const satisfies CloudDataKind;
/**
 * 三期那两类（制作人 2026-10-10 深夜拍「甲」）。形状与二期**不同**：那一叠是**一个对象**（整本书一张地图／
 * 一张图谱），不是一叠可并的条目 ⇒ 一格装这一叠，冲突按**整叠换**，换掉那份在本机留一手并界面喊出来。
 * 编排住在 `src/cloud/stack.ts`，不混进 `cell.ts`（那一层的每条规矩都建立在"条目有各自的戳"之上）。
 */
export const CLOUD_MAPS_KIND = "maps" as const satisfies CloudDataKind;
export const CLOUD_GRAPHS_KIND = "graphs" as const satisfies CloudDataKind;

/** 那一行的全部列。名字照表上的列名，不另造一套话（表里没有 `id`：主键是 `(owner_id, kind, key)`） */
export interface CloudDataRow {
  kind: string;
  key: string;
  json: unknown;
  /** 由云端按登录者盖章（`DEFAULT (auth.jwt() ->> 'sub')`）；客户端送什么都盖不掉——A6 量过 */
  owner_id?: string | null;
  /** **设备那一把**（㉛）：客户端填，本机时刻 */
  updated_at?: string | null;
  /** **云端那一把**（②）：触发器每次写盖一次，读得到、写不动 */
  arrived_at?: string | null;
  deleted?: boolean;
}

/**
 * 写／更新那一行。**送出去的正文是自己拼的那几列**（`kind/key/json/updated_at`，加可选的 `deleted`），
 * 不是把调用方那个对象原样 `JSON.stringify` 出去——这样"客户端不许自填 `arrived_at`"（②）
 * 就不是靠调用方自觉，而是这一只手压根不送那一列。判据钉的是假云**收到的那一发**。
 */
export async function upsertCloudData(
  cfg: CloudConfig,
  session: CloudSession | null,
  row: CloudDataRow,
  deps: WriteDeps = {},
): Promise<CloudDataRow> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  const body: Record<string, unknown> = {
    kind: row.kind,
    key: row.key,
    json: row.json,
    updated_at: row.updated_at ?? new Date().toISOString(),
  };
  if (row.deleted !== undefined && row.deleted !== null) body.deleted = row.deleted;

  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_DATA, `on_conflict=${encodeURIComponent("owner_id,kind,key")}`), {
      method: "POST",
      headers: cloudHeaders(cfg, session, { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyDataResponse(res.status, text, true), res.status, text);
  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  const written = Array.isArray(rows) ? (rows as CloudDataRow[]).find((r) => r.kind === row.kind && r.key === row.key) : undefined;
  // 「回了 200」与「那一行长在那儿」是两件事（坑 81／85：载荷为空也算没成）
  if (!written) throw new CloudError("server", res.status, `云端没把那一行还回来（写了 ${row.kind}/${row.key} 却说没有）：${text.slice(0, 200)}`);
  return written;
}

/**
 * 笔记／摘要整叠的**原子合并**：`POST /rest/v1/rpc/merge_cloud_cell`。
 *
 * 云端在一条 `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` 里把本机这一叠与云上当前那叠
 * 按 id＋updatedAt 合并，返回合并后的整叠。这里是 B 口径（制作人 2026-10-21 拍）：
 * 函数不存在就明确报 `rpc_missing`，**不退回**旧的读-合并-写——那条退路会把丢条目的窗口
 * 悄悄留下，而界面上看起来一切正常。参数名与建库脚本 §5b 的函数签名逐字对应。
 */
export async function mergeCloudCell(
  cfg: CloudConfig,
  session: CloudSession | null,
  row: { kind: CloudDataKind; key: string; json: unknown; updated_at?: string | null },
  deps: WriteDeps = {},
): Promise<unknown> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;

  let res: Response;
  try {
    res = await cloudFetch(`${baseUrl}/rest/v1/rpc/merge_cloud_cell`, {
      method: "POST",
      headers: cloudHeaders(cfg, session, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        p_kind: row.kind,
        p_key: row.key,
        p_json: row.json,
        p_updated_at: row.updated_at ?? new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    if (isMissingMergeRpc(res.status, text)) {
      throw new CloudError("rpc_missing", res.status, text);
    }
    throw new CloudError(classifyDataResponse(res.status, text, true), res.status, text);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "null");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudError("server", res.status, `云端合并函数没回那一叠：${text.slice(0, 200)}`);
  }
  return parsed;
}

/** PostgREST 找不到函数时回 404 + `PGRST202`；正文里的函数名再兜一道 */
function isMissingMergeRpc(status: number, text: string, fnName = "merge_cloud_cell"): boolean {
  if (status !== 404) return false;
  const body = (text ?? "").toLowerCase();
  return body.includes("pgrst202") || body.includes("could not find the function") || body.includes(fnName);
}

/** `put_cloud_cell_if_newer` 的返回：won=false 时 json/updated_at 是云端当前赢家，客户端不能假装写成功 */
export interface CasWriteResult {
  won: boolean;
  json: unknown;
  updated_at: string | null;
  arrived_at: string | null;
  deleted: boolean;
}

/**
 * 进度／地图／图谱的服务端原子“比较后写”（建库脚本 §5c）。
 * 只有设备时刻更新的那一发能覆盖；迟到旧写在数据库里被拒，返回当前赢家。
 * 缺函数按 B 口径硬失败（`rpc_missing`），不退回盲 upsert。
 */
export async function writeCloudCellIfNewer(
  cfg: CloudConfig,
  session: CloudSession | null,
  row: { kind: CloudDataKind; key: string; json: unknown; updated_at?: string | null; deleted?: boolean | null },
  deps: WriteDeps = {},
): Promise<CasWriteResult> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;

  const body: Record<string, unknown> = {
    p_kind: row.kind,
    p_key: row.key,
    p_json: row.json,
    p_updated_at: row.updated_at ?? new Date().toISOString(),
  };
  if (row.deleted !== undefined) body.p_deleted = row.deleted;

  let res: Response;
  try {
    res = await cloudFetch(`${baseUrl}/rest/v1/rpc/put_cloud_cell_if_newer`, {
      method: "POST",
      headers: cloudHeaders(cfg, session, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    if (isMissingMergeRpc(res.status, text, "put_cloud_cell_if_newer")) {
      throw new CloudError("rpc_missing", res.status, text);
    }
    throw new CloudError(classifyDataResponse(res.status, text, true), res.status, text);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "null");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudError("server", res.status, `云端 CAS 函数没回最终行：${text.slice(0, 200)}`);
  }
  const out = parsed as Partial<CasWriteResult>;
  if (typeof out.won !== "boolean" || !out.json || typeof out.json !== "object") {
    throw new CloudError("server", res.status, `云端 CAS 函数回的形状不认识：${text.slice(0, 200)}`);
  }
  return {
    won: out.won,
    json: out.json,
    updated_at: typeof out.updated_at === "string" ? out.updated_at : null,
    arrived_at: typeof out.arrived_at === "string" ? out.arrived_at : null,
    deleted: out.deleted === true,
  };
}

/**
 * 列这一类的所有行（**客户端侧再钉一道 owner 过滤**——㉚：六类是每人一格）。
 *
 * RLS 在云那侧已经是 `owner ∪ admin`，普通会话天然只见自己；但 **admin 会话 RLS 放行全量**
 * （对抗复审 C15 实锤）：pull 三只手只按 contentHash 认书、无 owner 检查 ⇒ admin 本机有同指纹
 * 的书时，别人的进度/笔记会被 LWW 合进 admin 本机。这层查询过滤把"看见什么"从策略手里
 * 收回到调用方手里：**这一只手永远只回登录者自己的行**，admin 要看全量走 `fetchAdminInventory`
 * （那只手就是要看全量的，两不相干）。副作用＝同账号切换身份竞态（B9 实锤）的杀伤力同格堵死。
 */
export async function listCloudData(
  cfg: CloudConfig,
  session: CloudSession | null,
  kind: CloudDataKind,
  deps: WriteDeps & { includeDeleted?: boolean } = {},
): Promise<CloudDataRow[]> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  if (!session.userSub) throw new CloudError("server", 0, "会话里没有 userSub——旧会话记录，重新登录一次");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000, includeDeleted = false } = deps;
  const query = `select=*&kind=eq.${encodeURIComponent(kind)}&owner_id=eq.${encodeURIComponent(session.userSub)}${includeDeleted ? "" : "&deleted=is.false"}&order=updated_at.desc`;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_DATA, query), { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyDataResponse(res.status, text, true), res.status, text);
  return parseArrayBody(text, res.status) as CloudDataRow[];
}

/**
 * 删掉**自己名下**某一类的若干格（口径 ㊀-C，制作人 2026-10-12 深夜拍「比对取代送达」）。
 *
 * 一格＝一本一类（`cloud_data` 主键 `(owner_id,kind,key)`，按书的五类 `key` 就是那本书的字节指纹，
 * `server/cloud-schema.sql:93-103`）⇒ 这一发正好等于"把这一本在这一类上的那一格摘掉"。
 * 策略层本来就允许本人删自己那格（`cloud-schema.sql:128-130`），**池子那两份不在这只手的射程里**（㉝／㊀-D）。
 *
 * 这是整个云端层唯一会发 `DELETE` 的一只手：URL 只由 `restUrl(baseUrl, CLOUD_TABLE_DATA, …)` 拼，
 * 静态判据（`__tests__/cloud-no-user-facing-delete.test.ts`）就按"这一族里除了这一只谁都不许有 DELETE，
 * 且这一只不许指向 `cloud_books`／`/storage/v1`"扫。
 *
 * `Prefer: return=representation` 把被删的行要回来：真云上"删别人那格"回的是 `200 []`（0 行，10-09 傍晚量过），
 * 所以 2xx 不等于删动了——落没落住由调用方数拿回来的行（坑 81／217）。
 * @returns 云端**回出来的**那些行（= 确实被删掉的自己那几格）
 */
export async function dropCloudCells(
  cfg: CloudConfig,
  session: CloudSession | null,
  kind: CloudDataKind,
  keys: string[],
  deps: WriteDeps = {},
): Promise<CloudDataRow[]> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  if (!session.userSub) throw new CloudError("server", 0, "会话里没有 userSub——旧会话记录，重新登录一次");
  if (keys.length === 0) return [];
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  const deleted: CloudDataRow[] = [];
  // 键是 64 字符的指纹，一次全塞进查询串会顶到网关上限；20 枚一组＝退仓那一趟最多两发。
  // **owner 过滤与 listCloudData 同一道**（对抗复审 C15 实锤）：admin 的 delete 策略全放行，
  // 没 owner 过滤时 admin 退仓自己的书会把全站同指纹的**别人的格**一并删掉。
  for (let i = 0; i < keys.length; i += 20) {
    const chunk = keys.slice(i, i + 20);
    const query = `kind=eq.${encodeURIComponent(kind)}&owner_id=eq.${encodeURIComponent(session.userSub)}&key=in.(${chunk.map((k) => encodeURIComponent(k)).join(",")})`;
    let res: Response;
    try {
      res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_DATA, query), {
        method: "DELETE",
        headers: cloudHeaders(cfg, session, { Prefer: "return=representation" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new CloudError(classifyDataResponse(res.status, text, true), res.status, text);
    deleted.push(...(parseArrayBody(text, res.status) as CloudDataRow[]));
  }
  return deleted;
}

/**
 * 那张表的红要说准是**哪张表**：`classifyCloudResponse` 那几句原话引的是 `cloud_books`，
 * 拿它去报 `cloud_data` 的缺表会把人支去建书那张表。所以只在这一双手里换帽子，判定本身还是原来那套。
 */
function classifyDataResponse(status: number, text: string, hadSession: boolean): CloudErrorKind {
  const body = (text ?? "").toLowerCase();
  if (body.includes("cloud_data_kind_in") || body.includes("23514")) return "bad_kind";
  const base = classifyCloudResponse(status, text, hadSession);
  if (base === "table_missing") return "data_table_missing";
  if (base === "grant_missing") return "data_grant_missing";
  return base;
}

// ══════════════════════════════════════════════════════════════════════
// 云端管理页那一档（口径：书共享、向量共享、其他一切都不是；删除权只归 admin）。
//
// 这三只手是产品代码里**仅有的**会指向 `cloud_books`／`/storage/v1` 的 DELETE——
// 静态判据（`__tests__/cloud-no-user-facing-delete.test.ts`）的允许清单按函数名点名
// `adminDeleteCloudBook`，别处再长出 DELETE 当场红。普通用户的每一条路径
// （导入/取回/退仓/摘格）都走不到这一段。
// ══════════════════════════════════════════════════════════════════════

/**
 * 这把会话是不是管理员——**读自己会话里的 JWT，不发任何请求**。
 *
 * 为什么不用「全量行数 vs 自己行数」那一类网络判定：设置页一挂载就多发读，
 * 而 e2e 的契约是「每发请求都有账」（BC3 等：点一次扫描恰好一发 cloud_books）；
 * 管理探测挤进普通用户的路径会把这些账全部打歪。JWT 里的 `app_metadata.role`
 * 正是云那侧行级安全认的那一格（建库 SQL 注释原文：角色只读 JWT 的 app_metadata），
 * 本地解 payload 与云端判策略看到的是同一句话——同一把章，不用再问一遍。
 * 章是盖章之后**重新登录**才进令牌的（CLOUD-SETUP 那句），所以这里不存在"改完立刻生效"的假象。
 */
export function sessionIsAdmin(session: CloudSession | null): boolean {
  if (!session?.accessToken) return false;
  const parts = session.accessToken.split(".");
  if (parts.length !== 3) return false;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = decodeURIComponent(
      atob(base64)
        .split("")
        .map((c) => `%${`00${c.charCodeAt(0).toString(16)}`.slice(-2)}`)
        .join(""),
    );
    const payload = JSON.parse(json) as { app_metadata?: { role?: string } };
    return payload.app_metadata?.role === "admin";
  } catch {
    return false;
  }
}

export interface AdminInventory {
  /** `cloud_books` 全量行数（admin 视角）——RLS 下非 admin 这条数就是自己那几本 */
  bookRows: CloudListRow[];
  /** `cloud_data` 全量行按 `owner_id` 分组计数（admin 视角；非 admin 只有自己一组） */
  dataByOwner: { ownerId: string; rows: number }[];
  dataRowsTotal: number;
}

/**
 * admin 探测＋盘点一并做：全量读 `cloud_books` 与 `cloud_data`，RLS 替我们把住关——
 * 非 admin 会话这两发只回自己名下的行，所以「bookRows 里非自己 owner 的行存在」
 * ＝「这把会话是 admin」。界面据此决定显不显示管理块，**不另发一发专门的探测**。
 */
export async function fetchAdminInventory(
  cfg: CloudConfig,
  session: CloudSession | null,
  deps: WriteDeps = {},
): Promise<AdminInventory> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;

  const get = async (table: string, query: string, classify: (status: number, bodyText: string, hadSession: boolean) => CloudErrorKind): Promise<unknown[]> => {
    let res: Response;
    try {
      res = await cloudFetch(restUrl(baseUrl, table, query), { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new CloudError(classify(res.status, text, true), res.status, text);
    return parseArrayBody(text, res.status);
  };

  const bookRows = (await get(CLOUD_TABLE_BOOKS, "select=*&order=uploaded_at.desc&status=eq.ok", classifyCloudResponse)) as CloudListRow[];
  const dataRows = (await get(CLOUD_TABLE_DATA, "select=owner_id&order=owner_id.asc", classifyDataResponse)) as { owner_id?: string | null }[];
  const counts = new Map<string, number>();
  for (const r of dataRows) {
    const owner = r.owner_id ?? "?";
    counts.set(owner, (counts.get(owner) ?? 0) + 1);
  }
  return {
    bookRows,
    dataByOwner: [...counts.entries()].map(([ownerId, rows]) => ({ ownerId, rows })).sort((a, b) => b.rows - a.rows),
    dataRowsTotal: dataRows.length,
  };
}

/**
 * admin 删一本共享书：桶里那份原文（先）＋`cloud_books` 那一行（后）。
 *
 * 顺序照 `server/admin.html` 的先例（先对象后行）：行先删了、对象删失败的话，
 * 那份原文就成了没有目录行的孤儿，界面上再也指认不到它。
 * 两发都带 `Prefer: return=representation`／数回行的判据（2xx 不等于删动了，坑 81/217）：
 * 行那一发回 0 行＝策略没放行（多半不是 admin 会话），照实报，不把「没删动」说成「删了」。
 * @returns 实际删掉的目录行数（0＝没删动）
 */
export async function adminDeleteCloudBook(
  cfg: CloudConfig,
  session: CloudSession | null,
  row: Pick<CloudListRow, "content_hash" | "storage_path">,
  deps: WriteDeps = {},
): Promise<{ objectDeleted: boolean; rowDeleted: number; vectorsDeleted: number }> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  if (!session?.accessToken) throw new CloudError("not_signed_in", 0, "");
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;

  // ① 桶里那份原文。云商家 storage 的删除回 200 `{message:"..."}`（非数组），拿到 2xx 即算删动——
  //   它没有"0 行"的歧义形；404（对象本来不在）也按"已不在"处理，不报错。
  //   策略拒（403/405＝这把会话不是 admin）不算 throw：记 false 让 ② 的行数把「没删动」说全，
  //   但**别的红照样抛**（offline／server 是真故障，吞了就是假话）。
  let objectDeleted = false;
  try {
    const res = await cloudFetch(objectUrl(baseUrl, row.storage_path), {
      method: "DELETE",
      headers: cloudHeaders(cfg, session),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) objectDeleted = true;
    else if (res.status !== 404) {
      const text = await res.text().catch(() => "");
      const kind = classifyCloudResponse(res.status, text, true);
      const denied = res.status === 403 || res.status === 405 || kind === "not_owner" || kind === "policy_missing";
      if (!denied) throw new CloudError(kind, res.status, text);
    }
  } catch (e) {
    if (e instanceof CloudError) throw e;
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }

  // ② 目录那一行。回 representation 数行：0 行＝RLS 没放行（不是 admin），照实报。
  const query = `content_hash=eq.${encodeURIComponent(row.content_hash)}`;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, query), {
      method: "DELETE",
      headers: cloudHeaders(cfg, session, { Prefer: "return=representation" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, true), res.status, text);
  const rows = parseArrayBody(text, res.status);

  // ③ 这本书的云端向量（组合审查 C17 立的那格）：书没了向量还在＝占着共享池存储的孤儿
  //   （每本可几十 MB，比正文还占）。原书删掉后检索入口（本机先有书才查）永远到不了它，
  //   留着纯属死数据。admin 的 delete 策略放行；数回行与 ② 同判据。
  //   **每引擎一张表（乙方案）**：五张各删一发——书没了五只引擎的向量都是孤儿。
  //   全部量到才算删干净：任何一张没量到（红/断）都如实回 -1，不假装清完。
  let vectorsDeleted = 0;
  try {
    const vq = `novel_hash=eq.${encodeURIComponent(row.content_hash)}`;
    for (const tbl of ["cloud_rag_vectors_bge", "cloud_rag_vectors_gte", "cloud_rag_vectors_e5", "cloud_rag_vectors_minilm", "cloud_rag_vectors_para"]) {
      const vres: Response = await cloudFetch(restUrl(baseUrl, tbl, vq), {
        method: "DELETE",
        headers: cloudHeaders(cfg, session, { Prefer: "return=representation" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!vres.ok) {
        // 向量腿的红不顶掉删书本身：书已经删了，向量没删成照实带回去让界面说。
        // 注意 -1 也盖住"删到一半断网"的形状（前几张已删的行数不谎报成删干净，也不细报删了几张）。
        return { objectDeleted, rowDeleted: rows.length, vectorsDeleted: -1 };
      }
      const vtext = await vres.text().catch(() => "");
      vectorsDeleted += parseArrayBody(vtext, vres.status).length;
    }
    return { objectDeleted, rowDeleted: rows.length, vectorsDeleted };
  } catch {
    return { objectDeleted, rowDeleted: rows.length, vectorsDeleted: -1 }; // -1＝"没量到"（offline 等），界面照实说，不假装删干净
  }
}
