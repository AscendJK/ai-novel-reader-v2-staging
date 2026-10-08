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
}

export interface FakeAccount {
  email: string;
  password: string;
  sub: string;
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
}

export interface FakeCloudCall {
  url: string;
  method: string;
  hasSession: boolean;
  path: string;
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
  /** 桶里现在有哪些对象路径（判"云端真删掉了"要看这一格，不能只看返回值） */
  storedObjectPaths: () => string[];
  /** 桶里那个对象现在装的是哪些字节（写腿的"传上去的就是用户那份原文"要逐字节比） */
  storedObjectBytes: (storagePath: string) => Uint8Array | null;
}

const FAKE_BASE = "http://127.0.0.1:59999/cloud";

interface FakeToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  sub: string;
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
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
  const accounts = opts.accounts ?? [{ email: "reader@example.org", password: "hunter2-hunter2", sub: "11111111-1111-1111-1111-111111111111" }];
  let books = opts.books ?? [];
  let live: FakeCloudOptions = { ...opts };
  /** 桶里的对象：路径 → 字节。与 `books`（目录行）是两张面，写腿要两张都对得上才算落住 */
  const objects = new Map<string, Uint8Array>();
  const tokens = new Map<string, FakeToken>();
  const calls: FakeCloudCall[] = [];
  let seq = 0;

  const seedObjects = () => {
    objects.clear();
    for (const b of books) objects.set(b.storage_path, new TextEncoder().encode(b.body));
  };
  seedObjects();

  const mint = (sub: string): FakeToken => {
    seq += 1;
    const token: FakeToken = {
      accessToken: `fake-access-${seq}`,
      refreshToken: `fake-refresh-${seq}`,
      expiresAt: Date.now() + (live.expiresIn ?? 3600) * 1000,
      sub,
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
  });

  const fetchImpl: CloudFetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = pathnameOf(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const authorization = headers.Authorization ?? headers.authorization ?? "";
    const apikey = headers.apikey ?? "";
    calls.push({ url, method, hasSession: authorization.startsWith("Bearer "), path });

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
        const minted = mint(account.sub);
        return json(200, { access_token: minted.accessToken, refresh_token: minted.refreshToken, expires_in: live.expiresIn ?? 3600, token_type: "bearer", user: { id: account.sub, role: "authenticated" } });
      }
      if (grant === "refresh_token") {
        const old = [...tokens.values()].find((t) => t.refreshToken === body.refresh_token);
        if (!old) return json(400, { error: "invalid_grant", message: "Invalid Refresh Token" });
        tokens.delete(old.accessToken);
        const minted = mint(old.sub);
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
      // RLS 的替身：只回这张账号自己的行。界面上"库里没书"与"没登录"必须是两种红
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
        // `on_conflict=content_hash`＋merge-duplicates 的替身：有那行就并字段，没有就插一行
        books = books.some((b) => b.content_hash === hash)
          ? books.map((b) => (b.content_hash === hash ? ({ ...b, ...sent } as FakeBook) : b))
          : [...books, seedBook(sent)];
        const written = books.find((b) => b.content_hash === hash) as FakeBook;
        return json(201, [rowOf(written)]);
      }
      if (method === "DELETE") {
        if (live.writeForbidden) return deniedByPolicy();
        if (!hashFilter) return json(400, { message: "删除要带 content_hash=eq.<hash>，假云不接整表删除" });
        const removed = rows;
        books = books.filter((b) => b.content_hash !== hashFilter);
        return json(200, removed);
      }
      return json(200, rows);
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
      if (method === "DELETE") {
        if (live.writeForbidden) return deniedByPolicy();
        if (!objects.has(storagePath)) {
          return json(400, { statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" });
        }
        objects.delete(storagePath);
        return json(200, { Message: "Successfully deleted" });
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
    storedObjectPaths: () => [...objects.keys()],
    /** 桶里那个对象现在的字节（写腿的字节级判据要读这一格：云端存的必须是**用户选的那份原文**） */
    storedObjectBytes: (storagePath: string) => objects.get(storagePath) ?? null,
    // 把已发出去的令牌都判成过期：测"会话过期要说实话、不许静默重试"那一格
    expireTokens: () => { for (const t of tokens.values()) t.expiresAt = Date.now() - 1000; },
  };
}

/** 写腿落进来的行在假云上还没有对应的 `FakeBook` 时，按那一行造一本（正文留空：谁要读它就该先上传） */
function seedBook(sent: Record<string, unknown>): FakeBook {
  const hash = String(sent.content_hash ?? "unknown");
  return {
    content_hash: hash,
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
  };
}
