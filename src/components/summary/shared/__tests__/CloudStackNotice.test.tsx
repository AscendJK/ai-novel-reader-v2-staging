/**
 * `CloudStackNotice` 本体判据（三期口径甲，制作人 2026-10-10 深夜「按照甲」）。
 *
 * 甲拍的是"整叠换掉这一下**不许静默**"，而这一只组件就是那一句"不许"唯一的落点：
 * `pullCloudStacks` 把被换掉那份留在行上的 `superseded` 里，**这里读不出来＝那一份等于没了**——
 * 库里那条还在、界面上一格看不见，正是坑账 93／161 那一族（数据在库里而这一层没牙）。
 *
 * 判的四格：
 * 1. 没有 `superseded` 就**一个字都不挂**（不该出现的提示比缺提示更扰人）；
 * 2. 两类各读各的表（`maps`／`graphs`）——串了表就是"地图那句说在图谱那一段底下"；
 * 3. 那颗按钮真的把 `restoreSupersededStack` 按下去、并按完**重读一次库**（不重读＝行话还挂着而那份已经换回来了）
 *    ＋把 `onRestored` 交给调用方去重画图；
 * 4. 点着期间按钮 disabled（连点两下＝两发公网，且第二次读的是半途的行）。
 *
 * ⚠ 未判：这一只在**真界面**上出现的那一步（`BookTab` 挂着它，而 `BookTab-internals` 拿的是桩）
 *   与"读者真按到它"归浏览器层；本档判的是组件自己那一圈。挂在哪儿由静态那份清单钉
 *   （`cloud-stack-hooks-wired.test.ts`）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CloudStackNotice } from "../CloudStackNotice";

/** 与 `stack.ts` 那只出口同形（这里只让替身认得"成／没成"，不必把 `CloudErrorKind` 整套搬进来） */
type RestoreOut =
  | { status: "nothing" }
  | {
      status: "restored";
      pushed:
        | { status: "pushed" | "unchanged" | "stale"; key: string }
        | { status: "failed"; reason: string }
        | { status: "skipped"; why: string };
    };

const h = vi.hoisted(() => ({
  maps: {} as Record<string, unknown>,
  graphs: {} as Record<string, unknown>,
  getMaps: vi.fn(),
  getGraphs: vi.fn(),
  restore: vi.fn<() => Promise<RestoreOut>>(),
  boom: false,
}));

vi.mock("@/db/database", () => ({
  getUserDB: () => ({
    maps: { get: (id: string) => h.getMaps(id) },
    graphs: { get: (id: string) => h.getGraphs(id) },
  }),
}));
vi.mock("@/cloud/stack", () => {
  const label = (kind: string) => (kind === "maps" ? "地图" : "人物图谱");
  return {
    restoreSupersededStack: h.restore,
    // 文案与那两类的人话名都来自产品那一侧的唯一出处；这里给能认出来的替身，判"这一只真的读了它们"
    CLOUD_STACK_LABEL: { maps: "地图", graphs: "人物图谱" },
    stackSupersededText: (kind: string, row?: { superseded?: unknown }) =>
      row?.superseded ? `${label(kind)}这一叠被另一台那份换掉了（还留着）` : "",
    // 替身只留"成／没成"两形（真身在 `stack.ts` 那只函数里，六种落点的判据在 `cloud-stack.test.ts`）
    stackRestoreText: (kind: string, o: { status: string; pushed?: { status: string } }) =>
      o.status === "restored" && (o.pushed?.status === "pushed" || o.pushed?.status === "unchanged")
        ? ""
        : `${label(kind)}没换回来`,
  };
});

const AT = Date.parse("2026-10-09T18:20:00.000Z");

async function seed() {
  h.maps = { superseded: { data: { places: [] }, updatedAt: AT, replacedAt: AT + 1000, from: "cloud" } };
  h.graphs = {};
  h.getMaps.mockImplementation(async () => (h.boom ? (() => { throw new Error("IDB 炸了"); })() : h.maps));
  h.getGraphs.mockImplementation(async () => (h.boom ? (() => { throw new Error("IDB 炸了"); })() : h.graphs));
}

beforeEach(async () => {
  h.boom = false;
  h.getMaps.mockReset();
  h.getGraphs.mockReset();
  h.restore.mockReset();
  h.restore.mockResolvedValue({ status: "restored" as const, pushed: { status: "pushed" as const, key: "hash-A" } });
  await seed();
});

describe("CloudStackNotice｜那一行话只在该出现的时候出现", () => {
  it("行上没有 `superseded`＝一个字都不挂（本机那叠是自己的，没什么要交代的）", async () => {
    h.graphs = {};
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="graphs" />); });
    expect(screen.queryByTestId("cloud-stack-notice")).toBeNull();
  });

  it("有＝话上屏，而且那句话是从 `stackSupersededText` 来的（不是组件里另抄一份）", async () => {
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" />); });
    const box = await screen.findByTestId("cloud-stack-notice");
    expect(box.textContent).toContain("地图这一叠被另一台那份换掉了");
    expect(box.textContent).toContain("还留着");
  });

  it("两类各读各的表：`kind=maps` 读 `db.maps`，`kind=graphs` 读 `db.graphs`（串了表＝那句话说在别那一段底下）", async () => {
    h.graphs = { superseded: { data: {}, updatedAt: AT, replacedAt: AT, from: "cloud" } };
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="graphs" />); });
    await waitFor(() => expect(h.getGraphs).toHaveBeenCalledWith("N1"));
    expect(h.getMaps).not.toHaveBeenCalled();
    await act(async () => { render(<CloudStackNotice novelId="N2" kind="maps" />); });
    await waitFor(() => expect(h.getMaps).toHaveBeenCalledWith("N2"));
  });

  it("读不出自己的库（隐私窗口／被别的标签页锁住）＝这一行不挂，也不许抛出去", async () => {
    h.boom = true;
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" />); });
    expect(screen.queryByTestId("cloud-stack-notice")).toBeNull();
  });

  it("没有 novelId（还没选书）＝不发库读", async () => {
    await act(async () => { render(<CloudStackNotice novelId="" kind="maps" />); });
    expect(h.getMaps).not.toHaveBeenCalled();
    expect(screen.queryByTestId("cloud-stack-notice")).toBeNull();
  });
});

describe("CloudStackNotice｜那颗「换回那一份」真的要动手", () => {
  it("点一下＝按类换回＋重读一次库＋把重画的出口交给调用方", async () => {
    const onRestored = vi.fn();
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" onRestored={onRestored} />); });
    const btn = screen.getByRole("button", { name: "换回之前的地图" });
    await act(async () => { fireEvent.click(btn); });
    expect(h.restore).toHaveBeenCalledWith("N1", "maps");
    expect(onRestored).toHaveBeenCalledTimes(1);
    // 换回之后行上那份没了 ⇒ 提示要自己收掉：少了"重读一次库"，那句话会一直挂在已经好了的卡片上
    await waitFor(() => expect(h.getMaps.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("图谱那只按钮的可访问名说的是图谱（两只同名按钮在同一屏上，名字串了＝点错的那只是读者的手）", async () => {
    h.graphs = { superseded: { data: {}, updatedAt: AT, replacedAt: AT, from: "cloud" } };
    await act(async () => {
      render(
        <>
          <CloudStackNotice novelId="N1" kind="maps" />
          <CloudStackNotice novelId="N1" kind="graphs" />
        </>,
      );
    });
    expect(screen.getByRole("button", { name: "换回之前的人物图谱" })).toBeTruthy();
    expect(await screen.findAllByRole("button", { name: /^换回之前的/ })).toHaveLength(2);
  });

  it("按下去那一刻就 disabled（连点两下＝两发公网，第二发读的是半途的那一行）", async () => {
    let release: (() => void) | null = null;
    h.restore.mockImplementationOnce(() => new Promise((res) => { release = () => res({ status: "restored" as const, pushed: { status: "pushed" as const, key: "hash-A" } }); }));
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" />); });
    const btn = screen.getByRole("button", { name: "换回之前的地图" }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn); });
    expect(btn.disabled).toBe(true);
    await act(async () => { (release as unknown as () => void)(); });
    await waitFor(() => expect(btn.disabled).toBe(false));
  });

  it("换回那一发没成（云端回错）＝不许静默：本机这行换了而云上那格还是对面那份，界面要说准是哪一半成了", async () => {
    const onRestored = vi.fn();
    h.restore.mockResolvedValueOnce({ status: "restored", pushed: { status: "failed", reason: "offline" } });
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" onRestored={onRestored} />); });
    const btn = screen.getByRole("button", { name: "换回之前的地图" }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn); });
    const note = await screen.findByTestId("cloud-stack-restore-note");
    expect(note.textContent).toContain("地图没换回来");
    // 本机那一行已经换回来了 ⇒ 画的那一叠也得跟着换；只说云上那半没成，不许让读者对着旧图猜
    expect(onRestored).toHaveBeenCalledTimes(1);
    // 那句"被换掉了"要还在场：换回没成＝这一记还没落地，把提示一起收掉＝读者以为已经好了
    expect(screen.getByTestId("cloud-stack-notice").textContent).toContain("被另一台那份换掉了");
    await waitFor(() => expect(btn.disabled).toBe(false));
  });

  it("换回被云端判成迟到旧写（CAS stale）＝同样要重画，那句话要说「云上有一份更新的」", async () => {
    const onRestored = vi.fn();
    h.restore.mockResolvedValueOnce({ status: "restored", pushed: { status: "stale", key: "hash-A" } });
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" onRestored={onRestored} />); });
    const btn = screen.getByRole("button", { name: "换回之前的地图" }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn); });
    expect(onRestored, "本机那行换了就得重画，不能因为云上没收下就不动").toHaveBeenCalledTimes(1);
    const note = await screen.findByTestId("cloud-stack-restore-note");
    expect(note.textContent).toContain("地图没换回来");
  });

  it("按下去抛了（本机库读不出）＝按钮活回来，错误不吞也不甩给云端", async () => {
    h.restore.mockRejectedValueOnce(new Error("IDB 炸了"));
    await act(async () => { render(<CloudStackNotice novelId="N1" kind="maps" />); });
    const btn = screen.getByRole("button", { name: "换回之前的地图" }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn); });
    const note = await screen.findByTestId("cloud-stack-restore-note");
    expect(note.textContent).toContain("这台机器读不出自己的库");
    await waitFor(() => expect(btn.disabled).toBe(false));
  });
});
