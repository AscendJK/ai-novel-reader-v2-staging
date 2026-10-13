/**
 * 登录页上那枚「旧版」入口。
 *
 * 制作人 2026-10-11 定的口径：旧版就停在 GitHub 上那一份（v2.6.1），以后不再维护；
 * Pages 上新旧两版前端共存，默认新版。他要的形状是一句话——
 * 「我只需要你在前端的登录页面加一个新旧版的切换入口不就好了？」
 *
 * 判据分三段，缺一段那扇门都不算开着：
 * ① 入口有且只有一枚，而且是**链接**不是按钮。它唯一的作用是换一扇门；做成
 *    `button + onClick` 就丢了「右键新开标签」「复制链接地址」这些浏览器自带的行为，
 *    浏览器层也没法拿 href 证伪（点了到底去哪，只有 href 说得出）。
 * ② 落点从 `BASE_URL` 推，不许把站点路径抄进组件。抄死之后本机 dev 与台架那几套
 *    不同 base 一换就 404——而 404 不报错，只是那扇门打不开，很难被发现。
 * ③ 点它不许顺手把人登进去（切换 ≠ 登录：入口不该动 onLogin，也不该建会话）。
 *    这一段配了正向对照臂：同一夹具下点「进入」一定打到 onLogin。
 *    没有对照臂，"零调用"会因为桩本身是坏的而假绿（坑 115／134／155）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

// 整模块 mock 缺一个出口就会让整档 vitest 退出码变红（台架 trap 68），展开真实实现再覆盖需要的那几个。
vi.mock("@/lib/api-client", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    getServerUrl: () => "",
    setServerUrl: vi.fn(),
    detectAndSetServerUrl: vi.fn(async (u: string) => ({ url: u, ok: false, reason: null })),
    probeServer: vi.fn(async () => ({ ok: false, reason: null })),
  };
});

const { UsernameLogin } = await import("@/components/login/UsernameLogin");

/** 组件里那枚入口的 href 必须由它拼出来；测试不另抄一份站点路径 */
const BASE = import.meta.env.BASE_URL;
const users = ["老用户甲"];

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(cleanup);

function mount() {
  const onLogin = vi.fn(async () => {});
  render(<UsernameLogin localUsers={users} onLogin={onLogin} onDelete={vi.fn()} error={null} />);
  return onLogin;
}

describe("登录页那枚「旧版」入口", () => {
  it("有且只有一枚，而且它是链接不是按钮", () => {
    mount();
    const entries = screen.getAllByTestId("legacy-entry");
    expect(entries).toHaveLength(1);
    expect(entries[0].tagName).toBe("A");
  });

  it("落点＝BASE_URL 下的 legacy/index.html，不是抄死的站点路径", () => {
    mount();
    const href = screen.getByTestId("legacy-entry").getAttribute("href") ?? "";
    const at = new URL(href, window.location.origin).pathname;
    // 指到**那一个文件**（10-13 改）：目录式的 `legacy/` 会被 vite dev 的 SPA 兜底抢走、回新版
    // ⇒ 开发时那扇门打不开（判据 `e2e/specs/a4-legacy-entry.spec.ts`）。
    expect(at, `BASE_URL="${BASE}"，入口却落在 "${at}"`).toBe(`${BASE}legacy/index.html`);
  });

  it("点它不许顺手把人登进去（切换 ≠ 登录）", () => {
    const onLogin = mount();
    const el = screen.getByTestId("legacy-entry");
    // 挡掉 jsdom 的导航（它不实现 location 跳转，会往 stderr 打一条 "Not implemented"，
    // 看着像我的判据炸了）。preventDefault 不影响"这一枚有没有挂 onClick 去登录"这件事。
    const guard = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("click", guard);
    try {
      fireEvent.click(el);
    } finally {
      document.removeEventListener("click", guard);
    }
    expect(onLogin).not.toHaveBeenCalled();
  });

  it("对照臂：同一夹具下点「进入」一定打到 onLogin（上一条的「零调用」不是桩坏了）", async () => {
    const onLogin = mount();
    fireEvent.change(screen.getByLabelText("选择用户"), { target: { value: "老用户甲" } });
    fireEvent.click(screen.getByTestId("login-submit"));
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith("老用户甲"));
  });
});
