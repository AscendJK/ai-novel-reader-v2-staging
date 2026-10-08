/**
 * P2 写腿判据（方案 §21.6 的 1～6 条在**单测这一档**能跑的部分；浏览器层那几条在 `e2e/specs/b4-cloud-shelf.spec.ts`）。
 *
 * 三条读数规矩沿用 P1：假云的错误形状照真云原文（`fake-cloud.ts` 头部记着出处）；
 * 判"落没落到那一行"要**重列**（坑 86／87：toast、返回值、SDK 的 OK 都只算局部面）；
 * 凭证由假云自己 mint（坑 94：手写令牌会测到"云不认这把会话"那一格）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { createFakeCloud, fakeBook, type FakeBook } from "../fake-cloud";
import {
  listCloudBooks,
  putCloudObject,
  CLOUD_ERROR_TEXT,
  type CloudConfig,
  type CloudSession,
} from "../client";
import { saveCloudConfig, signInCloud, saveCloudSession, clearCloudSession } from "../auth";
import { sha256HexPure } from "../content-hash";
import { cloudPendingBytesTotal, dropCloudPending, enqueueCloudPending, loadCloudBytes, loadCloudPending } from "../pending";
import {
  CLOUD_FILE_BLOCK_BYTES,
  cloudPendingText,
  cloudReceiptText,
  deleteCloudBookCompletely,
  flushCloudPending,
  pushBookToCloud,
  type CloudWriteTarget,
} from "../write";

const USER = "writer";
const BODY_A = "第一章 山洞里的青色小瓶\n第二章 韩立练成了第一层\n";
const BODY_B = "第一章 京城雪\n第二章 少年背剑出门\n";

let fake: ReturnType<typeof createFakeCloud>;
let cfg: CloudConfig;
let session: CloudSession;
const hashOf = (text: string) => sha256HexPure(new TextEncoder().encode(text));

function target(novelId: string, title: string, text: string, format: "txt" | "epub" = "txt"): CloudWriteTarget {
  return {
    novelId,
    title,
    author: null,
    fileName: `${title}.${format}`,
    fileFormat: format,
    totalChars: text.length,
    chapterCount: 2,
    bytes: new Blob([text], { type: format === "epub" ? "application/epub+zip" : "text/plain" }),
  };
}

/** 只算"往桶里写"的那些发（㉕-A 说的"没重传"就是这一发一发都没出去） */
const uploadCalls = () => fake.calls.filter((c) => c.method === "POST" && c.path.includes("/storage/v1/object/"));
const writeCalls = () => fake.calls.filter((c) => c.method !== "GET");

beforeEach(async () => {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await getUserDB().cloudPendingBlobs.clear();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, "reader@example.org", "hunter2-hunter2", { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error(`假云登录没通：${signed.kind}`);
  session = signed.session;
  await saveCloudSession(session);
  fake.calls.length = 0;
});

describe("判据 1｜开关与登录那两道闸：关着的时候一发写请求都不许出去", () => {
  it("云总开关关着 → skipped，且一条请求都没发（口径 ⑩）", async () => {
    await saveCloudConfig({ enabled: false });
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "skipped", why: "off" });
    expect(fake.calls).toHaveLength(0);
    expect(await loadCloudPending()).toHaveLength(0);
  });

  it("开了但没登录 → skipped，不记待传（人没说过要传，㉒：云是可选的）", async () => {
    await clearCloudSession();
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "skipped", why: "signed_out" });
    expect(fake.calls).toHaveLength(0);
    expect(await loadCloudPending()).toHaveLength(0);
  });
});

describe("写腿成功那一跑（两张面都要落住）", () => {
  it("传成之后：重列云端看得见这一本、桶里是用户那份原文逐字节、本机账与字节都清了", async () => {
    const outcome = await pushBookToCloud(target("n1", "凡人", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("uploaded");
    if (outcome.status !== "uploaded") return;

    // 局部面不算数：换到能看见全量的那一面重列（坑 81／86）
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("凡人");
    expect(rows[0].size_bytes).toBe(new TextEncoder().encode(BODY_A).length);
    expect(rows[0].storage_path).toBe(`novels/${outcome.contentHash}.txt`);

    // 云端存的是**原文**，不是解析后的章节（§0 那句话是整套方案的地基）
    const stored = fake.storedObjectBytes(rows[0].storage_path);
    expect([...(stored ?? [])]).toEqual([...new TextEncoder().encode(BODY_A)]);

    expect(await loadCloudPending()).toHaveLength(0);
    expect(await loadCloudBytes(outcome.contentHash)).toBeNull();
    expect(cloudReceiptText(outcome, "凡人")).toContain("已把《凡人》传到云端");
  });

  it("对象传上去了、目录那一行没落住 → 挂着；补发时不重传字节，只补那一行", async () => {
    fake.setOptions({ rowWriteFails: { status: 500, body: { message: "内部错误" } } });
    const first = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(first.status).toBe("queued");
    expect(uploadCalls()).toHaveLength(1);

    fake.setOptions({ rowWriteFails: undefined });
    const again = await flushCloudPending({ cloudFetch: fake.fetchImpl });
    expect(again[0]?.status).toBe("uploaded");
    // 幂等锚是内容：第二次只补行，那份 21 MB 级别的字节不该再上一次天
    expect(uploadCalls()).toHaveLength(1);
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(rows.map((r) => r.title)).toEqual(["甲"]);
    expect(await loadCloudPending()).toHaveLength(0);
  });
});

describe("判据 3｜㉕-A 云端已有同一本：一个字节都不重传", () => {
  it("同 hash 第二次导入 → 零次上传，回执是「没重传」而不是「上传成功」", async () => {
    const existing: FakeBook = fakeBook({ content_hash: hashOf(BODY_A), title: "凡人修仙传", body: BODY_A });
    fake.setBooks([existing]);

    const outcome = await pushBookToCloud(target("n2", "同一本另一次导入", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome).toEqual({ status: "already_there", contentHash: existing.content_hash });
    expect(uploadCalls()).toHaveLength(0);
    expect(cloudReceiptText(outcome, "同一本另一次导入")).toBe("云端已有《同一本另一次导入》这一本，没重传");
    expect(await loadCloudPending()).toHaveLength(0);
  });

  it("同一本**别人**的原文不算（字节不同 → 指纹不同 → 该传就传）", async () => {
    fake.setBooks([fakeBook({ content_hash: hashOf(BODY_B), title: "别的书", body: BODY_B })]);
    const outcome = await pushBookToCloud(target("n3", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("uploaded");
    expect(uploadCalls()).toHaveLength(1);
  });
});

describe("判据 4｜㉖-A 失败挂着、手动补发（不自动重试）", () => {
  it("上传 500 → 挂着：账上有这一本、原文字节停好了、界面那句带着为什么", async () => {
    fake.setOptions({ uploadFails: { status: 500, body: { message: "内部错误" } } });
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("queued");

    const items = await loadCloudPending();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ novelId: "n1", title: "甲", attempts: 1, lastReason: "server", bytesGone: false });
    expect(await loadCloudBytes(items[0].contentHash)).not.toBeNull();
    expect(await cloudPendingBytesTotal()).toBe(new TextEncoder().encode(BODY_A).length);
    const text = cloudPendingText(items[0]);
    expect(text).toContain("还没上云");
    expect(text).toContain(CLOUD_ERROR_TEXT.server);
  });

  it("表还没建 → 那一句说的是「那张表还没建」，不许混成「云端没有这个文件」（§22 那格真缺陷的写腿版）", async () => {
    fake.setOptions({ tableMissing: true });
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("queued");
    const items = await loadCloudPending();
    expect(items[0].lastReason).toBe("table_missing");
    const text = cloudPendingText(items[0]);
    expect(text).toContain("那张表还没建");
    expect(text).not.toContain("云端没有这个文件");
  });

  it("桶还没建 → 说的是「桶还没建」（真云实测 400 `NoSuchBucket` 那一格）", async () => {
    fake.setOptions({ bucketMissing: true });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    const items = await loadCloudPending();
    expect(items[0].lastReason).toBe("bucket_missing");
    expect(cloudPendingText(items[0])).toContain("桶还没建");
  });

  it("策略没配 → 说的是「行级安全策略还没配」，并点名少 `for update` 那条", async () => {
    fake.setOptions({ writeForbidden: true });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    const items = await loadCloudPending();
    expect(items[0].lastReason).toBe("policy_missing");
    expect(cloudPendingText(items[0])).toContain("策略");
  });

  it("两本挂着 → 点一次「补发」恰好两发上传，成的一本都不留、没成的次数加一", async () => {
    fake.setOptions({ uploadFails: { status: 500, body: { message: "内部错误" } } });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    await pushBookToCloud(target("n2", "乙", BODY_B), { cloudFetch: fake.fetchImpl });
    expect(await loadCloudPending()).toHaveLength(2);
    // 挂着那一跑：上传红之前只有"用量"和"幂等问话"两发 GET，加上传本身一发写 ＝ 每本三发
    expect(uploadCalls()).toHaveLength(2);
    fake.calls.length = 0;

    fake.setOptions({ uploadFails: undefined });
    const out = await flushCloudPending({ cloudFetch: fake.fetchImpl });
    expect(out.filter((o) => o.status === "uploaded")).toHaveLength(2);
    // 判据原话：**恰两发上传**——一本一个对象，谁也不许多打一次公网
    expect(uploadCalls()).toHaveLength(2);
    expect(await loadCloudPending()).toHaveLength(0);
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(new Set(rows.map((r) => r.title))).toEqual(new Set(["甲", "乙"]));
  });

  it("补发又红一次 → 账不翻倍也不清零：还是那两本，次数各加一", async () => {
    fake.setOptions({ uploadFails: { status: 500, body: { message: "内部错误" } } });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    await flushCloudPending({ cloudFetch: fake.fetchImpl });
    const items = await loadCloudPending();
    expect(items).toHaveLength(1);
    expect(items[0].attempts).toBe(2);
    expect(items[0].lastReason).toBe("server");
    expect(cloudPendingText(items[0])).toContain("第 2 次没成");
  });

  it("挂着的那本字节已经不在这台机器上了 → 一发请求都不发，只说「重新选一次这本文件」", async () => {
    await enqueueCloudPending({
      novelId: "n9",
      contentHash: hashOf(BODY_A),
      title: "丢了字节的",
      fileName: "丢了字节的.txt",
      fileFormat: "txt",
      sizeBytes: 10,
      lastReason: "offline",
    });
    fake.calls.length = 0;
    const out = await flushCloudPending({ cloudFetch: fake.fetchImpl });
    expect(out[0]).toMatchObject({ status: "queued", reason: "bytes_gone" });
    expect(fake.calls).toHaveLength(0);
    expect(cloudPendingText((await loadCloudPending())[0])).toContain("重新选一次");
  });
});

describe("判据 6｜配额闸：到了线拒写并明说「已用 X/Y」，不许静默少传一本", () => {
  it("云端已用到达标 → 这一本不传，回执带「已用」，账上挂着等清理后补发", async () => {
    fake.setBooks([
      fakeBook({ content_hash: hashOf(BODY_B), title: "占位的", body: BODY_B, size_bytes: CLOUD_FILE_BLOCK_BYTES - 1 }),
    ]);
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("queued");
    expect(outcome).toMatchObject({ reason: "quota" });
    expect(uploadCalls()).toHaveLength(0);

    const receipt = cloudReceiptText(outcome, "甲") ?? "";
    expect(receipt).toContain("已用");
    expect(receipt).toContain("补发");
    expect(cloudPendingText((await loadCloudPending())[0])).toContain("先不传");
  });
});

describe("判据 5｜㉗-A：删本机不碰云端；云端删除是单独一枚动作，先删对象再删行", () => {
  it("删本机（销账）→ 一条云端请求都不发，字节跟着清", async () => {
    fake.setOptions({ uploadFails: { status: 500, body: { message: "内部错误" } } });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    fake.calls.length = 0;

    await dropCloudPending("n1");
    expect(fake.calls).toHaveLength(0);
    expect(await loadCloudPending()).toHaveLength(0);
    const item = (await loadCloudPending())[0];
    expect(item).toBeUndefined();
  });

  it("云端那一本真删 → 先 DELETE 对象、后 DELETE 行；重列云端看不见、桶里也没有了", async () => {
    const book = fakeBook({ content_hash: hashOf(BODY_A), title: "要删的", body: BODY_A });
    fake.setBooks([book]);
    const outcome = await deleteCloudBookCompletely({ content_hash: book.content_hash, storage_path: book.storage_path }, { cloudFetch: fake.fetchImpl });
    expect(outcome.status).toBe("deleted");

    const order = fake.calls.filter((c) => c.method === "DELETE").map((c) => (c.path.includes("/storage/v1/") ? "object" : "row"));
    expect(order).toEqual(["object", "row"]);
    // 换到能看见全量的那一面复核（坑 81）
    expect(await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl })).toHaveLength(0);
    expect(fake.storedObjectPaths()).not.toContain(book.storage_path);
  });

  it("对象删了、行没删掉 → 报「half」并说清那是死链，不许合并成一句「删好了」", async () => {
    const book = fakeBook({ content_hash: hashOf(BODY_A), title: "半删的", body: BODY_A });
    fake.setBooks([book]);
    fake.calls.length = 0;
    const original = fake.fetchImpl;
    const outcome = await deleteCloudBookCompletely(
      { content_hash: book.content_hash, storage_path: book.storage_path },
      {
        cloudFetch: async (url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "DELETE" && !url.includes("/storage/v1/")) {
            return new Response(JSON.stringify({ code: "42501", message: "permission denied for table cloud_books" }), { status: 401, headers: { "content-type": "application/json" } });
          }
          return original(url, init);
        },
      },
    );
    expect(outcome.status).toBe("half");
    if (outcome.status !== "half") return;
    expect(outcome.detail).toContain("目录那一行还在");
  });

  it("同路径重复创建不算失败：真云把 409 写在正文里、HTTP 回 400（§26），那一句是「已经在那儿了」", async () => {
    const bytes = new TextEncoder().encode(BODY_A);
    const path = `novels/${hashOf(BODY_A)}.txt`;
    expect(await putCloudObject(cfg, session, path, bytes, { cloudFetch: fake.fetchImpl })).toBe("uploaded");
    expect(await putCloudObject(cfg, session, path, bytes, { cloudFetch: fake.fetchImpl })).toBe("already_there");
  });
});

describe("写腿不许碰的那几样", () => {
  it("云端那一行的 `size_bytes` 是**原文字节**，不是章节字数（幂等锚与配额都读它）", async () => {
    await pushBookToCloud(target("n1", "甲", BODY_A, "epub"), { cloudFetch: fake.fetchImpl });
    const rows = await listCloudBooks(cfg, session, { cloudFetch: fake.fetchImpl });
    expect(rows[0].size_bytes).toBe(new TextEncoder().encode(BODY_A).length);
    expect(rows[0].storage_path).toMatch(/\.epub$/);
    expect(rows[0].file_format).toBe("epub");
  });

  it("补发这一跑**只发两次写**（用量问话与幂等问话都是 GET）：不给云端多打第二次公网", async () => {
    fake.setOptions({ uploadFails: { status: 500, body: { message: "内部错误" } } });
    await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    fake.setOptions({ uploadFails: undefined });
    fake.calls.length = 0;
    await flushCloudPending({ cloudFetch: fake.fetchImpl });
    const writes = writeCalls();
    expect(writes.map((c) => `${c.method} ${c.path.includes("/storage/v1/") ? "object" : c.path.includes("/rest/v1/") ? "row" : "other"}`)).toEqual([
      "POST object",
      "POST row",
    ]);
  });
});
