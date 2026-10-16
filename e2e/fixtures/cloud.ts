import type { Page } from "@playwright/test";
import { createFakeCloud, FAKE_ACCOUNT } from "../../src/cloud/fake-cloud";
import type { FakeBook, FakeCloud, FakeCloudOptions } from "../../src/cloud/fake-cloud";

/**
 * 浏览器层的假云：`page.route` 拦同源的 `/cloud/**`，把请求交给**单测那同一份**判定
 * （`src/cloud/fake-cloud.ts`）。
 *
 * **为什么不另写一份 responder**：假云的错误形状是从真云 10-08 深夜的读数倒推的
 * （方案 §10.9：无会话读表 401 `permission denied`、读文件 400 `AccessDenied`、
 * key 错 401 `Invalid API key`）。两侧各写一遍就会各错一遍，而红了的那一侧看着都像
 * "产品有问题"。
 *
 * **为什么路径不能带 `/api`**（判据 §19-D-7）：`vite.config.ts:125` 把 `/api` 全打给
 * 5173 的真后端，`fixtures/backend.ts:78` 的桩 glob 也只认 `/api/`——假云挂进 `/api`
 * 会被真后端吃掉或被桩抢先命中，症状是"桩没生效"，而报出来像功能坏了。
 * 同源的 `/cloud/**` 既不撞真后端接口，也不需要处理 CORS 预检。
 *
 * `FakeCloud.baseUrl` 在这里**不用**（里面写死的是 `127.0.0.1:59999`，浏览器里连不上），
 * 页面要填的是 `cloudBaseUrl(page)`：假云只看 pathname，换主机不影响判定。
 */
export const CLOUD_PREFIX = "/cloud";

/** 必须在 `openApp` 之后调用：`page.url()` 在 goto 之前是 `about:blank`，那时 origin 是 "null" */
export function cloudBaseUrl(page: Page): string {
  const origin = new URL(page.url()).origin;
  if (!origin.startsWith("http")) {
    throw new Error(`cloudBaseUrl 要在 openApp 之后调用，现在页面在 ${page.url()}`);
  }
  return `${origin}${CLOUD_PREFIX}`;
}

export interface CloudStub {
  cloud: FakeCloud;
  /** 浏览器真发出去的那些发（方法 + pathname + **整条 url**），按发生顺序 */
  hits(): { method: string; path: string; url: string }[];
  restHits: () => { method: string; path: string; url: string }[];
  objectHits: () => { method: string; path: string; url: string }[];
  authHits: () => { method: string; path: string; url: string }[];
}

const byPath = (hits: { method: string; path: string; url: string }[], needle: string) =>
  hits.filter((h) => h.path.includes(needle));

/**
 * `shared`＝**两台共用同一朵云**时把第一台那份传进来（F6：两台同时搬同一本）。
 * 不给它，两次调用各自 `createFakeCloud()`＝两朵互不相干的云——判据量的就成了"两台各自的云"，
 * 而 F6 要量的恰恰是"共享的那一份有没有被谁改动"。命中计数仍然**各页各算**（`hits` 是每个调用自己的）。
 */
export async function stubCloud(page: Page, opts: FakeCloudOptions = {}, shared?: FakeCloud): Promise<CloudStub> {
  const cloud = shared ?? createFakeCloud(opts);
  const hits: { method: string; path: string; url: string }[] = [];

  await page.route((url) => url.pathname.startsWith(`${CLOUD_PREFIX}/`), async (route) => {
    const req = route.request();
    // `url` 是整条（带查询串）：`pathname` 把 `?kind=eq.summaries` 剥掉了，判"这一发列的是哪一类"
    // 只看 path 会退化成"三发都算撞过 cloud_data"（坑 147）
    hits.push({ method: req.method(), path: new URL(req.url()).pathname, url: req.url() });
    const res = await cloud.fetchImpl(req.url(), {
      method: req.method(),
      headers: await req.allHeaders(),
      // 用 **Buffer** 而不是 `postData()`：写腿传上去的是原文字节（epub 是二进制），
      // 按字符串接会先过一次字符解码——那副"看着像文本"的样子正好是坑 79 那一族
      body: (req.postDataBuffer() as unknown as BodyInit) ?? undefined,
    });
    const headers: Record<string, string> = { "Cross-Origin-Resource-Policy": "cross-origin" };
    res.headers.forEach((value, name) => { headers[name] = value; });
    try {
      await route.fulfill({ status: res.status, body: Buffer.from(await res.arrayBuffer()), headers });
    } catch {
      // 页面在回包前就跳走了（例如导入完重渲染）：桩发不出去是正常现象，
      // 让它抛出会把绿在用例上的判据砸红（同 `fixtures/backend.ts:43` 那条）
    }
  });

  return {
    cloud,
    hits: () => hits.slice(),
    restHits: () => byPath(hits, "/rest/v1/"),
    objectHits: () => byPath(hits, "/storage/v1/"),
    authHits: () => byPath(hits, "/auth/v1/"),
  };
}

/** 假账号：抄 `fake-cloud.ts` 里那一只出处（spec 里手抄过一次密码就会跟着漂） */
export const CLOUD_ACCOUNT = { email: FAKE_ACCOUNT.email, password: FAKE_ACCOUNT.password };
/** 这枚账号在表里的 `owner_id` 就是它——界面上的「我传的」按这个值认（㉚㉜） */
export const CLOUD_ACCOUNT_SUB = FAKE_ACCOUNT.sub;

export type { FakeBook, FakeCloud };
export { fakeBook } from "../../src/cloud/fake-cloud";
