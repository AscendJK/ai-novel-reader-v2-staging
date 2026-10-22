/**
 * 删本机用户失败时，登录页**必须说出来**。
 *
 * 为什么值得单独钉：这条路径以前是无声的——
 * `UsernameLogin.handleDelete` 调 `onDelete` 不 await、紧接着就把下拉框清成「-- 选择用户 --」；
 * `handleDeleteUser` 里 `deleteUserData` 一抛就变成没人接的 Promise（控制台一条 unhandled rejection），
 * 屏上什么都不会长。用户看到的是"点了删除、确认了、界面闪了一下、用户还在列表里"。
 *
 * 删除本身有两类卡法：
 *  1. **失败**（IndexedDB 删库那一发 reject）：数据还在，必须告诉用户"没删掉"，并让他能再点一次；
 *  2. **被别的标签页挡着**（`deleteDatabase` 的 blocked）：删除请求悬着，dexie 会等对面放手；
 *     这一步不能装作没发生——屏上要说清楚在等谁。判据放在 `deleteBlocked` 那句上。
 *
 * 还钉一条不属于文案的：删除中点第二下不许再发一次（以前没有任何在途态）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

vi.mock("@/lib/api-client", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    getServerUrl: () => "",
    setServerUrl: vi.fn(),
    detectAndSetServerUrl: vi.fn(async (u: string) => ({ url: u, ok: true, reason: null })),
    probeServer: vi.fn(async () => ({ ok: true, reason: null })),
  };
});

const { UsernameLogin } = await import("@/components/login/UsernameLogin");

const USERS = ["甲"];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function pickUser(name: string): HTMLSelectElement {
  const select = document.getElementById("user-select") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: name } });
  return select;
}

const trashButton = () => screen.getByTitle("删除用户");

describe("删本机用户失败：不许无声", () => {
  it("失败 → 屏上说出「没删掉」，且选中的用户不被清掉（还能再点一次）", async () => {
    const onDelete = vi.fn(async () => ({ ok: false as const, message: "没删掉「甲」：本地数据还在。请再试一次。" }));
    render(<UsernameLogin localUsers={USERS} onLogin={vi.fn(async () => {})} onDelete={onDelete} />);

    const select = pickUser("甲");
    fireEvent.click(trashButton());

    expect(await screen.findByText(/没删掉「甲」/),
      "删库那一发 reject 之后界面一言不发＝用户以为删掉了").toBeInTheDocument();
    expect(select.value, "失败之后把选中项清掉，用户连再点一次的入口都没有了").toBe("甲");
  });

  it("成功 → 选中项清空（还原成「-- 选择用户 --」）", async () => {
    const onDelete = vi.fn(async () => ({ ok: true as const }));
    render(<UsernameLogin localUsers={USERS} onLogin={vi.fn(async () => {})} onDelete={onDelete} />);

    const select = pickUser("甲");
    fireEvent.click(trashButton());

    await waitFor(() => expect(select.value).toBe(""));
    expect(screen.queryByText(/没删掉/)).toBeNull();
  });

  it("删除中点第二下：只发一次（以前没有在途态，两发删除会并发）", async () => {
    let release!: (r: { ok: true }) => void;
    const onDelete = vi.fn(() => new Promise<{ ok: true }>((resolve) => { release = resolve; }));
    render(<UsernameLogin localUsers={USERS} onLogin={vi.fn(async () => {})} onDelete={onDelete} />);

    pickUser("甲");
    fireEvent.click(trashButton());
    fireEvent.click(trashButton());

    expect(onDelete).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await waitFor(() => expect((document.getElementById("user-select") as HTMLSelectElement).value).toBe(""));
  });

  it("被别的标签页挡着 → 说清在等什么，并给两条出路（这一发撤不回来）", () => {
    render(
      <UsernameLogin localUsers={USERS} onLogin={vi.fn(async () => {})} onDelete={vi.fn(async () => ({ ok: true as const }))}
        deleteBlocked="甲" />
    );
    const line = screen.getByText(/另一个标签页/);
    expect(line).toBeInTheDocument();
    // 这几句是制作人 10-23 拍的"甲"：不改删除顺序（丙那句"书没了、钥匙还在"不许回来），
    // 改成把实情说满——用户得知道自己只有两条路，而且各会留下什么。
    expect(line.textContent).toContain("撤不回来");
    expect(line.textContent).toContain("关掉那个标签页就会删完");
    expect(line.textContent).toContain("刷新这一页算放弃");
    expect(line.textContent).toContain("名字和小说都还在");
    expect(line.textContent, "代价要点名：钥匙要重填（丙顺序的固有代价）").toContain("云端令牌与 API Key 要重填");
  });
});
