/**
 * 第四轮审查 E2／E3／E4 的判据（2026-10-15）。
 *
 * 三条都是"云端那一发回的东西与代码读出来的意思不一致"：
 * - **E2**：`JSON.parse(text || "[]")` 把「200 却回空正文」与「云上确实没这一格」合成一件事。
 *   下游据此判"云上没东西"，退仓链会把它读成"要摘的格全交回来了"⇒ 划账、那句"下次同步再说"永不兑现。
 * - **E3**：配额闸只累加"有限值的 `size_bytes`"，没记录大小的行按 0 算 ⇒ 实际已过线仍放行。
 * - **E4**：幂等问话（`findCloudBookByHash`）不带 `status` 过滤，而书架列表带 `status=eq.ok` ⇒
 *   一行 `status≠ok` 时写腿判"云端已有，没重传"，而书架上看不见这本。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { createFakeCloud, fakeBook } from "../fake-cloud";
import {
  CloudError,
  dropCloudCells,
  fetchCloudUsageBytes,
  findCloudBookByHash,
  listCloudBooks,
  listCloudData,
  type CloudConfig,
  type CloudFetch,
  type CloudSession,
} from "../client";
import { saveCloudConfig, signInCloud, saveCloudSession } from "../auth";
import { sha256HexPure } from "../content-hash";
import { CLOUD_FILE_BLOCK_BYTES, pushBookToCloud, type CloudWriteTarget } from "../write";

const USER = "shaper";
const BODY_A = "第一章 山洞\n第二章 韩立\n";
const MB = 1024 * 1024;
let fake: ReturnType<typeof createFakeCloud>;
let cfg: CloudConfig;
let session: CloudSession;
const hashOf = (t: string) => sha256HexPure(new TextEncoder().encode(t));

/** 只回**空正文**的假云：真云无行时回的是 `[]`（非空），空正文是"这一发没拿到东西" */
const emptyBodyFetch = (async () => new Response("", { status: 200 })) as unknown as CloudFetch;

function target(novelId: string, title: string, text: string): CloudWriteTarget {
  return {
    novelId, title, author: null, fileName: `${title}.txt`, fileFormat: "txt",
    totalChars: text.length, chapterCount: 2,
    bytes: new Blob([text], { type: "text/plain" }),
  };
}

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

describe("E2｜空正文不是「没有数据」", () => {
  it("列目录：200 但正文为空 ⇒ 抛错，不许读成「云上一本书都没有」", async () => {
    await expect(listCloudBooks(cfg, session, { cloudFetch: emptyBodyFetch }))
      .rejects.toBeInstanceOf(CloudError);
  });

  it("列六类小数据：200 但正文为空 ⇒ 抛错（退仓那条链靠它判「云上没这一格」）", async () => {
    await expect(listCloudData(cfg, session, "notes", { cloudFetch: emptyBodyFetch }))
      .rejects.toBeInstanceOf(CloudError);
  });

  it("幂等问话：200 但正文为空 ⇒ 抛错，不许读成「云端没有这一本」", async () => {
    await expect(findCloudBookByHash(cfg, session, hashOf(BODY_A), { cloudFetch: emptyBodyFetch }))
      .rejects.toBeInstanceOf(CloudError);
  });

  it("用量那把尺：200 但正文为空 ⇒ 抛错，不许读成「已用 0」", async () => {
    await expect(fetchCloudUsageBytes(cfg, session, { cloudFetch: emptyBodyFetch }))
      .rejects.toBeInstanceOf(CloudError);
  });

  it("摘格那一发：200 但正文为空 ⇒ 抛错，不许读成「交回 0 行」（那等于「摘没摘掉」不可判）", async () => {
    await expect(dropCloudCells(cfg, session, "notes", [hashOf(BODY_A)], { cloudFetch: emptyBodyFetch }))
      .rejects.toBeInstanceOf(CloudError);
  });
});

describe("E4｜幂等问话要认 status", () => {
  it("问话带 `status=eq.ok`（与书架列表同口径）", async () => {
    await findCloudBookByHash(cfg, session, hashOf(BODY_A), { cloudFetch: fake.fetchImpl });
    const q = fake.calls.find((c) => c.path.includes("/rest/v1/cloud_books") && c.method === "GET");
    expect(q?.url ?? "", "问话没有按 ok 过滤 ⇒ 一行「下架」的云端行会让写腿判「已有，没重传」，而书架上看不见它").toContain("status=eq.ok");
  });

  it("云上那一行不是 ok（下架）⇒ 问话回 null：这一本没在云上，该走上传把它救回来", async () => {
    fake.setBooks([fakeBook({ content_hash: hashOf(BODY_A), title: "被下架的", body: BODY_A, status: "down" })]);
    const hit = await findCloudBookByHash(cfg, session, hashOf(BODY_A), { cloudFetch: fake.fetchImpl });
    expect(hit, "下架的行被当成了「云端已有这一本」").toBeNull();
  });
});

describe("E3｜配额闸要把「算不准」的那些行也算进去", () => {
  /** 用量那一发换成脚本化的行；其余照假云走 */
  const withUsage = (rows: Array<{ size_bytes: number | null }>) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET").toUpperCase() === "GET" && url.includes("select=size_bytes")) {
        return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return fake.fetchImpl(input as never, init);
    }) as unknown as CloudFetch;

  it("已知的行没到线、但另有一行没记录大小 ⇒ 不许放行（旧算法按 0 算就放过去了）", async () => {
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), {
      cloudFetch: withUsage([{ size_bytes: 500 * MB }, { size_bytes: null }]),
    });
    expect(outcome, "一行没记录大小的云端行被当成 0，于是 500MB + 这一本 判成没过 800MB 的线").toMatchObject({
      status: "queued",
      reason: "quota",
    });
  });

  it("回执要把「按最大的一本估」说出来，不许报一个假装精确的数", async () => {
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), {
      cloudFetch: withUsage([{ size_bytes: 500 * MB }, { size_bytes: null }]),
    });
    const { cloudReceiptText } = await import("../write");
    expect(cloudReceiptText(outcome, "甲") ?? "").toContain("估");
  });

  it("对照臂：一行也不少、体积没到线 ⇒ 照常传上去（不许因为这条改动就一律拒写）", async () => {
    fake.setBooks([fakeBook({ content_hash: hashOf("别的书"), title: "小书", body: "小", size_bytes: 1 * MB })]);
    const outcome = await pushBookToCloud(target("n1", "甲", BODY_A), { cloudFetch: fake.fetchImpl });
    expect(outcome).toMatchObject({ status: "uploaded" });
    expect(CLOUD_FILE_BLOCK_BYTES).toBeGreaterThan(0);
  });
});
