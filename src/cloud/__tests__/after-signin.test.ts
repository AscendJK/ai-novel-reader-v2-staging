import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB, getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel, setNovelContentHash, saveNote } from "@/db/repositories";
import { createFakeCloud, FAKE_ACCOUNT, type FakeCloud } from "../fake-cloud";
import { saveCloudConfig, signInCloud, saveCloudSession } from "../auth";
import type { CloudConfig } from "../client";
import { noteUnsent, loadUnsent } from "../unsent";
import { clearCellSchedule } from "../cell";
import { reconcileCloudAfterSignIn } from "../after-signin";

const USER = "after-signin-user";
const HASH = "a".repeat(64);
const NOW = Date.parse("2026-10-21T08:00:00.000Z");

let fake: FakeCloud;
let cfg: CloudConfig;

async function seed() {
  await saveNovel({
    id: "N1", title: "一本", fileName: "一本.txt", fileFormat: "txt",
    totalChars: 10, createdAt: NOW, updatedAt: NOW,
    chapters: [{ id: "N1-ch0", novelId: "N1", index: 0, title: "第1章", content: "正文", startOffset: 0, endOffset: 2 }],
  } as never);
  await setNovelContentHash("N1", HASH);
  await saveNote({
    id: "n1", novelId: "N1", chapterId: "N1-ch0", chapterIndex: 0, chapterTitle: "第1章",
    content: "登录后要补上去的笔记", source: "user", createdAt: NOW, updatedAt: NOW,
  } as never);
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  await sharedDB.settings.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  await getUserDB().notes.clear();
  clearCellSchedule();
  fake = createFakeCloud({ books: [] });
  cfg = await saveCloudConfig({ baseUrl: fake.baseUrl, publishableKey: fake.key, enabled: true });
  const signed = await signInCloud(cfg, FAKE_ACCOUNT.email, FAKE_ACCOUNT.password, { cloudFetch: fake.fetchImpl });
  if (!signed.ok) throw new Error("假云登录没通");
  await saveCloudSession(signed.session);
  globalThis.fetch = fake.fetchImpl as unknown as typeof fetch;
  fake.calls.length = 0;
});

describe("登录后先拉后补", () => {
  it("没有待补账 ⇒ 零公网请求（普通登录不许多打）", async () => {
    await seed();
    await reconcileCloudAfterSignIn();
    expect(fake.calls).toHaveLength(0);
  });

  it("有 signed_out 账 ⇒ 先拉这一格，再把本地改动补上去，账清空", async () => {
    await seed();
    noteUnsent("notes", HASH, "signed_out");

    await reconcileCloudAfterSignIn();

    expect(fake.calls.some((c) => c.method === "GET" && c.url.includes("kind=eq.notes")), "先拉").toBe(true);
    const rpc = fake.calls.find((c) => c.path.includes("/rest/v1/rpc/merge_cloud_cell"));
    expect(rpc, "再补推").toBeTruthy();
    expect(JSON.parse(rpc!.body!).p_json.items).toMatchObject([{ id: "n1", content: "登录后要补上去的笔记" }]);
    expect(loadUnsent()).toEqual([]);
  });
});
