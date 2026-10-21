/**
 * 删除那一颗键得先让人知道"删的是哪一条"。
 *
 * `Row` 里那颗键在屏幕上只有一个垃圾桶图标（`Trash2`，10px 图标装在 20px 的 `h-5 w-5` 键里），
 * 没有文字也没有无障碍名 ⇒ 读屏念出来是"按钮"，前面那行写的什么完全听不出来。
 * 既有那档 `DataMgr-rows.test.tsx` 是按 `button:has(svg.lucide-trash-2)` 结构的——
 * **正好绕开了无障碍名**（结构在就算有，名字有没有它不管），所以这一格只能单独钉。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Row } from "@/components/summary/shared/Row";

describe("Row 的删除键有没有名字", () => {
  it("无障碍名里要带上这一行是什么（只挂图标＝读屏念出来是「按钮」）", () => {
    render(<Row label="第三章摘要" onDelete={vi.fn()} />);
    const btn = screen.getByRole("button", { name: /删除这一条：第三章摘要/ });
    expect(btn).toBeInTheDocument();
  });

  it("鼠标悬停那句话与无障碍名同一句（两处各写一半就会分叉）", () => {
    render(<Row label="人物图谱" onDelete={vi.fn()} />);
    const btn = screen.getByRole("button", { name: /删除这一条：人物图谱/ });
    expect(btn.getAttribute("title")).toBe("删除这一条：人物图谱");
  });

  it("按它仍然只触发这一行的 onDelete（加了名字不许把接线碰断）", () => {
    const mine = vi.fn();
    const other = vi.fn();
    render(
      <div>
        <Row label="第一条" onDelete={mine} />
        <Row label="第二条" onDelete={other} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "删除这一条：第一条" }));
    expect(mine).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });
});
