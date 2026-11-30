/**
 * 下线提示两句文案（2026-11-30 真浏览器场景测试发现的 UX 缺口）。
 *
 * 判据要钉的是：**两种原因说的不是同一句话**，且 join_404 那句不许再说
 * 「已在另一设备登录」（那是错误的归因），并给出可执行的下一步。
 */
import { describe, it, expect } from "vitest";
import { logoutNoticeText } from "../logout-notice";

describe("下线提示文案", () => {
  it("两种原因必须是两句不同的话（旧形状一律说成被踢）", () => {
    const kicked = logoutNoticeText("kicked");
    const join404 = logoutNoticeText("join_404");
    expect(join404).not.toBe(kicked);
  });

  it("被踢那句：说「已在另一设备登录」，并承诺本地数据还在", () => {
    const t = logoutNoticeText("kicked");
    expect(t).toContain("已在另一设备登录");
    expect(t).toContain("本地数据已保留");
  });

  it("join_404 那句：不许说成「已在另一设备登录」，要说服务器上没有这个用户名并给下一步", () => {
    const t = logoutNoticeText("join_404");
    expect(t, "离线建号/被删号不是被踢——说成被踢是假话").not.toContain("已在另一设备登录");
    expect(t).toContain("服务器上还不存在");
    expect(t, "要告诉用户本机数据还在").toContain("本地数据都还在");
    expect(t, "要给可执行的下一步").toContain("重新用同一个用户名登录");
  });
});
