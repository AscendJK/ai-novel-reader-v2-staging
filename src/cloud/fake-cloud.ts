/**
 * 假云（**只有测试引它，产品代码一行都不碰**）。
 *
 * 为什么不打真公网：云是可选功能，判据不许拿外网抖动画红（方案 §12 末）。
 * 为什么走 `fetchImpl` 注入而不是起一只端口：假 AI 厂商那套也是拦地址
 * （`e2e/fixtures/vendor.ts` 把 baseUrl 指到本页源的一条路径），
 * Playwright 那侧用 `page.route` 拦同一批路径后缀，两侧共用这一份判定，
 * 免得"假云的行为"在单测和浏览器层各写一遍、各错一遍。
 *
 * 每一发的状态码与错误正文都照 10-08 深夜在真云上打回来的原文形状写
 * （`docs/云端书库方案.md` §10.9）：无会话读表 401 `permission denied`、
 * 无会话读文件 400 `AccessDenied`、key 错 401 `Invalid API key`、
 * 没书 200 `[]`。**形状不对，判据就会绿在该改的那一侧。**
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
  /** 换掉它就能伪造"云那侧的书变了" */
  setBooks: (books: FakeBook[]) => void;
  expireTokens: () => void;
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

export function createFakeCloud(opts: FakeCloudOptions = {}): FakeCloud {
  const key = opts.key ?? "fake-publishable-key";
  const accounts = opts.accounts ?? [{ email: "reader@example.org", password: "hunter2-hunter2", sub: "11111111-1111-1111-1111-111111111111" }];
  let books = opts.books ?? [];
  const tokens = new Map<string, FakeToken>();
  const calls: FakeCloudCall[] = [];
  let seq = 0;

  const mint = (sub: string): FakeToken => {
    seq += 1;
    const token: FakeToken = {
      accessToken: `fake-access-${seq}`,
      refreshToken: `fake-refresh-${seq}`,
      expiresAt: Date.now() + (opts.expiresIn ?? 3600) * 1000,
      sub,
    };
    tokens.set(token.accessToken, token);
    return token;
  };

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
    const live = tokens.get(token);
    // 令牌不认识＝匿名：表回 401 permission denied，文件回 400 AccessDenied（真读数两形不同）
    const identityOf = (): { ok: true; sub: string } | { ok: false; res: Response } => {
      if (!live || live.expiresAt <= Date.now()) {
        return { ok: false, res: path.includes("/storage/v1/")
          ? json(400, { statusCode: "403", error: "Unauthorized", message: "Access denied", code: "AccessDenied" })
          : json(401, { code: "42501", message: "permission denied for table cloud_books" }) };
      }
      return { ok: true, sub: live.sub };
    };

    if (path.endsWith("/auth/v1/token")) {
      let body: Record<string, string> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}"));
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
        return json(200, { access_token: minted.accessToken, refresh_token: minted.refreshToken, expires_in: opts.expiresIn ?? 3600, token_type: "bearer", user: { id: account.sub, role: "authenticated" } });
      }
      if (grant === "refresh_token") {
        const old = [...tokens.values()].find((t) => t.refreshToken === body.refresh_token);
        if (!old) return json(400, { error: "invalid_grant", message: "Invalid Refresh Token" });
        tokens.delete(old.accessToken);
        const minted = mint(old.sub);
        return json(200, { access_token: minted.accessToken, refresh_token: minted.refreshToken, expires_in: opts.expiresIn ?? 3600, token_type: "bearer", user: { id: minted.sub, role: "authenticated" } });
      }
      return json(400, { error: "unsupported_grant_type" });
    }

    if (path.includes("/rest/v1/cloud_books")) {
      // 真云实测那一格：库里没建表时云端回 404 `PGRST205`，**而且错误也带 CORS 头**，
      // 浏览器读得到正文 ⇒ 界面必须说"那张表还没建"，不许说成"云端没有这个文件"。
      if (opts.tableMissing) {
        return json(404, {
          code: "PGRST205",
          details: null,
          hint: null,
          message: "Could not find the table 'public.cloud_books' in the schema cache",
        });
      }
      const who = identityOf();
      if (!who.ok) return who.res;
      // RLS 的替身：只回这张账号自己的行。界面上"库里没书"与"没登录"必须是两种红
      return json(200, books.map((b) => ({
        content_hash: b.content_hash,
        title: b.title,
        author: b.author ?? null,
        file_name: b.file_name,
        file_format: b.file_format,
        size_bytes: new TextEncoder().encode(b.body).length,
        storage_path: b.storage_path,
        chapter_count: b.chapter_count ?? null,
        total_chars: b.total_chars ?? null,
        status: b.status ?? "ok",
        uploaded_at: b.uploaded_at ?? "2026-10-08T12:00:00Z",
      })));
    }

    if (path.includes("/storage/v1/object/")) {
      const who = identityOf();
      if (!who.ok) return who.res;
      const tail = decodeURIComponent(path.slice(path.indexOf("/storage/v1/object/") + "/storage/v1/object/".length));
      const [bucket, ...rest] = tail.split("/");
      const storagePath = rest.join("/");
      if (bucket !== "library") return json(400, { statusCode: "404", error: "not_found", message: "Bucket not found", code: "NoSuchBucket" });
      const book = books.find((b) => b.storage_path === storagePath);
      if (!book) return json(400, { statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" });
      return new Response(book.body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return json(404, { error: "not_found", message: `假云不认这条路径：${path}` });
  };

  return {
    baseUrl: FAKE_BASE,
    key,
    fetchImpl,
    calls,
    setBooks: (next) => { books = next; },
    // 把已发出去的令牌都判成过期：测"会话过期要说实话、不许静默重试"那一格
    expireTokens: () => { for (const t of tokens.values()) t.expiresAt = Date.now() - 1000; },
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
  };
}
