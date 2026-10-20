/**
 * 地图节点的点击链路（B2）。
 *
 * 之前只有"上级没找到"那行提示有判据，点节点开详情、详情里父子跳转、
 * 关闭弹窗三条用户路径一条都没测。节点热区在**全屏地图**里（HTML 覆盖层），
 * 这条链断了，手机上就是"地图只能看、点不动"。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { NovelMapSection } from "../shared/NovelMapSection";
import type { MapData } from "@/agents/types";

const mapData: MapData = {
  layers: [
    { level: 1, name: "天下", description: "大陆之上的行政划分" },
    { level: 2, name: "州域", description: "" },
  ],
  places: [
    { id: "1", name: "洛阳", type: "都城", level: 2, parentId: "", description: "东都", importance: 8, x: 500, y: 500, affiliation: "" },
    { id: "2", name: "黑木崖", type: "秘境", level: 2, parentId: "1", description: "日月神教总坛", importance: 9, x: 300, y: 300, affiliation: "日月神教" },
  ],
  regions: [],
  forces: [{ id: "f1", name: "日月神教", type: "门派", places: ["2"] }],
};

function renderMap() {
  return render(
    <NovelMapSection
      novelId="book-1"
      isOpen
      loading={false}
      mapData={mapData}
      onClick={vi.fn()}
      onGenerate={vi.fn(async () => {})}
      onRegenerate={vi.fn(async () => {})}
    />,
  );
}

function openFullscreen() {
  fireEvent.click(screen.getByRole("button", { name: /大图/ }));
}

describe("地图节点点击与详情跳转", () => {
  it("点节点热区 ⇒ 详情弹窗出现，显示该地点的描述与所属势力", () => {
    renderMap();
    openFullscreen();

    const hit = document.querySelector('[data-place-id="2"]');
    expect(hit, "全屏地图必须给节点铺 HTML 热区（移动端靠它点击）").toBeTruthy();
    fireEvent.click(hit!);

    const detail = screen.getByTestId("place-detail");
    expect(detail.textContent).toContain("黑木崖");
    expect(detail.textContent).toContain("日月神教总坛");
    expect(detail.textContent).toContain("日月神教");
  });

  it("详情里点“上级区域” ⇒ 原地切到父地点；点“下级地点”能切回来", () => {
    renderMap();
    openFullscreen();
    fireEvent.click(document.querySelector('[data-place-id="2"]')!);

    fireEvent.click(screen.getByRole("button", { name: "跳转到 洛阳" }));
    let detail = screen.getByTestId("place-detail");
    expect(detail.textContent).toContain("洛阳");
    expect(detail.textContent).toContain("东都");
    // 洛阳的下级里有黑木崖：导航是双向的，不是只能"往上走"
    fireEvent.click(screen.getByRole("button", { name: "跳转到 黑木崖" }));
    detail = screen.getByTestId("place-detail");
    expect(detail.textContent).toContain("黑木崖");
  });

  it("关闭按钮收起弹窗（弹窗不许关不掉）", () => {
    renderMap();
    openFullscreen();
    fireEvent.click(document.querySelector('[data-place-id="2"]')!);
    expect(screen.getByTestId("place-detail")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByTestId("place-detail")).toBeNull();
    cleanup();
  });
});
