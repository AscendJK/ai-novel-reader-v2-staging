import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NovelMapSection } from "../shared/NovelMapSection";
import type { MapData } from "@/agents/types";

/**
 * 地图交互面：缩放（按钮/滚轮/双指）、拖拽平移、导出 PNG/JSON。
 * 这些处理器此前全是 0 覆盖（`NovelMapSection` 语句 42.9% / 分支 45.5%），
 * 坏了不报错，只是"地图只能看、拖不动、导出没反应"。
 */

const pngMock = vi.hoisted(() => vi.fn(async (svg: string) => new Blob([svg], { type: "image/png" })));
vi.mock("@/components/map/renderMap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/map/renderMap")>();
  return { ...actual, renderSvgToPng: pngMock };
});
/** 给 sanitize 的输出盖一枚记号：导出那一发必须经过它，而不是把原始 SVG 直接塞进 Image */
const sanitizeMock = vi.hoisted(() => vi.fn((svg: string) => svg));
vi.mock("@/lib/sanitize-svg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sanitize-svg")>();
  sanitizeMock.mockImplementation((svg: string) => actual.sanitizeSvg(svg).replace("<svg", '<svg data-export-sanitized="1"'));
  return { sanitizeSvg: sanitizeMock };
});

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

function openFullscreen(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: /大图/ }));
  return screen.getByLabelText("放大").closest("div.fixed") as HTMLElement;
}

const scaleText = () => screen.getByText(/^\d+%$/).textContent;

describe("地图缩放与拖拽", () => {
  it("放大/缩小按钮改百分比；滚轮也改（100%→120%→96%→约106%）", () => {
    renderMap();
    const root = openFullscreen();
    expect(scaleText()).toBe("100%");

    fireEvent.click(screen.getByLabelText("放大"));
    expect(scaleText()).toBe("120%");
    fireEvent.click(screen.getByLabelText("缩小"));
    expect(scaleText()).toBe("96%");

    fireEvent.wheel(root, { deltaY: -100 });
    expect(scaleText(), "滚轮上滚应放大 10%（96×1.1≈106）").toBe("106%");
  });

  it("双指 pinch：两指拉开 ⇒ 按 2 倍灵敏度放大，且不崩", () => {
    renderMap();
    const root = openFullscreen();

    fireEvent.touchStart(root, { touches: [{ clientX: 0, clientY: 0 }, { clientX: 100, clientY: 0 }] });
    fireEvent.touchMove(root, { touches: [{ clientX: 0, clientY: 0 }, { clientX: 200, clientY: 0 }] });
    expect(scaleText(), "比例 2 ⇒ 1+(2-1)×2 = 3 倍").toBe("300%");
    fireEvent.touchEnd(root, { touches: [] });
  });

  it("拖拽地图：位移超过阈值后平移，transform 跟着走", async () => {
    renderMap();
    const root = openFullscreen();
    const stage = root.querySelector(".cursor-grab") as HTMLElement;
    const inner = stage.firstElementChild as HTMLElement;

    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 250, clientY: 180 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 250, clientY: 180 });

    await waitFor(() => {
      expect(inner.style.transform).toContain("translate(");
      expect(inner.style.transform).not.toContain("translate(0px, 0px)");
    });
  });
});

describe("地图导出", () => {
  beforeEach(() => {
    pngMock.mockClear();
    Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:map"), configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });

  it("导出图片：走 renderSvgToPng，下载名是 novel-map-*.png", async () => {
    renderMap();
    fireEvent.click(screen.getByRole("button", { name: /导出图片/ }));

    await waitFor(() => expect(pngMock).toHaveBeenCalledTimes(1));
    const svg = pngMock.mock.calls[0][0];
    expect(svg).toContain("<svg");
    expect(svg).toContain('data-export-sanitized="1"');
    expect(svg).not.toMatch(/<script/i);
    const a = vi.mocked(HTMLAnchorElement.prototype.click).mock.instances.at(-1) as HTMLAnchorElement;
    expect(a.download).toMatch(/^novel-map-\d+\.png$/);
  });

  it("导出 JSON：blob 是 application/json，下载名是 novel-map-*.json", () => {
    renderMap();
    fireEvent.click(screen.getByRole("button", { name: /导出JSON/ }));

    const create = vi.mocked(URL.createObjectURL);
    expect(create).toHaveBeenCalledTimes(1);
    const blob = create.mock.calls[0][0] as Blob;
    expect(blob.type).toBe("application/json");
    const a = vi.mocked(HTMLAnchorElement.prototype.click).mock.instances.at(-1) as HTMLAnchorElement;
    expect(a.download).toMatch(/^novel-map-\d+\.json$/);
  });
});
