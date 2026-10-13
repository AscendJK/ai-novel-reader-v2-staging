/**
 * 审查 R2-1（10-13，第二轮代码审查）：`deleteNovel` 必须把「本机那份到底删掉没有」**报出来**。
 *
 * 病灶：旧实现把整段包在 `try/catch` 里、`catch` 只 `console.error`（`repositories.ts` 末尾），
 * 于是事务失败时函数既不抛也不返回任何成败信息，而调用方（`BookSelect` 删除那一手）**不看**
 * ⇒ 卡片照样从书架消失、回执照样说"摘掉 N 格"，而库里那 7 张表的行一条没少（刷新后又回来）。
 * 这一档钉两件：①事务失败 ⇒ 返回 `false`；②删成功 ⇒ 返回 `true`（正控）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { getUserDB, setCurrentUser } from "@/db/database";
import { deleteNovel } from "@/db/repositories";

const USER = "delete-landing-user";

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await db.novels.clear();
});

describe("审查 R2-1：本机硬删的成败必须报出来", () => {
  it("事务失败 ⇒ 返回 false，而且那行还在（今天红：吞掉异常、返回 undefined）", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "n1", title: "洛阳旧事" } as never);
    const spy = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("QuotaExceededError"));
    const ok = await deleteNovel("n1");
    spy.mockRestore();

    expect(ok, "没删掉就得说没删掉（调用方据此不许把卡片摘掉）").toBe(false);
    expect(await db.novels.get("n1"), "行还在——这就是为什么不能报成功").toBeTruthy();
  });

  it("删成功 ⇒ 返回 true（正控）", async () => {
    const db = getUserDB();
    await db.novels.put({ id: "n2", title: "长安十二时辰" } as never);
    const ok = await deleteNovel("n2");
    expect(ok).toBe(true);
    expect(await db.novels.get("n2")).toBeUndefined();
  });
});
