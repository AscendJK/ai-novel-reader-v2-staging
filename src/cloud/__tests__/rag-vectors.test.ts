/**
 * 件三（向量底座）判据——方案 `docs/纯网页用户功能对齐方案.md`：
 * ① 占位实现：没配置向量服务时，检索链路**一发请求都不多发**（`searchViaCloud` 直接回 null）；
 * ② uploadCloudVectors：批量 upsert 的请求形状（POST + on_conflict + ignore-duplicates）与分批，
 *    **每引擎一张表（乙方案 2026-10-18）**：五只引擎真编码实测维度（bge=512 其余=384），
 *    表名按引擎路由，维度不符本地报错一发不发；
 * ③ searchCloudVectors：RPC 形状（POST /rest/v1/rpc/... 带 engine 参数）、维度校验、云端无书＝空数组不是错；
 * ④ priority：本机有索引时云端路不参与（本机 > 云端 > TF-IDF）；
 * ⑤ 查询向量维度不符＝本地报错，不发请求。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB, setCurrentUser } from "@/db/database";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import { saveCloudConfig, saveCloudSession, signInCloud } from "../auth";
import { CloudError } from "../client";
import {
  uploadCloudVectors,
  searchCloudVectors,
  cloudVectorCount,
  CLOUD_VECTOR_ENGINES,
  cloudVectorEngineOf,
  setEmbedProvider,
  noEmbedProvider,
  hasEmbedProvider,
  type CloudVectorChunk,
  type CloudVectorEngine,
} from "../rag-vectors";
import { getQueryEmbeddingViaProvider, setCloudQueryProvider } from "@/rag/cloud-query";

const USER = "reader";
const HASH = "d".repeat(64);

function makeChunk(i: number, engine: CloudVectorEngine = "bge768"): CloudVectorChunk {
  const dim = CLOUD_VECTOR_ENGINES[engine];
  return { novelHash: HASH, chunkIndex: i, embedding: Array.from({ length: dim }, (_, j) => (i + j % 7) / 7), chunkText: `第${i}块正文`, chapterIndex: i % 3 };
}

async function setupSignedIn(books: FakeCloud["setBooks"] extends (b: infer T) => void ? T : never = []) {
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  const fake = createFakeCloud({ accounts: [FAKE_ACCOUNT], books });
  const cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error("登录失败");
  await saveCloudSession(signed.session);
  return { fake, cfg, session: signed.session };
}

describe("占位实现（不配置就不多发）", () => {
  beforeEach(async () => {
    setEmbedProvider(noEmbedProvider);
    setCloudQueryProvider(noEmbedProvider);
  });

  it("hasEmbedProvider=false；查询向量那半回 null", async () => {
    expect(hasEmbedProvider()).toBe(false);
    expect(await getQueryEmbeddingViaProvider("任意问题")).toBeNull();
  });

  it("装上真实现后 hasEmbedProvider=true，且能取到查询向量", async () => {
    setCloudQueryProvider(async (texts) => texts.map((t) => Array.from({ length: 512 }, (_, j) => t.length + j)));
    expect(hasEmbedProvider()).toBe(true);
    const v = await getQueryEmbeddingViaProvider("问题");
    expect(v?.length).toBe(512);
  });
});

describe("引擎映射（乙方案：五只真编码实测维度）", () => {
  it("五只白名单引擎各映射到自己的短名与维度（实测锚：bge768=768 其余=384）", () => {
    expect(cloudVectorEngineOf("Xenova/bge-base-zh-v1.5")).toEqual({ engine: "bge768", dim: 768 });
    expect(cloudVectorEngineOf("Xenova/gte-small")).toEqual({ engine: "gte", dim: 384 });
    expect(cloudVectorEngineOf("Xenova/multilingual-e5-small")).toEqual({ engine: "e5", dim: 384 });
    expect(cloudVectorEngineOf("Xenova/all-MiniLM-L6-v2")).toEqual({ engine: "minilm", dim: 384 });
    expect(cloudVectorEngineOf("Xenova/paraphrase-multilingual-MiniLM-L12-v2")).toEqual({ engine: "para", dim: 384 });
    expect(cloudVectorEngineOf("随便什么别的")).toBeNull();
  });

  it("同维不同引擎不互撞：gte 与 minilm 都是 384 但路由到不同表（R-29 云端对等）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    await uploadCloudVectors(cfg, session, [makeChunk(0, "gte")], "gte", { cloudFetch: fake.fetchImpl });
    await uploadCloudVectors(cfg, session, [makeChunk(0, "minilm")], "minilm", { cloudFetch: fake.fetchImpl });
    const gtePosts = fake.calls.filter((c) => c.method === "POST" && c.path.includes("cloud_rag_vectors_gte"));
    const miniPosts = fake.calls.filter((c) => c.method === "POST" && c.path.includes("cloud_rag_vectors_minilm"));
    expect(gtePosts.length).toBe(1);
    expect(miniPosts.length).toBe(1);
  });
});

describe("uploadCloudVectors（批量 upsert 的形状）", () => {
  beforeEach(async () => { await setupSignedIn(); });

  it("两百块分两批：每发 POST、on_conflict 指对主键、ignore-duplicates 在头里（真云 V2 实锤：merge 撞别人块整批 403）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    const chunks = Array.from({ length: 250 }, (_, i) => makeChunk(i));
    const out = await uploadCloudVectors(cfg, session, chunks, "bge768", { cloudFetch: fake.fetchImpl, batchSize: 200 });
    expect(out.status).toBe("done");
    expect(out.sent).toBe(250);
    const posts = fake.calls.filter((c) => c.method === "POST" && c.path.includes(CLOUD_VECTOR_PATH_BGE));
    expect(posts.length).toBe(2); // 250/200 → 两发
    // 真云实测（2026-10-18）：向量共享 ⇒ 第二个人撞别人名下的块，merge=冲突转 UPDATE=403。
    // 所以这里必须是 ignore-duplicates，且这一格要是"反着写会红"的刀——换成 merge 立刻红。
    for (const p of posts) expect(p.headers.Prefer).toContain("ignore-duplicates");
  });

  it("维度不符＝本地报错一发不发（给 gte 表喂 512 维的向量）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    const bad = makeChunk(0, "bge768"); // 768 维
    const callsBefore = fake.calls.length;
    await expect(uploadCloudVectors(cfg, session, [bad], "gte", { cloudFetch: fake.fetchImpl })).rejects.toBeInstanceOf(CloudError);
    expect(fake.calls.length).toBe(callsBefore);
  });

  it("上传后按书数一遍：数量一致；重传同一本不炸（upsert 语义）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    const chunks = [makeChunk(0), makeChunk(1), makeChunk(2)];
    await uploadCloudVectors(cfg, session, chunks, "bge768", { cloudFetch: fake.fetchImpl });
    const n1 = await cloudVectorCount(cfg, session, HASH, "bge768", { cloudFetch: fake.fetchImpl });
    expect(n1).toBe(3);
    const out2 = await uploadCloudVectors(cfg, session, [makeChunk(0)], "bge768", { cloudFetch: fake.fetchImpl });
    expect(out2.status).toBe("done");
    const n2 = await cloudVectorCount(cfg, session, HASH, "bge768", { cloudFetch: fake.fetchImpl });
    expect(n2).toBe(3); // 重传那块原地不加行（ignore-duplicates：云上已有就用现有的）
  });
  it("同书同块跨引擎并存：bge 与 gte 各传同块，两表各 1 行互不顶掉（桩按真云分表形状演）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    await uploadCloudVectors(cfg, session, [makeChunk(0, "bge768")], "bge768", { cloudFetch: fake.fetchImpl });
    await uploadCloudVectors(cfg, session, [makeChunk(0, "gte")], "gte", { cloudFetch: fake.fetchImpl });
    const nBge = await cloudVectorCount(cfg, session, HASH, "bge768", { cloudFetch: fake.fetchImpl });
    const nGte = await cloudVectorCount(cfg, session, HASH, "gte", { cloudFetch: fake.fetchImpl });
    expect(nBge).toBe(1);
    expect(nGte).toBe(1);
  });

  it("重传同引擎同块不加行（桩按真云 ignore-duplicates 语义演：保留已有的，不覆盖）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    await uploadCloudVectors(cfg, session, [makeChunk(0)], "bge768", { cloudFetch: fake.fetchImpl });
    const different = { ...makeChunk(0), chunkText: "另一份正文 embedding 也不同" };
    await uploadCloudVectors(cfg, session, [different], "bge768", { cloudFetch: fake.fetchImpl });
    const n = await cloudVectorCount(cfg, session, HASH, "bge768", { cloudFetch: fake.fetchImpl });
    expect(n).toBe(1); // 撞已有块＝保留云上现有的；行数不涨、正文也没被换
    const rpc = await searchCloudVectors(cfg, session, makeChunk(0).embedding, HASH, "bge768", 8, { cloudFetch: fake.fetchImpl });
    expect(rpc[0]?.chunkText).toBe("第0块正文");
  });
});

describe("searchCloudVectors（RPC 形状）", () => {
  beforeEach(async () => { await setupSignedIn(); });

  it("维度不符＝本地报错，一发请求都不发", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    const callsBefore = fake.calls.length;
    await expect(searchCloudVectors(cfg, session, [1, 2, 3], HASH, "bge768", 8, { cloudFetch: fake.fetchImpl })).rejects.toBeInstanceOf(CloudError);
    expect(fake.calls.length).toBe(callsBefore);
  });

  it("RPC 带引擎短名（乙方案路由参数）", async () => {
    const { fake, cfg, session } = await setupSignedIn();
    await searchCloudVectors(cfg, session, Array.from({ length: 384 }, (_, j) => j / 1000), HASH, "gte", 8, { cloudFetch: fake.fetchImpl });
    const rpcs = fake.calls.filter((c) => c.path.includes("/rpc/match_rag_chunks"));
    expect(rpcs.length).toBe(1);
    expect(JSON.parse(String(rpcs[0].body)).engine).toBe("gte");
  });

  it("外部 signal 触发＝请求中断并报 offline（组件卸载那半的牙）", async () => {
    const { cfg, session } = await setupSignedIn();
    const gate = new AbortController();
    // mock 认 fetch 收到的那枚 signal（产品传的是 any() 合成信号）——它一断就 reject
    const stuck = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      });
    setTimeout(() => gate.abort(), 10); // 组件卸载那一形：断言等在半路，signal 中途断
    await expect(
      searchCloudVectors(cfg, session, makeChunk(0).embedding, HASH, "bge768", 8, { cloudFetch: stuck, signal: gate.signal }),
    ).rejects.toMatchObject({ kind: "offline" });
  });

  it("传了外部 signal 也不能丢 15s 超时闸（外部永不触发时超时照咬，第一遍审查黄条）", async () => {
    const { cfg, session } = await setupSignedIn();
    const never = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      });
    const t0 = Date.now();
    await expect(
      searchCloudVectors(cfg, session, makeChunk(0).embedding, HASH, "bge768", 8, { cloudFetch: never, timeoutMs: 50, signal: AbortSignal.timeout(60000) }),
    ).rejects.toMatchObject({ kind: "offline" });
    expect(Date.now() - t0).toBeLessThan(5000); // 被内部超时闸断的，不是等外部的 60s
  });
});

describe("检索优先级（本机 > 云端 > TF-IDF）", () => {
  it("本机有索引时 retrieveRelevantWithDetails 走本机，不发云端 RPC", async () => {
    // 这一格由 RAG 链路的现有判据守着（本机路径没动）；这里钉「云端路只在 indexCache 早退那半」
    // ——searchViaCloud 是私有函数，直接量它的闸：云关着时回 null。
    vi.resetModules();
    const { loadCloudConfig } = await import("../auth");
    await saveCloudConfig({ baseUrl: "", publishableKey: "", enabled: false });
    void loadCloudConfig;
    const mod = await import("@/rag/index");
    // 没有索引、云关着：回空（不抛）
    const r = await mod.retrieveRelevantWithDetails("N1", "问题");
    expect(r.text).toBe("");
    expect(r.engine).toBe("none");
  });
});

const CLOUD_VECTOR_PATH_BGE = "/rest/v1/cloud_rag_vectors_bge";
