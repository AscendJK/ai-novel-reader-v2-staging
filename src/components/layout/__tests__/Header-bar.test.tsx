/**
 * 地板第 1 档：`Header.tsx` 这排顶栏首次被直接判。
 *
 * 为什么单独钉：顶栏是每一屏都在的东西，可它此前**一条直接判据都没有**——`AppLayout-shell`
 * 那批是把 `Header` 整只桩掉的（`AppLayout-shell.test.tsx:62` 只记下 props），e2e 里只有
 * D7 判过「退出按钮不被遮罩盖住」那一格遮挡。于是这只文件自己替全站做的六类决定全在裸奔：
 * 进书/书架两态各露哪几枚按钮、主题那枚的图标与提示文案配不配对、离线徽章走的是
 * 「手动离线」还是「自动离线」那套语义、点徽章只是开详情还是直接假装上线、用户名从哪来、
 * 模型下载那行显示什么。
 *
 * 口径：**只判这只文件自己做的决定**。store 用真的（`theme` / `offlineMode` 必须真翻才判得出
 * 接线），`syncClient` 换成一只可改写的假对象（它内部是 WebSocket + 定时器，接真的一条都跑不起来），
 * 图标桩成 `<svg data-icon=名字>`（真 lucide 的 svg 认不出用的是哪一只）。
 * 刻意不判的两格：`:165` 退出按钮的 `relative z-50` 遮挡层级（e2e D7 在真浏览器里判，jsdom 不算层叠）；
 * `memo`（性能，不是行为）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useUIStore } from "@/stores/ui-store";
import { useRAGStore } from "@/stores/rag-store";
import { Header } from "@/components/layout/Header";
import { useCloudStatusStore, type CloudLegStatus } from "@/cloud/status";

type Props = {
  inBook: boolean;
  bookTitle?: string;
  onBack: () => void;
  onSettings: () => void;
  onNotes: () => void;
};

type IconProps = { className?: string };

const m = vi.hoisted(() => ({
  sync: {
    user: "" as string | null,
    isAutoOffline: false,
    isLoggedIn: false,
    resetAutoOffline: vi.fn(),
    pushNow: vi.fn(async () => {}),
    logout: vi.fn(),
  },
  log: [] as string[],
})) as unknown as {
  sync: {
    user: string | null;
    isAutoOffline: boolean;
    isLoggedIn: boolean;
    resetAutoOffline: ReturnType<typeof vi.fn>;
    pushNow: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
  };
  log: string[];
};

// `syncClient` 是模块级单例（`sync-client.ts:772` new 出来就带 WebSocket 与 30s 定时器），
// 这里只判 Header 怎么用它，所以换成一只字段可改、方法可数的假对象。
vi.mock("@/sync/sync-client", () => ({ syncClient: m.sync }));

// 云那枚总开关的保存手：只判 Header 有没有「真的去关云」（`enabled: false`），落库不在这里判
const saveCloudConfig = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/cloud/auth", () => ({ saveCloudConfig }));

vi.mock("lucide-react", () => {
  const icon = (name: string) => (p: IconProps) => <svg data-icon={name} className={p.className} />;
  return {
    ArrowLeft: icon("ArrowLeft"),
    Book: icon("Book"),
    Settings: icon("Settings"),
    Moon: icon("Moon"),
    Sun: icon("Sun"),
    LogOut: icon("LogOut"),
    User: icon("User"),
    StickyNote: icon("StickyNote"),
    WifiOff: icon("WifiOff"),
    Wifi: icon("Wifi"),
    Cloud: icon("Cloud"),
    CloudOff: icon("CloudOff"),
    Loader2: icon("Loader2"),
  };
});

const back = vi.fn();
const settings = vi.fn();
const notes = vi.fn();
const confirm = vi.fn();

let view: ReturnType<typeof render>;

function show(over: Partial<Props> = {}) {
  view = render(<Header inBook={false} bookTitle="洛阳旧事" onBack={back} onSettings={settings} onNotes={notes} {...over} />);
  return view;
}

const el = (sel: string) => view.container.querySelector(sel);
const iconCount = (name: string) => view.container.querySelectorAll(`[data-icon='${name}']`).length;
const btn = (name: string) => screen.getByRole("button", { name });
/** 弹窗「点外面关掉」那层遮罩（`:94` 与 `:157` 各一枚，同一时刻只可能开着一枚） */
const overlay = () => document.querySelector('div[class*="fixed inset-0"]') as HTMLElement;

/** 离线徽章的两种语义：手动离线（自己关的）与自动离线（服务器不可达） */
function setOffline(manual: boolean) {
  useUIStore.setState({ offlineMode: true });
  m.sync.isAutoOffline = !manual;
}

beforeEach(() => {
  m.log.length = 0;
  back.mockReset();
  settings.mockReset();
  notes.mockReset();
  m.sync.user = "";
  m.sync.isAutoOffline = false;
  m.sync.isLoggedIn = false;
  // mockClear 而不是 mockReset：Reset 会把 pushNow 的 async 实现也抹掉，返回 undefined
  m.sync.resetAutoOffline.mockClear();
  m.sync.pushNow.mockClear();
  m.sync.logout.mockClear();
  confirm.mockReset();
  confirm.mockReturnValue(true);
  vi.stubGlobal("confirm", confirm);
  localStorage.clear();
  useUIStore.setState({ theme: "light", offlineMode: false } as never);
  useRAGStore.setState({ currentDownload: null, downloadProgress: "" } as never);
  useCloudStatusStore.setState({ gate: "loading", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("进书与书架两态各露哪几枚出口", () => {
  it("进书：「书架」那枚接的是 onBack，别的回调一发都不碰", () => {
    show({ inBook: true });
    expect(el('[data-icon="ArrowLeft"]'), "回退得有个向左的箭头").toBeTruthy();
    fireEvent.click(btn("书架"));
    expect(back).toHaveBeenCalledTimes(1);
    expect(settings).not.toHaveBeenCalled();
    expect(notes).not.toHaveBeenCalled();
  });

  it("进书：书名从 props 来并带书名号，不是空的占位", () => {
    show({ inBook: true });
    expect(screen.getByText("《洛阳旧事》")).toBeInTheDocument();
    expect(screen.queryByText("AI 小说精读助手"), "进书后顶栏不再打应用名").toBeNull();
  });

  it("进书：「全部笔记」收起来——阅读中顶栏不该留一枚把整屏换掉的按钮", () => {
    show({ inBook: true });
    expect(el('[data-icon="StickyNote"]')).toBeNull();
  });

  it("书架：没有回退，应用名与「全部笔记」在位，点它走 onNotes", () => {
    show();
    expect(el('[data-icon="ArrowLeft"]')).toBeNull();
    expect(screen.getByText("AI 小说精读助手")).toBeInTheDocument();
    fireEvent.click(btn("全部笔记"));
    expect(notes).toHaveBeenCalledTimes(1);
  });

  it("设置与主题两枚在两种态下都在（inBook 不许把它们圈掉）", () => {
    show({ inBook: true });
    fireEvent.click(btn("设置"));
    expect(el('[data-icon="Moon"]')).toBeTruthy();
    view.unmount();
    show();
    fireEvent.click(btn("设置"));
    expect(el('[data-icon="Moon"]'), "书架态同样有主题开关").toBeTruthy();
    expect(settings).toHaveBeenCalledTimes(2);
  });
});

describe("主题那枚", () => {
  it("亮色时提示「暗色模式」、图标是月亮（点和示反了就是骗人）", () => {
    show();
    expect(btn("暗色模式")).toBeTruthy();
    expect(iconCount("Moon")).toBe(1);
    expect(iconCount("Sun")).toBe(0);
  });

  it("暗色时提示「亮色模式」、图标是太阳", () => {
    useUIStore.setState({ theme: "dark" });
    show();
    expect(btn("亮色模式")).toBeTruthy();
    expect(iconCount("Sun")).toBe(1);
    expect(iconCount("Moon")).toBe(0);
  });

  it("点它真的翻档并记住，不是只翻一次显示", () => {
    show();
    fireEvent.click(btn("暗色模式"));
    expect(useUIStore.getState().theme, "必须走 toggleTheme：写死一档的话暗色点回去就坏了").toBe("dark");
    expect(localStorage.getItem("novel-reader-theme")).toBe("dark");
    fireEvent.click(btn("亮色模式"));
    expect(useUIStore.getState().theme).toBe("light");
    expect(localStorage.getItem("novel-reader-theme")).toBe("light");
  });
});

/**
 * 两条腿那一枚（2026-10-16 制作人拍：顶栏要把云端也算进来）。
 *
 * 换形状的地方：**它不再"点一下就进离线"**——点击只开面板，动作都在面板里（各自暂停／连云端一起停／恢复）。
 * 后端那格的读数还是老的两套语义（手动离线／自动离线）；云那格的读数来自 `useCloudStatusStore`
 * （探针写的，见 `src/cloud/__tests__/useCloudStatusProbe.test.tsx`）——这里只判**怎么显示**。
 */
const legsBadge = () => {
  const found = Array.from(document.querySelectorAll("button")).find((b) =>
    (b.getAttribute("title") || "").includes("点击查看详情"),
  );
  expect(found, "两条腿那一枚得是枚按得动的按钮").toBeTruthy();
  return found as HTMLButtonElement;
};
const leg = (which: "backend" | "cloud") => {
  const el = view.container.querySelector(`[data-leg="${which}"]`);
  expect(el, `那一枚里得有 ${which} 那一格`).toBeTruthy();
  return el as HTMLElement;
};
/** 云的读数由探针写；这里直接摆（判的是显示，不是探针） */
function setCloud(over: Partial<CloudLegStatus>) {
  useCloudStatusStore.setState(over as never);
}
const CLOUD_ON: Partial<CloudLegStatus> = { gate: "ready", leg: "online", reason: null, lastOkAt: Date.now() - 20_000, pending: 0, failStreak: 0 };

describe("两条腿那一枚：后端那格", () => {
  it("在线 ⇒ 绿 + Wifi；且**点它不再直接进离线**（改开面板）", () => {
    m.sync.user = "甲";
    setCloud(CLOUD_ON);
    show();
    expect(leg("backend").className).toContain("text-green-500");
    expect(leg("backend").querySelector('[data-icon="Wifi"]')).toBeTruthy();
    fireEvent.click(legsBadge());
    expect(useUIStore.getState().offlineMode, "点一下就进离线＝一次误点把同步关掉").toBe(false);
    expect(screen.getByText(/后端服务器：后端在线/)).toBeInTheDocument();
  });

  it("手动暂停 ⇒ 蓝 + 「后端已暂停」；自动离线 ⇒ 琥珀 + 「后端离线」", () => {
    m.sync.user = "甲";
    setCloud(CLOUD_ON);
    setOffline(true);
    show();
    expect(leg("backend").className).toContain("text-blue-500");
    expect(leg("backend").textContent).toContain("后端已暂停");
    view.unmount();

    setOffline(false);
    show();
    expect(leg("backend").className).toContain("text-amber-500");
    expect(leg("backend").textContent).toContain("后端离线");
    expect(leg("backend").textContent, "服务器自己断的不能写成用户手动开的").not.toContain("手动");
  });

  it("这台还没登录 ⇒ 灰 + 「未登录」，且面板里那枚暂停按钮不出现（没跑的东西没什么可停）", () => {
    m.sync.user = "";
    localStorage.clear();
    setCloud(CLOUD_ON);
    show();
    expect(leg("backend").textContent).toContain("未登录");
    fireEvent.click(legsBadge());
    expect(screen.queryByRole("button", { name: "暂停后端同步" })).toBeNull();
  });
});

describe("两条腿那一枚：云那格（三格 + 故障）", () => {
  it("没开 ⇒ 灰「云端未开」；开了没登录 ⇒ 「云端未登录」；探过且通 ⇒ 绿「云端在线」", () => {
    m.sync.user = "甲";
    setCloud({ gate: "off", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 });
    show();
    expect(leg("cloud").textContent).toContain("云端未开");
    view.unmount();

    setCloud({ gate: "signed_out", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 });
    show();
    expect(leg("cloud").textContent).toContain("云端未登录");
    view.unmount();

    setCloud(CLOUD_ON);
    show();
    expect(leg("cloud").className).toContain("text-green-500");
    expect(leg("cloud").textContent).toContain("云端在线");
  });

  it("故障 ⇒ 琥珀，且面板里写的是**云端那句原因原话**（复用 CLOUD_ERROR_TEXT）", () => {
    m.sync.user = "甲";
    setCloud({ gate: "ready", leg: "degraded", reason: "grant_missing", lastOkAt: Date.now() - 60_000, pending: 0, failStreak: 2 });
    show();
    expect(leg("cloud").className).toContain("text-amber-500");
    expect(leg("cloud").textContent).toContain("云端故障");
    fireEvent.click(legsBadge());
    expect(screen.getByText(/云端这一格现在不通/)).toBeInTheDocument();
    expect(screen.getByText(/云端没给这个登录角色授权/)).toBeInTheDocument();
  });

  it("有东西没上去时，面板里把那处数说出来（读本机账，不发请求）", () => {
    m.sync.user = "甲";
    setCloud({ ...CLOUD_ON, pending: 3 });
    show();
    fireEvent.click(legsBadge());
    expect(screen.getByText(/还有 3 处改动没上去/)).toBeInTheDocument();
  });
});

describe("四种组合各说各的（这是他提的核心那一格）", () => {
  it.each([
    ["后端在线", "云端在线", true, CLOUD_ON, "text-green-500", "text-green-500"],
    ["后端在线", "云端故障", true, { ...CLOUD_ON, leg: "degraded", reason: "offline" }, "text-green-500", "text-amber-500"],
    ["后端离线", "云端在线", false, CLOUD_ON, "text-amber-500", "text-green-500"],
    ["都离线", "云端未开", false, { gate: "off", leg: "unknown", reason: null, lastOkAt: null, pending: 0, failStreak: 0 }, "text-amber-500", "text-muted-foreground"],
  ] as const)("%s ＋ %s ⇒ 两格各画各的颜色（后端 %s／云 %s）", (_b, _c, backendUp, cloudState, wantBackend, wantCloud) => {
    m.sync.user = "甲";
    setCloud(cloudState);
    if (!backendUp) setOffline(false); // 自动离线那一形
    show();
    expect(leg("backend").className).toContain(wantBackend);
    expect(leg("cloud").className).toContain(wantCloud);
  });
});

describe("面板里那三枚动作", () => {
  it("「暂停后端同步」＝置离线；「恢复后端同步」＝重置自动离线 ＋ 退出离线（登录着就顺手推一把）", () => {
    m.sync.user = "甲";
    m.sync.isLoggedIn = true;
    setCloud(CLOUD_ON);
    show();
    fireEvent.click(legsBadge());
    fireEvent.click(btn("暂停后端同步"));
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(m.sync.pushNow, "切离线时推送会把还没同步的改动打在断掉的链路上").not.toHaveBeenCalled();
    // 做完一件事面板就收起来（那层遮罩开着时底下点不到——e2e D5 判的就是这个），再来一次就再点开
    expect(screen.queryByText(/后端服务器：/)).toBeNull();

    fireEvent.click(legsBadge());
    fireEvent.click(btn("恢复后端同步"));
    expect(m.sync.resetAutoOffline, "不清 autoOffline 的话回到在线仍被当成断线重连").toHaveBeenCalledTimes(1);
    expect(useUIStore.getState().offlineMode).toBe(false);
    expect(m.sync.pushNow).toHaveBeenCalledTimes(1);
  });

  it("「暂停云端上传与取回」＝把云那个总开关关掉（地址与钥匙留着）；**不动后端那一条腿**", async () => {
    m.sync.user = "甲";
    setCloud(CLOUD_ON);
    show();
    fireEvent.click(legsBadge());
    await act(async () => { fireEvent.click(btn("暂停云端上传与取回")); });
    expect(saveCloudConfig, "要关的就是云那个总开关").toHaveBeenCalledWith({ enabled: false });
    expect(useUIStore.getState().offlineMode, "关云不该顺手把后端也停了——那是两条腿").toBe(false);
  });

  it("「连云端一起停」＝两枚一起按（后端置停 ＋ 云关掉）", async () => {
    m.sync.user = "甲";
    setOffline(true);
    setCloud(CLOUD_ON);
    show();
    fireEvent.click(legsBadge());
    await act(async () => { fireEvent.click(btn("连云端一起停")); });
    expect(useUIStore.getState().offlineMode).toBe(true);
    expect(saveCloudConfig).toHaveBeenCalledWith({ enabled: false });
  });

  it("点遮罩只关面板，两条腿都不动", () => {
    m.sync.user = "甲";
    setCloud(CLOUD_ON);
    show();
    fireEvent.click(legsBadge());
    fireEvent.click(overlay());
    expect(screen.queryByText(/后端服务器：/)).toBeNull();
    expect(useUIStore.getState().offlineMode).toBe(false);
    expect(m.sync.resetAutoOffline).not.toHaveBeenCalled();
  });

  it("两支面板都得点名云端书库（三处话同源：离线只管后端、云是另一条腿）", () => {
    m.sync.user = "甲";
    setCloud(CLOUD_ON);
    setOffline(false);
    show();
    fireEvent.click(legsBadge());
    expect(screen.getAllByText(/云端书库/).length).toBeGreaterThan(0);
    expect(screen.getByText(/暂停后端同步」只管后端服务器/)).toBeInTheDocument();
  });
});

describe("用户名那一簇", () => {
  it("sync 还没初始化时从本地档案取回用户名（刷新后顶栏不该先是空的）", () => {
    m.sync.user = null;
    localStorage.setItem("sync-username", "甲");
    show();
    expect(btn("甲")).toBeTruthy();
  });

  it("已登录的名字优先于本地档案", () => {
    m.sync.user = "乙";
    localStorage.setItem("sync-username", "甲");
    show();
    expect(btn("乙")).toBeTruthy();
  });

  it("两处都没有时整簇不挂——不能留一枚对着空用户的退出按钮", () => {
    m.sync.user = null;
    show();
    expect(screen.queryByRole("button", { name: "退出登录" })).toBeNull();
    expect(iconCount("LogOut")).toBe(0);
  });

  it("点用户名展开浮层显示同一支名字，再点收起", () => {
    m.sync.user = "乙";
    show();
    // 只看浮层那一格：触发按钮里本来就写着同一个名字，按文本查会把自己算进去
    const popovers = () =>
      Array.from(view.container.querySelectorAll("div.bg-popover")).filter((d) => d.textContent === "乙");
    expect(popovers(), "没点之前不该挂着浮层").toHaveLength(0);
    fireEvent.click(btn("乙"));
    expect(popovers()).toHaveLength(1);
    fireEvent.click(btn("乙"));
    expect(popovers(), "再点一次该收起").toHaveLength(0);
  });

  it("退出前先问一句，说「不」就一发都不发", () => {
    m.sync.user = "乙";
    confirm.mockReturnValue(false);
    show();
    fireEvent.click(btn("退出登录"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(m.sync.logout).not.toHaveBeenCalled();
    expect(m.log).toEqual([]);
  });

  it("确认退出：先断链再刷页，顺序反了会把 reload 甩在清理前头", () => {
    m.sync.user = "乙";
    const original = window.location;
    const reload = vi.fn(() => m.log.push("reload"));
    m.sync.logout.mockImplementation(() => m.log.push("logout"));
    Object.defineProperty(window, "location", { value: { reload, href: "http://localhost/" }, writable: true });
    try {
      show();
      fireEvent.click(btn("退出登录"));
      expect(m.log).toEqual(["logout", "reload"]);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", { value: original, writable: true });
    }
  });
});

describe("模型下载那一行", () => {
  it("没在下载时整行不占位", () => {
    act(() => {
      useRAGStore.setState({ currentDownload: "Xenova/bge-small-zh-v1.5/model.onnx", downloadProgress: "tokenizer 50%" } as never);
    });
    show();
    expect(iconCount("Loader2")).toBe(1);
    act(() => {
      useRAGStore.setState({ currentDownload: null, downloadProgress: "" } as never);
    });
    expect(iconCount("Loader2"), "下载结束还挂着转圈就说谎了").toBe(0);
  });

  it("有进度文案就用它，悬停提示也是它", () => {
    useRAGStore.setState({ currentDownload: "Xenova/bge/model.onnx", downloadProgress: "tokenizer 0.5/2.1MB (24%)" } as never);
    show();
    expect(screen.getByText("tokenizer 0.5/2.1MB (24%)")).toBeInTheDocument();
    expect(screen.getByText("tokenizer 0.5/2.1MB (24%)").closest("[title]")?.getAttribute("title")).toBe(
      "tokenizer 0.5/2.1MB (24%)",
    );
  });

  it("进度还没来时报出引擎名，不是整条带路径的 modelKey", () => {
    useRAGStore.setState({ currentDownload: "Xenova/bge-small-zh-v1.5/model.onnx", downloadProgress: "" } as never);
    show();
    expect(screen.getByText("下载 model.onnx...")).toBeInTheDocument();
    expect(screen.queryByText(/Xenova/), "用户看不懂仓库路径").toBeNull();
  });

  it("modelKey 不带斜杠时也不空转", () => {
    useRAGStore.setState({ currentDownload: "gte", downloadProgress: "" } as never);
    show();
    expect(screen.getByText("下载 gte...")).toBeInTheDocument();
  });
});
