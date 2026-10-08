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
  | "server"
  | "offline";

export const CLOUD_ERROR_TEXT: Record<CloudErrorKind, string> = {
  no_config: "还没填云端地址与 key",
  key_bad: "地址或 key 不对（云端回：Invalid API key）",
  not_signed_in: "云端还没登录，或登录已过期",
  not_owner: "那不是你的文件（云端拒绝了这次访问）",
  not_found: "云端没有这个文件",
  table_missing: "云端书库那张表还没建（云端说找不到 cloud_books）——先在那朵云的数据库里跑一次建表 SQL",
  grant_missing: "云端没给这个登录角色授权（表在，但登录的人读不到它）——在那朵云的数据库里跑一次：grant usage on schema public to authenticated; 与 grant select, insert, update, delete on public.cloud_books to authenticated;（云端自己那句提示让你授权 anon，照做会把表对全世界打开）",
  bucket_missing: "云端那只装原文的桶还没建（云端说找不到 library）——先在那朵云的存储里建一只私有桶叫 library",
  policy_missing: "云端不许这次写入（表或桶的行级安全策略还没配）——建库那份 SQL 里的四条策略要一起跑，少一条 for update 第二次写就被挡",
  object_exists: "云端已经有这一份原文了（路径同一个）",
  bad_credentials: "邮箱或密码不对（云端账号由管理员在控制台创建，应用里没有注册入口）",
  illegal_char: "那一格里有浏览器发不出去的字符：地址与 key 只能用半角 ASCII，中文与全角空格不行",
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
}

/** 注入点：单测与假云台架换掉它，产品代码一律用默认值 */
export type CloudFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * 列"我的云端书库"。RLS 只回自己的行，所以这里**不写任何按人过滤的条件**——
 * 客户端自报的过滤条件是装饰，不是闸门（§10.9 S2：A 读到 1 行、B 读到 1 行、互相看不见）。
 */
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

  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  if (!Array.isArray(rows)) throw new CloudError("server", res.status, text);
  return rows as CloudListRow[];
}

/** 取一本的原文字节。**成功判据是字节数，不是"没报错"**（坑账 85：回 `error:null` 也可能什么都没拿到） */
export async function fetchCloudObject(
  cfg: CloudConfig,
  session: CloudSession | null,
  storagePath: string,
  deps: { cloudFetch?: CloudFetch } = {},
): Promise<Blob> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch } = deps;
  let res: Response;
  try {
    res = await cloudFetch(objectUrl(baseUrl, storagePath), { headers: cloudHeaders(cfg, session) });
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
 * 落到本机时用的文件名。**唯一出处**：`cloudFileFromDownload` 与书架那侧的"同名就别重复下载"
 * 读的是这同一只手，两处各写一遍就会漂（漂了的症状是明明有这本，还再下一遍）。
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
  const query = `select=*&content_hash=eq.${encodeURIComponent(contentHash)}&limit=1`;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, query), { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError(classifyCloudResponse(res.status, text, !!session), res.status, text);
  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  if (!Array.isArray(rows) || rows.length === 0) return null;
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
  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  const written = Array.isArray(rows) ? (rows as CloudListRow[]).find((r) => r.content_hash === row.content_hash) : undefined;
  if (!written) throw new CloudError("server", res.status, `云端没把那一行还回来（写了 ${row.content_hash} 却说没有）：${text.slice(0, 200)}`);
  if (written.storage_path !== row.storage_path) {
    throw new CloudError("server", res.status, `云端那一行的对象路径与送上去的不一致：${written.storage_path}`);
  }
  return written;
}

/** 云端这一个人已经占的原文字节（配额闸用）。表里**所有**状态都算——下架的书照样占存储 */
export async function fetchCloudUsageBytes(
  cfg: CloudConfig,
  session: CloudSession | null,
  deps: WriteDeps = {},
): Promise<{ usedBytes: number; rows: number }> {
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
  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    throw new CloudError("server", res.status, text);
  }
  if (!Array.isArray(rows)) throw new CloudError("server", res.status, text);
  const list = rows as Array<{ size_bytes?: number | string | null }>;
  return { usedBytes: list.reduce((sum, r) => sum + (Number(r.size_bytes) || 0), 0), rows: list.length };
}

/** 先删对象再删行（§7 那句"两种失败代价不对称"）。对象已经不在了＝目的达成，要如实带回来 */
export async function deleteCloudObject(
  cfg: CloudConfig,
  session: CloudSession | null,
  storagePath: string,
  deps: WriteDeps = {},
): Promise<"deleted" | "already_gone"> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 60_000 } = deps;
  let res: Response;
  try {
    res = await cloudFetch(objectUrl(baseUrl, storagePath), {
      method: "DELETE",
      headers: cloudHeaders(cfg, session),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (res.ok) return "deleted";
  const kind = classifyCloudResponse(res.status, text, !!session);
  if (kind === "not_found") return "already_gone";
  throw new CloudError(kind, res.status, text);
}

/** 删目录那一行。云端把删掉的行还回来；还回来是空的＝那行本来就不在 */
export async function deleteCloudBookRow(
  cfg: CloudConfig,
  session: CloudSession | null,
  contentHash: string,
  deps: WriteDeps = {},
): Promise<"deleted" | "already_gone"> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000 } = deps;
  let res: Response;
  try {
    res = await cloudFetch(restUrl(baseUrl, CLOUD_TABLE_BOOKS, `content_hash=eq.${encodeURIComponent(contentHash)}`), {
      method: "DELETE",
      headers: cloudHeaders(cfg, session, { Prefer: "return=representation" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const kind = classifyCloudResponse(res.status, text, !!session);
    if (kind === "not_found") return "already_gone";
    throw new CloudError(kind, res.status, text);
  }
  let rows: unknown;
  try {
    rows = JSON.parse(text || "[]");
  } catch {
    return "already_gone";
  }
  const gone = Array.isArray(rows) ? rows.filter((r) => (r as CloudListRow)?.content_hash === contentHash).length > 0 : false;
  return gone ? "deleted" : "already_gone";
}
