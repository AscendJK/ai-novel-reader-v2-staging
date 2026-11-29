/**
 * 结果自落库前要核一次「发起这笔任务的人还在不在」（R2-6，第二轮代码审查）。
 *
 * 队列那一层的注释过去写着「任务自己落库时按发起者锚定，所以迟到的那一发不会写进下一位用户的库
 * （见 repositories 的 username 参数）」——**那个参数不存在**：repositories 里的 `save*`
 * 一只都不收发起者（`grep "username\??: string"` 只命中 addLocalUser/removeLocalUser/deleteUserData）。
 * 真实存在的锚定只有 `useSummarizer.ts` 把 `novelId` 用闭包捕获，治的是**另一个病**
 * （任务跑着时用户切了小说，结果写进新书）。
 *
 * 换用户这条路是空的，而且路径短：`getUserDB()` 读的是**当前**绑定的那个库，
 * 而 `runAiTask` 的 abort 只在下一次检查点生效——`agents/runTask.ts` 在 `result.success`
 * 时**不看 signal** 就 `await onSuccess(result)`，所以换用户那一刻正在写的那一笔照落，
 * 落进下一位用户的库；`gatherChanges` 收表只看 `updatedAt` 水位，这条孤儿随后会被
 * 当新用户的改动**推上服务器**（按 novelId 筛，所以新用户的书架上还看不见它）。
 *
 * 两臂：①（打红）发起后、落库前换用户 ⇒ 一个字节都不许写进新用户的库；
 * ②（正控）不换用户 ⇒ 照旧落库（证明这一路本来就走得通，红不是"这条路压根不通"造成的假红）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSummarizer } from "../useSummarizer";
import { useNovelStore } from "@/stores/novel-store";
import { useAPIStore } from "@/stores/api-store";
import { cancelAllAiTasks } from "@/lib/ai-task-queue";
import { getUserDB, setCurrentUser } from "@/db/database";
import { saveNovel } from "@/db/repositories";

const chat = vi.hoisted(() => vi.fn());

vi.mock("@/api/registry", () => ({ getProvider: () => ({ format: "openai", chat }) }));
vi.mock("@/rag/index", () => ({
  buildIndex: vi.fn(async () => undefined),
  retrieveRelevantWithDetails: vi.fn(async () => ({ text: "", results: [], engine: "tfidf" })),
  getBGEMeta: () => null,
}));
vi.mock("@/sync/sync-client", () => ({ syncClient: { pushNow: vi.fn(async () => undefined) } }));

const USER_A = "user-A";
const USER_B = "user-B";

/** 换身份＝真机上 `handleLogin` 那两下：localStorage 与当前库一起换 */
function switchTo(username: string) {
  localStorage.setItem("sync-username", username);
  setCurrentUser(username);
}

function seedNovel() {
  return saveNovel({
    id: "n1", title: "测试书", fileName: "t.txt", fileFormat: "txt",
    totalChars: 30, createdAt: 1, updatedAt: 1,
    chapters: [{
      id: "c1", novelId: "n1", index: 0, title: "第一章 渡口",
      content: "第一章的正文。".repeat(10), startOffset: 0, endOffset: 60,
    }],
  } as never);
}

beforeEach(async () => {
  cancelAllAiTasks();
  switchTo(USER_A);
  await getUserDB().summaries.clear();
  await getUserDB().novels.clear();
  await getUserDB().chapters.clear();
  await seedNovel();
  useNovelStore.setState({
    novels: [{
      id: "n1", title: "测试书", author: "", fileName: "t.txt", fileFormat: "txt",
      totalChars: 30, chapterCount: 1, createdAt: 1, updatedAt: 1, chapters: [],
    }] as never,
    currentNovel: {
      id: "n1", title: "测试书", author: "", fileName: "t.txt", fileFormat: "txt",
      totalChars: 30, chapterCount: 1, createdAt: 1, updatedAt: 1,
      chapters: [{ id: "c1", novelId: "n1", index: 0, title: "第一章 渡口", content: "第一章的正文。".repeat(10), startOffset: 0, endOffset: 60 }],
    } as never,
  });
  useAPIStore.setState({
    providers: [{
      id: "p-1", format: "openai", name: "测试商", apiKey: "sk-test",
      baseUrl: "https://example.test/v1", model: "unmatched-model", contextWindow: 32000,
    }],
    activeProviderId: "p-1",
  });
  chat.mockReset();
});

describe("结果自落库要核发起时的身份（R2-6）", () => {
  it("发起之后、落库之前换了用户 ⇒ 一个字节都不许写进新用户的库", async () => {
    // 厂商那一发回来的**同时**用户换了绑（真机上就是登录页那一趟）
    chat.mockImplementation(async () => {
      switchTo(USER_B);
      return { content: "这一章写的是归程与灯火。", tokensUsed: { output: 12 } };
    });

    const { result } = renderHook(() => useSummarizer());
    await act(async () => {
      await result.current.summarizeChapter("c1");
    });

    const after = await getUserDB().summaries.count();
    expect(after, "换用户之后那条摘要写进了新用户的库（并会被下一次同步推上他的服务器）").toBe(0);
    // 旁证：确实换过去了（否则上面那 0 条只是因为压根没换身份）
    expect(localStorage.getItem("sync-username")).toBe(USER_B);
  });

  it("正控：没换用户 ⇒ 照旧落库（红不是「这一路本来就不通」）", async () => {
    chat.mockResolvedValue({ content: "这一章写的是归程与灯火。", tokensUsed: { output: 12 } });

    const { result } = renderHook(() => useSummarizer());
    await act(async () => {
      await result.current.summarizeChapter("c1");
    });

    expect(await getUserDB().summaries.count(), "同一个人跑完就该落库").toBe(1);
  });
});
