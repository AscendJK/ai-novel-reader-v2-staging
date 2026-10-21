/**
 * 读屏那一半：toast 得长在**常驻**的公告区里。
 *
 * 为什么单独钉这一格：批次一 A4 那三句实话（"图谱没删掉／地图没删掉／存不进本机"）只在 toast 里说，
 * 而原来的容器是 `if (toasts.length === 0) return null`（`Toast.tsx`）——整块在没有通知时不在 DOM 里。
 * `aria-live` 的规矩是"区域先在那儿，里面内容后来变了才播"；区域本身是新插进来的，多数读屏设备就当没看见，
 * 那句告警等于从来没说过。界面看得见、读屏听不见，这种缺陷人眼永远验不出来，只能按属性钉。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { ToastContainer } from "@/components/common/Toast";
import { showToast } from "@/lib/toast-store";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("toast 的公告区", () => {
  it("没有通知时那块区域**仍在**（整块 return null＝插入那一刻读屏找不到靶子）", () => {
    const { container } = render(<ToastContainer />);
    const region = container.querySelector('[aria-live="polite"]');
    expect(region, "没有通知时容器不许整个消失：aria-live 只对「已在场的容器里变了的内容」生效").not.toBeNull();
    expect(region?.querySelectorAll("*")).toHaveLength(0); // 空区域才是空的：不许留个假条目压着内容
  });

  it("区域带 role=status＋aria-live=polite，且全仓只有这一枚（套两层会念两遍）", () => {
    const { container } = render(<ToastContainer />);
    const regions = container.querySelectorAll('[aria-live="polite"]');
    expect(regions).toHaveLength(1);
    expect(regions[0].getAttribute("role")).toBe("status");
  });

  it("告警上屏时文字就在那个区域**里面**（挂外面＝属性白加）", () => {
    const { container } = render(<ToastContainer />);
    act(() => {
      showToast("图谱没删掉：本机这一条写不进去", "warn");
    });
    const region = container.querySelector('[aria-live="polite"]');
    expect(region?.textContent, "那句实话必须在公告区里面，否则读屏永远不播").toContain("图谱没删掉");
    expect(screen.getByText("图谱没删掉：本机这一条写不进去")).toBeInTheDocument();
  });

  it("手动关掉那一条不许顺手把区域摘掉（只摘条目）", () => {
    const { container } = render(<ToastContainer />);
    act(() => {
      showToast("要被关掉的一条", "info");
    });
    const close = screen.getByRole("button", { name: "关闭通知" });
    act(() => {
      close.click();
    });
    expect(container.querySelector('[aria-live="polite"]'), "条目没了，区域要留着等下一句").not.toBeNull();
  });
});
