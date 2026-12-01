/**
 * 假云（**只有测试引它，产品代码一行都不碰**）。
 *
 * 为什么不打真公网：云是可选功能，判据不许拿外网抖动画红（方案 §12 末）。
 * 为什么走 `fetchImpl` 注入而不是起一只端口：假 AI 厂商那套也是拦地址
 * （`e2e/fixtures/vendor.ts` 把 baseUrl 指到本页源的一条路径），
 * Playwright 那侧用 `page.route` 拦同一批路径后缀，两侧共用这一份判定，
 * 免得"假云的行为"在单测和浏览器层各写一遍、各错一遍。
 *
 * 每一发的状态码与错误正文都照 10-08 深夜与 10-09 凌晨在真云上打回来的原文形状写
 * （`docs/云端书库方案.md` §10.9 与 §22）：无会话读表 401 `permission denied`、
 * 无会话读文件 400 `AccessDenied`、key 错 401 `Invalid API key`、没表 404 `PGRST205`、
 * 没桶 400 `NoSuchBucket`、没书 200 `[]`。**形状不对，判据就会绿在该改的那一侧。**
 * 少数形状一直没实测到，2026-10-09 拿制作人的云＋真账号补齐了两形（文档 §26）：
 * 同路径第二次上传回的是 **HTTP 400、409 只写在正文里**（旧形状写成 409，判据就绿在了该改的那一侧）；
 * 写行被策略挡回 **403 `new row violates row-level security policy`**，与下面那句原话逐字一致。
 * 仍然没实测到的只剩一格：**别人那枚账号读我的对象**回什么（手边只有一枚账号），
 * 所以下面「无会话读文件」那一形照 10-08 的读数写着 `AccessDenied`——同一天量到同一路径**带 apikey 不带会话**
 * 回的是 400 `NoSuchKey`，但产品那一发前面有 `getLiveSession` 挡着，走不到这一格，改它要单独定（§26）。
 */

import type { CloudFetch } from "./client";

export interface FakeBook {
  content_hash: string;
  title: string;
  author?: string | null;
  file_name: string;
  file_format: "txt" | "epub";
  storage_path: string;
  body: string;
  chapter_count?: number;
  total_chars?: number;
  status?: string;
  uploaded_at?: string;
  /**
   * 覆盖这一行的 `size_bytes`（默认按 `body` 的真实字节数算）。
   * 配额闸那一格要的是"云上已经用了 790 MB"，而台架里塞 790 MB 正文会把测试打死——
   * 用量是从**表里那一列**加出来的，所以只能伪造那一列，不能伪造 body。
   */
  size_bytes?: number;
  /**
   * 这一本是谁传的。**真云上这一列由云端盖章**（`DEFAULT (auth.jwt() ->> 'sub')`），
   * 客户端填不进去；假云在写入那一发同样按登录者的 `sub` 盖，预置的行则按调用方给的算。
   * 界面上的「我传的／别人传的」读的就是这一列（口径 ㉚㉜）。
   */
  owner_id?: string | null;
}

export interface FakeAccount {
  email: string;
  password: string;
  sub: string;
  /** 管理员账号：`app_metadata.role = 'admin'` 的替身——真云上由控制台 SQL 设置 */
  admin?: boolean;
}

export interface FakeCloudOptions {
  key?: string;
  accounts?: FakeAccount[];
  books?: FakeBook[];
  /** access token 有效秒数，默认 3600；测续期要设短 */
  expiresIn?: number;
  /**
   * 列目录那一发改回**真云实测**的那一发 404（`PGRST205`：库里还没建 `cloud_books` 那张表）。
   * 2026-10-09 拿制作人的云只读跑出来的形状，原文抄在 `docs/云端书库方案.md` §22。
   */
  tableMissing?: boolean;
  /**
   * 列目录那一发改回**真云实测**的那一发 401（`42501 permission denied for table cloud_books`）：
   * 表在，但登录角色没被授权。2026-10-09 建完表之后在他云上量到的，原文在 `docs/云端书库方案.md` §25.2。
   */
  grantDenied?: boolean;
  /** 存储那一侧回 400 `NoSuchBucket`（真云实测：桶没建时 HTTP 是 400，正文写着 Bucket not found） */
  bucketMissing?: boolean;
  /** 一切写入（传对象／写行／删）都回 403：模拟"表和桶都建了，四条策略没配全" */
  writeForbidden?: boolean;
  /** 上传那一发先挂这么久再回：判据「上架不等云端」要的是**真挂住**，不是抛错 */
  uploadDelayMs?: number;
  /** 让上传这一发按给定状态码回（不给＝200 成功）：测「云端挂了本机导入照样成」那一格 */
  uploadFails?: { status: number; body?: unknown };
  /** 让"写目录那一行"失败：原文已经在云上了，只有那一行没落住 */
  rowWriteFails?: { status: number; body?: unknown };
  /** `cloud_data` 那张表还没建：回第 5 步同形的 404 `PGRST205`，正文里点的是 `cloud_data` */
  dataTableMissing?: boolean;
  /** 表在但角色没被授权：401 `42501 permission denied for table cloud_data` */
  dataGrantDenied?: boolean;
  /** 四条策略没配：写那一行回 403 `42501 ... for table "cloud_data"`（A6 冒名那一发的形状） */
  dataWriteForbidden?: boolean;
  /** 回 200 但正文是空数组＝那一行根本没落住（坑 85 那一形） */
  dataWriteEmpty?: boolean;
  /**
   * 摘格那一发回 `200 []` 而**行还留着**（㊀-C 判"落没落住"那条的靶子）。
   * 真云上这一形不是编的：跨账号删那一格回的就是 `200 []`（10-09 傍晚量到），而策略半配／触发器
   * 挡道时"2xx 但 0 行"是同一副面孔。没有这一枚旋钮，`asked > dropped` 那一句就只靠自觉（坑 175）。
   */
  dataDeleteEmpty?: boolean;
  /** 模拟老库还没跑 §5b：`merge_cloud_cell` 回 404 `PGRST202`（B 口径下调用方必须明确失败） */
  mergeRpcMissing?: boolean;
  /** 模拟老库还没跑 §5c：`put_cloud_cell_if_newer` 回 404 `PGRST202` */
  casRpcMissing?: boolean;
}

export interface FakeCloudCall {
  url: string;
  method: string;
  hasSession: boolean;
  path: string;
  /** 请求头（判据钉 Prefer 等形状用） */
  headers: Record<string, string>;
  /** 请求正文字面（判据钉 RPC 载荷等形状用）；无 body 的请求是 undefined */
  body?: string;
}

export interface FakeCloud {
  /** 假地址：调用方把它填进 `CloudConfig.baseUrl`（里面没有任何真云域名） */
  baseUrl: string;
  key: string;
  fetchImpl: CloudFetch;
  calls: FakeCloudCall[];
  /** 换掉它就能伪造"云那侧的书变了"（对象存储跟着一起换，否则列目录能看见却下载不到） */
  setBooks: (books: FakeBook[]) => void;
  expireTokens: () => void;
  /** 跑到一半改注入条件用（例如"第一次上传失败、补发时成功"） */
  setOptions: (patch: Partial<FakeCloudOptions>) => void;
  /** 桶里那个对象现在装的是哪些字节（写腿的"传上去的就是用户那份原文"要逐字节比） */
  storedObjectBytes: (storagePath: string) => Uint8Array | null;
  /** 六类那张表现在有哪些行（**重列**才算落住，坑 86／87） */
  dataRows: () => FakeDataRow[];
  /** 台架直接往云上摆一行（绕开网络那一发，用来造"云上已经有别人的写"那种现场） */
  putData: (row: { kind: string; key: string; json: unknown } & Partial<FakeDataRow>) => void;
  /** 把那一行翻成软删（真表的 ㉝：行不消失，只翻那一格） */
  softDeleteData: (kind: string, key: string) => void;
  /** 某一发真正送出去的正文（判"我们送没送那一列"要看这个，不看返回值） */
  lastBody: (method: string) => string;
  /** 那一发假云的时钟往前挪（触发器那把 `arrived_at` 才量得出"两次写不一样"） */
  advanceClock: (ms: number) => void;
}

/** `cloud_data` 那一行：主键是 `(owner_id, kind, key)`，没有单独的 `id` */
export interface FakeDataRow {
  owner_id: string;
  kind: string;
  key: string;
  json: unknown;
  updated_at: string | null;
  arrived_at: string | null;
  deleted: boolean;
}

const FAKE_BASE = "http://127.0.0.1:59999/cloud";

/**
 * 假云上那枚默认账号（**唯一出处**：单测与浏览器层都从这里抄，spec 里再手抄一遍就会漂）。
 * `sub` 就是真表里 `owner_id` 会被盖成的那个值，界面上的「我传的」按它认。
 */
export const FAKE_ACCOUNT: FakeAccount = { email: "reader@example.org", password: "hunter2-hunter2", sub: "11111111-1111-1111-1111-111111111111" };

/** 假云上那枚管理员账号（件一管理页判据用；`admin: true` ⇒ RLS 的 admin 分支放行） */
export const FAKE_ADMIN: FakeAccount = { email: "admin@example.org", password: "admin-hunter2", sub: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", admin: true };

interface FakeToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  sub: string;
  admin?: boolean;
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

type FakeCellItem = Record<string, unknown> & { id: string };

function fakeCellItems(raw: unknown): FakeCellItem[] | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { v?: unknown; items?: unknown };
  if (rec.v !== 1 || !Array.isArray(rec.items)) return null;
  return rec.items.filter((i): i is FakeCellItem => {
    if (!i || typeof i !== "object") return false;
    const id = (i as { id?: unknown }).id;
    return typeof id === "string" && id !== "";
  });
}

function fakeUpdatedAt(item: FakeCellItem): number {
  const v = item.updatedAt;
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** ㉛ 的服务端那一半：条目上 >24h 的未来戳不可信 ⇒ 钳成到达时刻（建库脚本 §5b 与 §5c 同一把尺） */
const CELL_FUTURE_CEILING_MS = 24 * 60 * 60 * 1000;

/** 与建库脚本 §5b 的 merge_cell_json 同口径；假云用它把“服务端原子合并”演出来 */
function mergeFakeCellJson(cur: unknown, inc: unknown): { v: 1; items: FakeCellItem[] } {
  const nowMs = Date.now();
  const clamp = (items: FakeCellItem[]) =>
    items.map((it) => (fakeUpdatedAt(it) > nowMs + CELL_FUTURE_CEILING_MS ? { ...it, updatedAt: nowMs } : it));
  const incomingRaw = fakeCellItems(inc);
  if (!incomingRaw) throw new Error("incoming cell shape unsupported");
  const incoming = clamp(incomingRaw);
  const currentRaw = cur == null ? [] : fakeCellItems(cur);
  if (!currentRaw) throw new Error("existing cell shape unsupported");
  const current = clamp(currentRaw);
  const merged = new Map<string, FakeCellItem>();
  for (const item of current) merged.set(item.id, item);
  for (const item of incoming) {
    const old = merged.get(item.id);
    if (!old || fakeUpdatedAt(item) > fakeUpdatedAt(old)) merged.set(item.id, item);
  }
  return {
    v: 1,
    items: [...merged.values()].sort(
      (a, b) => fakeUpdatedAt(a) - fakeUpdatedAt(b) || a.id.localeCompare(b.id),
    ),
  };
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** 乙方案：路径 `/rest/v1/cloud_rag_vectors_<短名>` → 引擎短名（枚举外回 null＝真函数路由不到任何表） */
function engineOfPath(path: string): string | null {
  // ⚠ 长名在前：`bge768` 必须先于 `bge` 匹配，否则 `/cloud_rag_vectors_bge768` 会被截成 "bge"
  // （2026-12-01 换默认引擎时踩出来的：上传记 bge768、取回认 bge ⇒ 行数为 0）
  const m = path.match(/cloud_rag_vectors_(bge768|bge|gte|e5|minilm|para)/);
  return m ? m[1] : null;
}

/** `File`／`Blob`／`ArrayBuffer`／typed array／字符串都能接住：浏览器层传来的是 Buffer，单测里是 `Uint8Array` */
async function bytesOfBody(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (body == null) return new Uint8Array(0);
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return new Uint8Array(0);
}

async function textOfBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return "";
  if (typeof body === "string") return body;
  return new TextDecoder().decode(await bytesOfBody(body));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createFakeCloud(opts: FakeCloudOptions = {}): FakeCloud {
  const key = opts.key ?? "fake-publishable-key";
  const accounts = opts.accounts ?? [FAKE_ACCOUNT];
  let books = opts.books ?? [];
  let live: FakeCloudOptions = { ...opts };
  /** 桶里的对象：路径 → 字节。与 `books`（目录行）是两张面，写腿要两张都对得上才算落住 */
  const objects = new Map<string, Uint8Array>();
  const tokens = new Map<string, FakeToken>();
  const calls: FakeCloudCall[] = [];
  /** `cloud_data` 那张表（第 5 步建的那张）：主键 `(owner_id, kind, key)`，没有单独的 id */
  let data: FakeDataRow[] = [];
  /** 向量底座（件三，乙方案每引擎一张表）：主键 `(novel_hash, chunk_index)`，select 全放行、写认自己 */
  let vectors: Array<{ novel_hash: string; chunk_index: number; embedding: number[]; chunk_text: string; chapter_index: number | null; owner_id: string; engine: string }> = [];
  /** 假云的"云端时钟"偏移：量触发器那把 `arrived_at` 每次写都要不一样，得能让它走起来 */
  let clockOffset = 0;
  /** 每一发真正送出去的正文，按方法留着（判"我们送没送那一列"要看这个，不看返回值） */
  const sentBodies = new Map<string, string>();
  const cloudNow = () => new Date(Date.now() + clockOffset).toISOString();
  /** 表上那一列的 CHECK：真云只收这五枚（第 5 步 A7 量到坏 kind 回 400 `23514 cloud_data_kind_in`；
   *  口味那一枚 10-15 已下架 ⇒ 假云也不许再放行它，否则客户端哪天复发这一类，台架一声不响） */
  const DATA_KINDS = ["progress", "notes", "summaries", "maps", "graphs"];
  let seq = 0;

  const seedObjects = () => {
    objects.clear();
    for (const b of books) objects.set(b.storage_path, new TextEncoder().encode(b.body));
  };
  seedObjects();

  const mint = (sub: string, admin?: boolean): FakeToken => {
    seq += 1;
    // access token 是**真形状的 JWT**（header.payload.signature，payload 里带 `app_metadata.role`）：
    // 管理块的判定手是本地解 JWT（与云那侧行级安全读的同一格），桩回的令牌形状必须对，
    // 不然判定那半在单测里永远绿不起来（桩形状不对＝判据绿在该改的那一侧，坑账 85 同族）。
    const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const header = b64({ alg: "HS256", typ: "JWT" });
    const payload = b64({ sub, role: "authenticated", app_metadata: admin ? { role: "admin" } : {} });
    const token: FakeToken = {
      accessToken: `${header}.${payload}.fake-signature-${seq}`,
      refreshToken: `fake-refresh-${seq}`,
      expiresAt: Date.now() + (live.expiresIn ?? 3600) * 1000,
      sub,
      admin,
    };
    tokens.set(token.accessToken, token);
    return token;
  };

  const rowOf = (b: FakeBook) => ({
    content_hash: b.content_hash,
    title: b.title,
    author: b.author ?? null,
    file_name: b.file_name,
    file_format: b.file_format,
    size_bytes: b.size_bytes ?? new TextEncoder().encode(b.body).length,
    storage_path: b.storage_path,
    chapter_count: b.chapter_count ?? null,
    total_chars: b.total_chars ?? null,
    status: b.status ?? "ok",
    uploaded_at: b.uploaded_at ?? "2026-10-08T12:00:00Z",
    owner_id: b.owner_id ?? null,
  });

  const fetchImpl: CloudFetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = pathnameOf(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const authorization = headers.Authorization ?? headers.authorization ?? "";
    const apikey = headers.apikey ?? "";
    calls.push({ url, method, hasSession: authorization.startsWith("Bearer "), path, headers, body: typeof init?.body === "string" ? init.body : undefined });
    // 判"我们到底送没送那一列"（②：`arrived_at` 不许客户端填）要看的**是这一发出去的正文字面**，
    // 不是返回值——返回值是假云自己造的，产品送了什么它说了不算。
    if (typeof init?.body === "string") sentBodies.set(method, init.body);

    // 云商家查 apikey 在查会话之前：key 错时连"你没登录"都报不出来
    if (apikey !== key) {
      return json(401, { message: "Invalid API key", code: "InvalidApiKey" });
    }

    const token = authorization.replace(/^Bearer\s+/i, "");
    const tokenLive = tokens.get(token);
    // 令牌不认识＝匿名：表回 401 permission denied，文件回 400 AccessDenied（真读数两形不同）
    const identityOf = (): { ok: true; sub: string } | { ok: false; res: Response } => {
      if (!tokenLive || tokenLive.expiresAt <= Date.now()) {
        return { ok: false, res: path.includes("/storage/v1/")
          ? json(400, { statusCode: "403", error: "Unauthorized", message: "Access denied", code: "AccessDenied" })
          : json(401, { code: "42501", message: "permission denied for table cloud_books" }) };
      }
      return { ok: true, sub: tokenLive.sub };
    };
    const deniedByPolicy = (): Response =>
      json(403, { code: "42501", message: `new row violates row-level security policy for table "cloud_books"` });

    // ㉝ **改窄**（㊀-C，制作人 2026-10-12 深夜拍「比对取代送达」＋10-12 夜半「开始云批次」）：
    // App 这一侧现在**只许**删自己名下那些小格（`cloud_data`，下面那一支真演删除）；
    // 池子里那本原文对**普通会话**不真删——真云 RLS 的形状是"行被策略悄悄滤光 ⇒ `200 []`"（坑 295），
    // 桶侧是 **400 `AccessDenied`**。这里按真形状演，管理页"非 admin 删书＝没删动"那一臂才量得准。
    // admin 会话放行（真云四条策略都带 admin 分支）。
    // 不许让它悄悄掉进默认分支：桩会拿"200＋一堆字节"回它，谁把池子那只手加回来就只看见一个像成功的回执
    // （坑 93／115——这一条从 10-09 立那天起就是这个理由，只是射程按 ㊀ 换了）。
    if (method === "DELETE" && path.includes("/rest/v1/cloud_rag_vectors") && tokenLive?.admin) {
      const vparams = new URL(url).searchParams;
      const vh = vparams.get("novel_hash")?.replace(/^eq\./, "");
      const veng = engineOfPath(path);
      const gone = vectors.filter((v) => (vh ? v.novel_hash === vh : false) && (veng ? v.engine === veng : true));
      vectors = vectors.filter((v) => !gone.includes(v));
      return json(200, gone.map((v) => ({ ...v })));
    }
    if (method === "DELETE" && !path.includes("/rest/v1/cloud_data") && !path.includes("/rest/v1/cloud_rag_vectors") && !tokenLive?.admin) {
      if (tokenLive && path.includes("/rest/v1/cloud_books")) return json(200, []);
      if (tokenLive && path.includes("/storage/v1/object/")) {
        return json(400, { statusCode: "403", error: "Unauthorized", message: "Access denied", code: "AccessDenied" });
      }
      return json(400, {
        statusCode: "405",
        error: "MethodNotAllowed",
        message: "假云拒绝 DELETE：云端那一池是全用户共用的，删只归管理页（口径 ㉝／㊀-C）",
        code: "MethodNotAllowedByFake",
      });
    }

    if (path.endsWith("/auth/v1/token")) {
      let body: Record<string, string> = {};
      try {
        body = JSON.parse((await textOfBody(init?.body)) || "{}");
      } catch {
        return json(400, { error: "Bad Request", message: "body must be object" });
      }
      const grant = new URL(url).searchParams.get("grant_type");
      if (grant === "password") {
        const account = accounts.find((a) => a.email === body.email && a.password === body.password);
        if (!account) {
          return json(400, { error: "invalid_credentials", error_description: "Invalid Login or password.", code: "invalid_credentials" });
        }
        const minted = mint(account.sub, account.admin);
        return json(200, { access_token: minted.accessToken, refresh_token: minted.refreshToken, expires_in: live.expiresIn ?? 3600, token_type: "bearer", user: { id: account.sub, role: "authenticated" } });
      }
      if (grant === "refresh_token") {
        const old = [...tokens.values()].find((t) => t.refreshToken === body.refresh_token);
        if (!old) return json(400, { error: "invalid_grant", message: "Invalid Refresh Token" });
        tokens.delete(old.accessToken);
        const minted = mint(old.sub, old.admin);
        return json(200, { access_token: minted.accessToken, refresh_token: minted.refreshToken, expires_in: live.expiresIn ?? 3600, token_type: "bearer", user: { id: minted.sub, role: "authenticated" } });
      }
      return json(400, { error: "unsupported_grant_type" });
    }

    if (path.includes("/rest/v1/cloud_books")) {
      // 真云实测那一格：库里没建表时 REST 回 404 `PGRST205`，**而且错误也带 CORS 头**，
      // 浏览器读得到正文 ⇒ 界面必须说"那张表还没建"，不许说成"云端没有这个文件"。
      if (live.tableMissing) {
        return json(404, {
          code: "PGRST205",
          details: null,
          hint: null,
          message: "Could not find the table 'public.cloud_books' in the schema cache",
        });
      }
      if (live.grantDenied) {
        return json(401, {
          code: "42501",
          details: null,
          hint: "Grant the required privileges to the current role with: GRANT SELECT ON public.cloud_books TO anon;",
          message: "permission denied for table cloud_books",
        });
      }
      const who = identityOf();
      if (!who.ok) return who.res;
      const params = new URL(url).searchParams;
      /** PostgREST 的过滤形状是 `列=eq.值`：**得先剥掉 `eq.`** 再比（拿原值直接比，列目录那发 `status=eq.ok` 会一行都不剩） */
      const eqParam = (name: string): string | null => {
        const raw = params.get(name);
        if (!raw) return null;
        return /^eq\.(.+)$/i.exec(raw)?.[1] ?? raw;
      };
      const onlySize = (params.get("select") ?? "").toLowerCase() === "size_bytes";
      // RLS 的替身（**2026-10-09 第 4 步之后对齐真云**：`anr_books_select` 是 `using (true)`，
      // 任何登录者都列得到全量——那一趟量到「乙列目录 2 行、看得见甲那一行」）。
      // 界面上"库里没书"与"没登录"必须是两种红，所以这里不猜身份、只按路径与过滤参数回。
      let rows = books.map(rowOf);
      const hashFilter = eqParam("content_hash");
      if (hashFilter) rows = rows.filter((r) => r.content_hash === hashFilter);
      const statusFilter = eqParam("status");
      if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);
      if (onlySize) return json(200, rows.map((r) => ({ size_bytes: r.size_bytes })));
      if (method === "POST") {
        if (live.writeForbidden) return deniedByPolicy();
        if (live.rowWriteFails) return json(live.rowWriteFails.status, live.rowWriteFails.body ?? { message: "写这一行没成" });
        const sent = JSON.parse((await textOfBody(init?.body)) || "{}") as Record<string, unknown>;
        const hash = String(sent.content_hash ?? "");
        if (!hash) return json(400, { message: "Failing row contains null content_hash" });
        // `on_conflict=content_hash`＋merge-duplicates 的替身：有那行就并字段，没有就插一行。
        // **`owner_id` 由云端盖章**（真表是 `DEFAULT (auth.jwt() ->> 'sub')`，客户端送什么都盖不掉），
        // 所以这里接住 `sent` 之后仍然把登录者的 `sub` 按上去——`㉜` 那条"认人不认书名"才判得出来。
        books = books.some((b) => b.content_hash === hash)
          ? books.map((b) => (b.content_hash === hash ? ({ ...b, ...sent, owner_id: b.owner_id ?? who.sub } as FakeBook) : b))
          : [...books, seedBook(sent, who.sub)];
        const written = books.find((b) => b.content_hash === hash) as FakeBook;
        return json(201, [rowOf(written)]);
      }
      // DELETE：普通会话在上面统一拒了；admin 会话真演（管理页判据要「删动后重列少一行」）
      if (method === "DELETE" && tokenLive?.admin) {
        const hashFilter = eqParam("content_hash");
        const gone = hashFilter ? books.filter((b) => b.content_hash === hashFilter) : [];
        books = books.filter((b) => !gone.includes(b));
        return json(200, gone.map(rowOf));
      }
      return json(200, rows);
    }

    // 建库脚本 §5c 的原子 CAS：进度/地图/图谱只有更新的设备时刻能覆盖，迟到旧写回 won=false。
    if (path.includes("/rest/v1/rpc/put_cloud_cell_if_newer")) {
      if (live.casRpcMissing) {
        return json(404, {
          code: "PGRST202",
          details: null,
          hint: null,
          message:
            "Could not find the function public.put_cloud_cell_if_newer(p_json, p_key, p_kind, p_updated_at, p_deleted) in the schema cache",
        });
      }
      if (live.dataTableMissing) {
        return json(404, { code: "PGRST205", details: null, hint: null, message: "Could not find the table 'public.cloud_data' in the schema cache" });
      }
      if (live.dataGrantDenied) {
        return json(401, { code: "42501", details: null, hint: "Grant the required privileges to the current role", message: "permission denied for table cloud_data" });
      }
      const rpcToken = tokens.get(token);
      if (!rpcToken || rpcToken.expiresAt <= Date.now()) {
        return json(401, { code: "42501", details: null, hint: null, message: "permission denied for function put_cloud_cell_if_newer" });
      }
      if (live.dataWriteForbidden) {
        return json(403, { code: "42501", details: null, hint: null, message: 'new row violates row-level security policy for table "cloud_data"' });
      }
      let sent: { p_kind?: unknown; p_key?: unknown; p_json?: unknown; p_updated_at?: unknown; p_deleted?: unknown };
      try {
        sent = JSON.parse((await textOfBody(init?.body)) || "{}");
      } catch {
        return json(400, { code: "22023", message: "body must be object" });
      }
      const kind = String(sent.p_kind ?? "");
      const key = String(sent.p_key ?? "");
      if (!["progress", "maps", "graphs"].includes(kind)) {
        return json(400, { code: "22023", message: "kind does not support compare-and-set" });
      }
      if (!key) return json(400, { code: "23502", message: "null value in column 'key'" });
      const cell = sent.p_json as Record<string, unknown> | null;
      if (!cell || typeof cell !== "object" || Array.isArray(cell)) {
        return json(400, { code: "22023", message: "cell shape unsupported" });
      }
      if (kind === "progress") {
        if (!Number.isInteger(cell.chapterIndex) || (cell.chapterIndex as number) < 0) {
          return json(400, { code: "22023", message: "progress shape unsupported" });
        }
      } else if (cell.v !== 1 || !cell.data || typeof cell.data !== "object" || !Number.isFinite(Number(cell.updatedAt))) {
        return json(400, { code: "22023", message: "stack shape unsupported" });
      }
      if (sent.p_deleted !== undefined && sent.p_deleted !== null && typeof sent.p_deleted !== "boolean") {
        return json(400, { code: "22023", message: "p_deleted must be boolean" });
      }
      const nowMs = Date.parse(cloudNow());
      const rawMs = typeof sent.p_updated_at === "string" ? Date.parse(sent.p_updated_at) : NaN;
      let incomingMs = Number.isFinite(rawMs) ? rawMs : nowMs;
      if (incomingMs > nowMs + 24 * 60 * 60 * 1000) incomingMs = nowMs;
      const existing = data.find((r) => r.owner_id === rpcToken.sub && r.kind === kind && r.key === key);
      const oldMs = existing?.updated_at ? Date.parse(existing.updated_at) : NaN;
      if (existing && Number.isFinite(oldMs) && incomingMs <= oldMs) {
        return json(200, {
          won: false,
          json: existing.json,
          updated_at: existing.updated_at,
          arrived_at: existing.arrived_at,
          deleted: existing.deleted === true,
        });
      }
      const next: FakeDataRow = {
        owner_id: rpcToken.sub,
        kind,
        key,
        json: sent.p_json,
        updated_at: new Date(incomingMs).toISOString(),
        arrived_at: cloudNow(),
        deleted: sent.p_deleted === true,
      };
      data = existing ? data.map((r) => (r === existing ? next : r)) : [...data, next];
      return json(200, {
        won: true,
        json: next.json,
        updated_at: next.updated_at,
        arrived_at: next.arrived_at,
        deleted: next.deleted,
      });
    }

    // 建库脚本 §5b 的原子合并 RPC：假云也必须按“服务端返回合并后的整叠”回，
    // 否则 C7 测到的还是客户端自己合并那一套，RPC 接线断了也不会红。
    if (path.includes("/rest/v1/rpc/merge_cloud_cell")) {
      if (live.mergeRpcMissing) {
        return json(404, {
          code: "PGRST202",
          details: null,
          hint: null,
          message:
            "Could not find the function public.merge_cloud_cell(p_json, p_key, p_kind, p_updated_at) in the schema cache",
        });
      }
      if (live.dataTableMissing) {
        return json(404, {
          code: "PGRST205",
          details: null,
          hint: null,
          message: "Could not find the table 'public.cloud_data' in the schema cache",
        });
      }
      if (live.dataGrantDenied) {
        return json(401, {
          code: "42501",
          details: null,
          hint: "Grant the required privileges to the current role",
          message: "permission denied for table cloud_data",
        });
      }
      const rpcToken = tokens.get(token);
      if (!rpcToken || rpcToken.expiresAt <= Date.now()) {
        return json(401, { code: "42501", details: null, hint: null, message: "permission denied for function merge_cloud_cell" });
      }
      if (live.dataWriteForbidden) {
        return json(403, {
          code: "42501",
          details: null,
          hint: null,
          message: 'new row violates row-level security policy for table "cloud_data"',
        });
      }
      let sent: { p_kind?: unknown; p_key?: unknown; p_json?: unknown; p_updated_at?: unknown };
      try {
        sent = JSON.parse((await textOfBody(init?.body)) || "{}");
      } catch {
        return json(400, { code: "22023", message: "body must be object" });
      }
      const kind = String(sent.p_kind ?? "");
      const key = String(sent.p_key ?? "");
      if (!DATA_KINDS.includes(kind)) {
        return json(400, {
          code: "23514",
          details: null,
          hint: null,
          message: `new row for relation "cloud_data" violates check constraint "cloud_data_kind_in"`,
        });
      }
      if (!key) {
        return json(400, {
          code: "23502",
          message: "null value in column 'key' of relation 'cloud_data' violates not-null constraint",
        });
      }
      let merged: { v: 1; items: FakeCellItem[] };
      let existing: FakeDataRow | undefined;
      try {
        existing = data.find((r) => r.owner_id === rpcToken.sub && r.kind === kind && r.key === key);
        merged = mergeFakeCellJson(existing?.json ?? null, sent.p_json);
      } catch (e) {
        return json(400, { code: "22023", details: null, hint: null, message: String((e as Error)?.message ?? e) });
      }
      const stamp = cloudNow();
      const inMs = typeof sent.p_updated_at === "string" ? Date.parse(sent.p_updated_at) : NaN;
      const wantedMs = Number.isFinite(inMs) ? inMs : Date.parse(stamp);
      const oldMs = existing?.updated_at ? Date.parse(existing.updated_at) : NaN;
      const rawNext = Number.isFinite(oldMs) && oldMs > wantedMs ? oldMs : wantedMs;
      // 行上那把 >24h 的未来戳同样钳成到达时刻：云上那行可能是旧脚本时期被毒死的，这一发把它带回健康
      const nextUpdated = rawNext > Date.now() + CELL_FUTURE_CEILING_MS ? stamp : new Date(rawNext).toISOString();
      const next: FakeDataRow = {
        owner_id: rpcToken.sub,
        kind,
        key,
        json: merged,
        updated_at: nextUpdated,
        arrived_at: stamp,
        deleted: existing?.deleted ?? false,
      };
      data = existing ? data.map((r) => (r === existing ? next : r)) : [...data, next];
      return json(200, merged);
    }

    if (path.includes("/rest/v1/cloud_data")) {
      // 形状全部照 2026-10-09 傍晚第 5 步在他真云量回来的八臂（文档 §38.4）
      if (live.dataTableMissing) {
        return json(404, { code: "PGRST205", details: null, hint: null, message: "Could not find the table 'public.cloud_data' in the schema cache" });
      }
      if (live.dataGrantDenied) {
        return json(401, { code: "42501", details: null, hint: "Grant the required privileges to the current role with: GRANT SELECT ON public.cloud_data TO anon;", message: "permission denied for table cloud_data" });
      }
      const dataToken = tokens.get(token);
      if (!dataToken || dataToken.expiresAt <= Date.now()) {
        // 没会话＝走 `anon` 那一档，而那张表对 anon 是全撤（第 5 步 A7 真云回 401）
        return json(401, { code: "42501", details: null, hint: null, message: "permission denied for table cloud_data" });
      }
      const who = dataToken.sub;
      const params = new URL(url).searchParams;
      /** 这一列要哪些值：`eq.X` 与 `in.(a,b)`（㊀-C 那一发按指纹清单删自己那几格，用的就是 `in.`） */
      const wanted = (name: string): ((v: string) => boolean) | null => {
        const raw = params.get(name);
        if (!raw) return null;
        const eqMatch = /^eq\.(.+)$/i.exec(raw);
        if (eqMatch) return (v) => v === eqMatch[1];
        const inMatch = /^in\.\((.*)\)$/i.exec(raw);
        if (inMatch) {
          const set = new Set(inMatch[1].split(",").map((s) => decodeURIComponent(s.trim().replace(/^"|"$/g, ""))));
          return (v) => set.has(v);
        }
        return (v) => v === raw;
      };
      const wantKind = wanted("kind");
      const wantKey = wanted("key");
      // 客户端侧 owner 过滤（对抗复审 C15 修复）：产品在 GET/DELETE 查询串里钉 `owner_id=eq.<自己>`，
      // admin 也不例外。假云认这个参数（真 PostgREST 本来就认）——admin 会话不带客户端过滤时仍然全量可见（盘点那发）。
      const wantOwner = wanted("owner_id");
      const hideDeleted = (params.get("deleted") ?? "").toLowerCase() === "is.false";
      // select 策略＝`owner ∪ admin`：admin 会话全量可见（管理页盘点的靶子），普通会话只见自己
      const seeAll = dataToken.admin === true;
      const matches = (r: FakeDataRow) =>
        (seeAll || r.owner_id === who) && (!wantKind || wantKind(r.kind)) && (!wantKey || wantKey(r.key)) && (!wantOwner || wantOwner(r.owner_id)) && (!hideDeleted || !r.deleted);

      if (method === "GET") return json(200, data.filter(matches));

      if (method === "DELETE") {
        if (live.dataWriteForbidden) {
          return json(403, { code: "42501", details: null, hint: null, message: 'new row violates row-level security policy for table "cloud_data"' });
        }
        // `matches` 里那条 `owner_id === who` 就是 delete 策略的样子：**别人那格压根不进射程**，
        // 真要删别人的 ⇒ 回 `200 []`（0 行），与 10-09 傍晚在他真云量到的那一臂同一形状。
        // 回Representation：把被删的行原样交回去，调用方按行数判"落没落住"（坑 81／217）。
        const gone = data.filter(matches);
        if (live.dataDeleteEmpty) return json(200, []); // 2xx 而 0 行、行还留着：那一发压根没落地
        data = data.filter((r) => !matches(r));
        return json(200, gone);
      }

      if (method === "POST") {
        if (live.dataWriteForbidden) {
          return json(403, { code: "42501", details: null, hint: null, message: 'new row violates row-level security policy for table "cloud_data"' });
        }
        const sent = JSON.parse((await textOfBody(init?.body)) || "{}") as Record<string, unknown>;
        const kind = String(sent.kind ?? "");
        const key = String(sent.key ?? "");
        if (!key) return json(400, { code: "23502", message: "null value in column 'key' of relation 'cloud_data' violates not-null constraint" });
        // 那一列的 CHECK 是真表上的那条（A7 原话），不是开关——送一枚清单外的 kind 就回这一发
        if (!DATA_KINDS.includes(kind)) {
          return json(400, { code: "23514", details: null, hint: null, message: `new row for relation "cloud_data" violates check constraint "cloud_data_kind_in"` });
        }
        // **`owner_id` 由云端按登录者盖章**：客户端送什么都盖不掉（A6 冒名那一发在真云回 403，这里按同一形状演）
        // **`arrived_at` 每次写都重盖**（那只触发器，A3 量到：客户端自填 2020 被盖成"现在"）
        const stamp = cloudNow();
        const next = {
          owner_id: who,
          kind,
          key,
          json: sent.json ?? {},
          updated_at: typeof sent.updated_at === "string" ? sent.updated_at : stamp,
          arrived_at: stamp,
          deleted: typeof sent.deleted === "boolean" ? sent.deleted : false,
        };
        const at = data.findIndex((r) => r.owner_id === who && r.kind === kind && r.key === key);
        if (at >= 0) data = data.map((r, i) => (i === at ? next : r));
        else data = [...data, next];
        if (live.dataWriteEmpty) return json(200, []);
        return json(201, [data[at >= 0 ? at : data.length - 1]]);
      }

      if (method === "PATCH") {
        const sent = JSON.parse((await textOfBody(init?.body)) || "{}") as Record<string, unknown>;
        const stamp = cloudNow();
        let touched = 0;
        data = data.map((r) => {
          if (!matches(r)) return r;
          touched += 1;
          return {
            ...r,
            json: "json" in sent ? sent.json : r.json,
            updated_at: typeof sent.updated_at === "string" ? sent.updated_at : r.updated_at,
            deleted: typeof sent.deleted === "boolean" ? sent.deleted : r.deleted,
            arrived_at: stamp,
          };
        });
        return json(200, touched ? data.filter(matches) : []);
      }
      return json(200, data.filter(matches));
    }

    // ── 向量底座（件三）：表 + RPC。形状照建库 SQL 第 6 步的 RLS：
    //    select 全放行（共享口径）、写只认自己（盖 owner 章）、RPC 走 POST。──
    if (path.includes("/rest/v1/cloud_rag_vectors")) {
      const vecToken = tokens.get(token);
      if (!vecToken || vecToken.expiresAt <= Date.now()) {
        return json(401, { code: "42501", details: null, hint: null, message: "permission denied for table cloud_rag_vectors" });
      }
      const params = new URL(url).searchParams;
      // 乙方案：路径里的引擎短名就是表名（cloud_rag_vectors_<短名>），行按引擎分家
      const veng = engineOfPath(path);
      if (method === "GET") {
        const hashFilter = params.get("novel_hash")?.replace(/^eq\./, "");
        const rows = vectors
          .filter((v) => (hashFilter ? v.novel_hash === hashFilter : true) && (veng ? v.engine === veng : true))
          .map((v) => ({ chunk_index: v.chunk_index, novel_hash: v.novel_hash }));
        return json(200, rows);
      }
      if (method === "POST") {
        const sent = JSON.parse((await textOfBody(init?.body)) || "[]") as Array<Record<string, unknown>>;
        for (const row of sent) {
          const ownerId = vecToken.sub; // owner 由云端盖章：客户端送什么都盖不掉
          const next = {
            novel_hash: String(row.novel_hash ?? ""),
            chunk_index: Number(row.chunk_index ?? 0),
            embedding: row.embedding as number[],
            chunk_text: String(row.chunk_text ?? ""),
            chapter_index: row.chapter_index == null ? null : Number(row.chapter_index),
            owner_id: ownerId,
            engine: veng ?? "",
          };
          // **ignore-duplicates 语义（真云实测 2026-10-18）**：撞已有块＝保留云上现有的，
          // 不覆盖也不炸（merge-duplicates 撞别人块＝冲突转 UPDATE＝整批 403，坑账续格）
          const at = vectors.findIndex((v) => v.novel_hash === next.novel_hash && v.chunk_index === next.chunk_index && v.engine === next.engine);
          if (at < 0) vectors = [...vectors, next];
        }
        return json(201, sent.map((r) => ({ ...r, owner_id: vecToken.sub })));
      }
      return json(200, vectors.filter((v) => (veng ? v.engine === veng : true)).map((v) => ({ ...v })));
    }

    if (path.includes("/rest/v1/rpc/match_rag_chunks")) {
      const rpcToken = tokens.get(token);
      if (!rpcToken || rpcToken.expiresAt <= Date.now()) {
        return json(401, { code: "42501", details: null, hint: null, message: "permission denied for function match_rag_chunks" });
      }
      const sent = JSON.parse((await textOfBody(init?.body)) || "{}") as { query_embedding?: number[]; novel_hash?: string; engine?: string; match_count?: number };
      // RPC 按引擎路由（真函数 case 短名查对应表；枚举外回空）
      const rpcRows = vectors.filter((v) => v.engine === (sent.engine ?? ""));
      const q = sent.query_embedding ?? [];
      const hits = rpcRows
        .filter((v) => v.novel_hash === sent.novel_hash)
        .map((v) => {
          let dot = 0, nq = 0, nv = 0;
          for (let j = 0; j < q.length; j++) { dot += q[j] * v.embedding[j]; nq += q[j] * q[j]; nv += v.embedding[j] * v.embedding[j]; }
          const cos = nq && nv ? dot / Math.sqrt(nq * nv) : 0;
          return { chunk_index: v.chunk_index, chunk_text: v.chunk_text, chapter_index: v.chapter_index, distance: 1 - cos };
        })
        .sort((a, b) => a.distance - b.distance)
        .slice(0, sent.match_count ?? 8);
      return json(200, hits);
    }

    if (path.includes("/storage/v1/object/")) {
      if (live.bucketMissing) {
        return json(400, { statusCode: "404", error: "not_found", message: "Bucket not found", code: "NoSuchBucket" });
      }
      const who = identityOf();
      if (!who.ok) return who.res;
      const tail = decodeURIComponent(path.slice(path.indexOf("/storage/v1/object/") + "/storage/v1/object/".length));
      const [bucket, ...rest] = tail.split("/");
      const storagePath = rest.join("/");
      if (bucket !== "library") return json(400, { statusCode: "404", error: "not_found", message: "Bucket not found", code: "NoSuchBucket" });

      if (method === "POST") {
        if (live.uploadDelayMs) await sleep(live.uploadDelayMs);
        if (live.writeForbidden) return deniedByPolicy();
        if (live.uploadFails) return json(live.uploadFails.status, live.uploadFails.body ?? { message: "上传没成" });
        // 同路径第二次创建。**2026-10-09 制作人真云实测**（文档 §26）：HTTP 是 **400**，409 只写在正文里。
        // 旧形状写成 HTTP 409，判据就绿在了该改的那一侧（坑 85 同族：桩的形状不对，红落在错误的一边）。
        if (objects.has(storagePath)) {
          return json(400, { statusCode: "409", error: "Duplicate", message: "The resource already exists", code: "KeyAlreadyExists" });
        }
        objects.set(storagePath, await bytesOfBody(init?.body));
        return json(200, { Id: `fake-${storagePath.length}`, Key: `library/${storagePath}`, Path: `library/${storagePath}` });
      }
      // 桶里的对象对普通会话不许删（上面统一那一发已挡）；admin 会话真演删除
      if (method === "DELETE" && tokenLive?.admin) {
        objects.delete(storagePath);
        return json(200, { message: `${storagePath} deleted.` });
      }

      const bytes = objects.get(storagePath);
      if (!bytes) return json(400, { statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" });
      return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return json(404, { error: "not_found", message: `假云不认这条路径：${path}` });
  };

  return {
    baseUrl: FAKE_BASE,
    key,
    fetchImpl,
    calls,
    setBooks: (next) => { books = next; seedObjects(); },
    setOptions: (patch) => { live = { ...live, ...patch }; },
    /** 桶里那个对象现在的字节（写腿的字节级判据要读这一格：云端存的必须是**用户选的那份原文**） */
    storedObjectBytes: (storagePath: string) => objects.get(storagePath) ?? null,
    /** 六类那张表现在有哪些行（判"落没落到那一行"要重列，坑 86／87） */
    dataRows: () => data.map((r) => ({ ...r })),
    /** 台架直接摆一行到云上（绕开网络那一发）：造"云上已经有别人写的那一格"那种现场用这一支 */
    putData: (row: { kind: string; key: string; json: unknown } & Partial<FakeDataRow>) => {
      const owner = row.owner_id ?? FAKE_ACCOUNT.sub;
      const full: FakeDataRow = { arrived_at: cloudNow(), deleted: false, updated_at: null, ...row, owner_id: owner };
      const at = data.findIndex((r) => r.owner_id === owner && r.kind === row.kind && r.key === row.key);
      data = at >= 0 ? data.map((r, i) => (i === at ? full : r)) : [...data, full];
    },
    /** 翻成软删（㉝：行不消失，只翻那一格） */
    softDeleteData: (kind: string, key: string) => {
      data = data.map((r) => (r.kind === kind && r.key === key ? { ...r, deleted: true, arrived_at: cloudNow() } : r));
    },
    /** 那一发真正送出去的正文字面 */
    lastBody: (method: string) => sentBodies.get(method.toUpperCase()) ?? "",
    /** 假云的云端时钟走起来：触发器那把 `arrived_at` 两次写要不一样才量得出"每次写盖一次" */
    advanceClock: (ms: number) => { clockOffset += ms; },
    // 把已发出去的令牌都判成过期：测"会话过期要说实话、不许静默重试"那一格
    expireTokens: () => { for (const t of tokens.values()) t.expiresAt = Date.now() - 1000; },
  };
}

/** 写腿落进来的行在假云上还没有对应的 `FakeBook` 时，按那一行造一本（正文留空：谁要读它就该先上传） */
function seedBook(sent: Record<string, unknown>, ownerSub: string): FakeBook {
  const hash = String(sent.content_hash ?? "unknown");
  return {
    content_hash: hash,
    owner_id: ownerSub,
    title: String(sent.title ?? "（云端行）"),
    file_name: String(sent.file_name ?? `${hash}.txt`),
    file_format: (String(sent.file_format ?? "txt") as "txt" | "epub"),
    storage_path: String(sent.storage_path ?? `novels/${hash}.txt`),
    body: "",
    size_bytes: Number(sent.size_bytes ?? 0),
    chapter_count: sent.chapter_count == null ? undefined : Number(sent.chapter_count),
    total_chars: sent.total_chars == null ? undefined : Number(sent.total_chars),
    status: String(sent.status ?? "ok"),
  };
}

/** 一本够走现有导入链的假书（两章，正文里带一个增补平面字符，顺手把坑 79 那种字符单位问题带进判据） */
export function fakeBook(overrides: Partial<FakeBook> & { content_hash: string; title: string; body: string }): FakeBook {
  const body = overrides.body;
  return {
    content_hash: overrides.content_hash,
    title: overrides.title,
    file_name: overrides.file_name ?? `${overrides.title}.txt`,
    file_format: overrides.file_format ?? "txt",
    storage_path: overrides.storage_path ?? `novels/${overrides.content_hash}.${overrides.file_format ?? "txt"}`,
    body,
    chapter_count: overrides.chapter_count ?? (body.match(/第.+?章/g)?.length || 1),
    total_chars: overrides.total_chars ?? body.length,
    author: overrides.author ?? null,
    status: overrides.status ?? "ok",
    uploaded_at: overrides.uploaded_at,
    size_bytes: overrides.size_bytes,
    owner_id: overrides.owner_id ?? null,
  };
}
