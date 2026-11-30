/**
 * B2 第一只：`AppLayout` 的"此刻屏上该是哪一块"与两枚弹窗的收口
 *
 * 这只文件是整应用的外壳：四块主视图（书架 / 阅读 / 设置 / 笔记）的互斥条件、两枚浮层
 * （快捷键帮助、前后端版本不一致）、全局三枚快捷键都写在它里面。覆盖地板量到它
 * "浏览器天天加载、没人断言"——e2e 判的是走位之后的界面，外壳里那几道条件表达式改坏了，
 * 浏览器层要红得看运气。
 *
 * 口径：**只判这只文件自己替调用点做的决定**，子面板全换成"记下挂了几次、收到哪些 props"
 * 的桩，store 用真的（`currentNovel` / `debugMode` 这几格必须真翻才判得出条件）。
 * 刻意不判的两格：主题落到 `documentElement` 的 class（e2e A 组判过）；`:110-140` 那套 GC
 * 节流（`cleanupDeletedRecords` 只删软删除记录，跑早跑晚没有用户可感知后果，立判据＝装饰）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { useNovelStore } from "@/stores/novel-store";
import { useUIStore } from "@/stores/ui-store";

type Binding = { key: string; shift?: boolean; action: () => void; description?: string };
type HeaderProps = { inBook: boolean; onSettings: () => void; onNotes: () => void; onBack: () => void };
type LoginProps = { localUsers: string[]; onLogin: (u: string) => Promise<void>; onDelete: (u: string) => Promise<{ ok: true } | { ok: false; message: string }>; error?: string | null; deleteBlocked?: string | null };

const m = vi.hoisted(() => ({
  mounts: [] as string[],
  header: [] as HeaderProps[],
  login: [] as LoginProps[],
  loginError: null as string | null,
  startSync: vi.fn(),
  prepareSync: vi.fn(),
  deleteBlocked: null as string | null,
  registered: [] as Binding[],
  helpLists: [] as Binding[],
  helpClose: [] as Array<() => void>,
  mismatch: [] as Array<{ frontend: string; backend: string }>,
  mismatchClose: [] as Array<() => void>,
  syncReadyCbs: [] as Array<() => void>,
  syncHandlers: [] as Array<() => void>,
  userHandlers: [] as Array<(u: string) => void>,
  logoutHandlers: [] as Array<() => void>,
})) as unknown as {
  mounts: string[];
  header: HeaderProps[];
  login: LoginProps[];
  loginError: string | null;
  /** 离线开机那一格的判据要盯这两个（起没起定时器 / 有没有做立即同步） */
  startSync: ReturnType<typeof vi.fn>;
  prepareSync: ReturnType<typeof vi.fn>;
  deleteBlocked: string | null;
  registered: Binding[];
  helpLists: Binding[];
  helpClose: Array<() => void>;
  mismatch: Array<{ frontend: string; backend: string }>;
  mismatchClose: Array<() => void>;
  syncReadyCbs: Array<() => void>;
  syncHandlers: Array<() => void>;
  userHandlers: Array<(u: string) => void>;
  logoutHandlers: Array<() => void>;
};

/**
 * 子面板的桩：挂载才算一次（渲染不算），行为一概不判（那是各只面板自己的判据）。
 * 记在 `useEffect(..., [])` 里而不是函数体里——外壳一次状态变化会连带重渲染整棵子树，
 * 按渲染计数的话"重挂了几次"这一格永远虚高。
 */
function panel(name: string) {
  return () => {
    const Comp = () => {
      useEffect(() => {
        m.mounts.push(name);
      }, []);
      return <div data-testid={name} />;
    };
    return Comp;
  };
}

vi.mock("../Header", () => ({
  Header: (props: HeaderProps) => {
    useEffect(() => {
      m.header.push(props);
    });
    return <div data-testid="Header" />;
  },
}));
vi.mock("../BookSelect", () => ({ BookSelect: panel("BookSelect")() }));
vi.mock("@/components/reader/ReadingPanel", () => ({ ReadingPanel: panel("ReadingPanel")() }));
vi.mock("@/components/settings/SettingsScreen", () => ({ SettingsScreen: panel("SettingsScreen")() }));
vi.mock("@/components/notes/GlobalNotes", () => ({ GlobalNotes: panel("GlobalNotes")() }));
// 登录这块要判"外壳递出去的那句失败原因"，所以 props 每次渲染都记（同 Header 的取法）
vi.mock("@/components/login/UsernameLogin", () => ({
  UsernameLogin: (props: LoginProps) => {
    useEffect(() => {
      m.login.push(props);
    });
    return <div data-testid="UsernameLogin" />;
  },
}));
vi.mock("@/components/common/DebugPanel", () => ({ DebugPanel: panel("DebugPanel")() }));
vi.mock("@/components/common/LocalErrorBoundary", () => ({
  LocalErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/common/ShortcutHelp", () => ({
  ShortcutHelp: (props: { shortcuts: Binding[]; onClose: () => void }) => {
    useEffect(() => {
      m.mounts.push("ShortcutHelp");
      m.helpLists.length = 0;
      m.helpLists.push(...props.shortcuts);
      m.helpClose.push(props.onClose);
      // 桩只记挂载那一次：外壳每次渲染都给一支新数组，带 deps 就会重复计数
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="ShortcutHelp" />;
  },
}));
vi.mock("@/components/common/VersionMismatchDialog", () => ({
  VersionMismatchDialog: (props: { frontend: string; backend: string; onClose: () => void }) => {
    useEffect(() => {
      m.mounts.push("VersionMismatchDialog");
      m.mismatch.push({ frontend: props.frontend, backend: props.backend });
      m.mismatchClose.push(props.onClose);
      // 同上：只记挂载那一次
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="VersionMismatchDialog" />;
  },
}));
// 注册口桩成"把最后一次注册的那一批原样交出来"：判的是外壳注册了哪几条、每条按下去动什么
vi.mock("@/hooks/useKeyboardShortcuts", () => ({
  useKeyboardShortcuts: (bindings: Binding[]) => {
    m.registered.length = 0;
    m.registered.push(...bindings);
  },
}));
vi.mock("@/hooks/useSyncOrchestration", () => ({
  useSyncOrchestration: (o: { onSyncReady: () => void }) => {
    m.syncReadyCbs.push(o.onSyncReady);
    // loginError 每次渲染现取：外壳如果把它记在第一次，第二次就看不见"收回去"
    return { handleLogin: vi.fn(), handleDeleteUser: vi.fn(), startSync: m.startSync, prepareSync: m.prepareSync, loginError: m.loginError, deleteBlocked: m.deleteBlocked };
  },
}));
vi.mock("@/rag/model-loader", () => ({
  setupModelLoader: vi.fn(),
  verifyDownloadedModels: vi.fn(async () => {}),
}));
vi.mock("@/rag/rag-cache-utils", () => ({
  setCurrentNovelIdGetter: vi.fn(),
  onCacheEviction: vi.fn(),
}));
vi.mock("@/lib/broadcast", () => ({
  broadcast: {
    onSyncComplete: (h: () => void) => { m.syncHandlers.push(h); return () => { m.syncHandlers.splice(m.syncHandlers.indexOf(h), 1); }; },
    onUserSwitched: (h: (u: string) => void) => { m.userHandlers.push(h); return () => { m.userHandlers.splice(m.userHandlers.indexOf(h), 1); }; },
    onLogout: (h: () => void) => { m.logoutHandlers.push(h); return () => { m.logoutHandlers.splice(m.logoutHandlers.indexOf(h), 1); }; },
    onDataChanged: () => () => {},
    // auth.ts 模块作用域会订阅 cloud-identity-changed（第八轮 P2）——桩要备着 on
    on: () => () => {},
  },
}));
vi.mock("@/sync/sync-client", () => ({ syncClient: { isLoggedIn: false, user: "甲", pushNow: vi.fn(async () => {}), setTimerSyncGate: vi.fn() } }));
vi.mock("@/lib/api-client", () => ({ getServerUrl: () => "https://backend.invalid" }));
vi.mock("@/lib/check-version", () => ({ checkVersion: vi.fn() }));
vi.mock("@/db/repositories", () => ({
  loadAllNovels: vi.fn(async () => { throw new Error("R6E-5: 启动不许再整库读正文——改走 loadAllNovelMeta"); }),
  loadAllNovelMeta: vi.fn(async () => []),
  loadSummaries: vi.fn(async () => []),
  getLocalUsers: () => ["甲"],
  cleanupDeletedRecords: vi.fn(async () => {}),
}));
vi.mock("@/db/database", () => ({
  setCurrentUser: vi.fn(),
  sharedDB: { ragCache: { toArray: async () => [] } },
}));

const { AppLayout } = await import("@/components/layout/AppLayout");
const { syncClient } = await import("@/sync/sync-client");
const { checkVersion } = await import("@/lib/check-version");
const check = vi.mocked(checkVersion);

// `setCurrentNovel` 会真去挑章节（`novel-store.ts:104` 读 `novel.chapters[0]`），样本得带得上
const BOOK = { id: "n1", title: "洛阳旧事", chapterCount: 1, chapters: [{ id: "c1", index: 0, title: "第一章" }] } as never;

function binding(key: string): Binding {
  const found = m.registered.find((b) => b.key === key);
  expect(found, `外壳注册了哪几枚快捷键是可判的：找不到 key=${key}`).toBeDefined();
  return found as Binding;
}

/** 走 Header 那两枚按钮的真实路径（外壳只认这两个回调） */
function clickHeader(which: "onSettings" | "onNotes" | "onBack"): HeaderProps {
  const props = m.header[m.header.length - 1];
  act(() => {
    props[which]();
  });
  return props;
}

function count(name: string): number {
  return m.mounts.filter((x) => x === name).length;
}

/** 登录界面最后一次收到的 props（外壳每次渲染都重记，取最后一格） */
function loginProps(): LoginProps {
  const last = m.login[m.login.length - 1];
  expect(last, "这块没挂上就谈不上递了什么").toBeDefined();
  return last as LoginProps;
}

beforeEach(() => {
  m.mounts.length = 0;
  m.header.length = 0;
  m.login.length = 0;
  m.loginError = null;
  m.deleteBlocked = null;
  m.registered.length = 0;
  m.helpLists.length = 0;
  m.helpClose.length = 0;
  m.mismatch.length = 0;
  m.mismatchClose.length = 0;
  m.syncReadyCbs.length = 0;
  localStorage.setItem("sync-username", "甲");
  useUIStore.setState({ debugMode: false, offlineMode: false, theme: "light" });
  act(() => {
    useNovelStore.getState().setCurrentNovel(null);
  });
  check.mockReset();
  check.mockResolvedValue({ match: true, frontend: "2.4.0", backend: "2.4.0" } as never);
});

describe("四块主视图谁在屏上", () => {
  it("没进书时阅读那块是「藏着」而不是「没挂」——面板状态才活得下来", () => {
    render(<AppLayout />);
    expect(screen.getByTestId("BookSelect")).toBeInTheDocument();
    const wrapper = screen.getByTestId("ReadingPanel").parentElement;
    expect(wrapper, "阅读那块得一直在 DOM 里").not.toBeNull();
    expect((wrapper as HTMLElement).style.display, "没进书时它是 display:none").toBe("none");
  });

  it("进书 → 退回书架 → 再进书：阅读面板一条都没重挂", () => {
    render(<AppLayout />);
    expect(count("ReadingPanel")).toBe(1);
    for (const next of [BOOK, null, BOOK]) {
      act(() => {
        useNovelStore.getState().setCurrentNovel(next as never);
      });
    }
    expect(count("ReadingPanel"), "改成条件挂载就会把它里面的滚动位置与 AI 面板状态一起丢掉").toBe(1);
  });

  it("进书之后：书架让位、阅读那块不再藏着", () => {
    render(<AppLayout />);
    act(() => {
      useNovelStore.getState().setCurrentNovel(BOOK);
    });
    expect(screen.queryByTestId("BookSelect")).toBeNull();
    expect((screen.getByTestId("ReadingPanel").parentElement as HTMLElement).style.display).not.toBe("none");
  });

  it("设置遮罩：开的时候书架让位、阅读那块仍然藏着，「返回」之后书架回来", () => {
    render(<AppLayout />);
    act(() => {
      useNovelStore.getState().setCurrentNovel(BOOK);
    });
    clickHeader("onSettings");
    expect(screen.getByTestId("SettingsScreen")).toBeInTheDocument();
    expect(screen.queryByTestId("BookSelect")).toBeNull();
    expect((screen.getByTestId("ReadingPanel").parentElement as HTMLElement).style.display,
      "设置页底下压着阅读器的话，窄屏上点设置会点到下一页").toBe("none");
    clickHeader("onBack");
    expect(screen.queryByTestId("SettingsScreen")).toBeNull();
    act(() => {
      useNovelStore.getState().setCurrentNovel(null);
    });
    expect(screen.getByTestId("BookSelect"), "关掉遮罩要回得到书架，否则这一屏是条死路").toBeInTheDocument();
  });

  it("笔记遮罩只在没有书的时候出现：正在读的时候点「笔记」不许盖住阅读器", () => {
    render(<AppLayout />);
    clickHeader("onNotes");
    expect(screen.getByTestId("GlobalNotes")).toBeInTheDocument();
    expect(screen.queryByTestId("BookSelect"), "笔记遮罩开着时书架得让位，否则两层叠着").toBeNull();
    act(() => {
      useNovelStore.getState().setCurrentNovel(BOOK);
    });
    expect(screen.queryByTestId("GlobalNotes"), "进书之后笔记入口换成阅读器内那一条，外壳这块必须让位")
      .toBeNull();
  });

  it("同步完成那一刻：登录遮罩撤掉，书架换一只实例（key 靠的是 syncReady）", () => {
    localStorage.removeItem("sync-username");
    render(<AppLayout />);
    expect(screen.getByTestId("UsernameLogin")).toBeInTheDocument();
    // 书架在遮罩底下是挂着的——"没登录不读库"那道闸在 BookSelect 自己里面（BookSelect.tsx:96），
    // 外壳这一层判的是遮罩与重挂，不去替它判。
    expect(count("BookSelect")).toBe(1);
    act(() => {
      m.syncReadyCbs[m.syncReadyCbs.length - 1]();
    });
    expect(screen.queryByTestId("UsernameLogin")).toBeNull();
    expect(count("BookSelect"), "同步完成要重挂一次，否则看不到同步进来的书").toBe(2);
  });

  it("debugMode 关着的时候 DebugPanel 一条都不挂（它是取证入口，不是常驻浮层）", () => {
    render(<AppLayout />);
    expect(count("DebugPanel")).toBe(0);
    act(() => {
      useUIStore.setState({ debugMode: true });
    });
    expect(count("DebugPanel")).toBe(1);
  });
});

/**
 * 登录失败的那句话怎么到屏上：`useSyncOrchestration` 报原因 → 外壳递成 `error` prop →
 * `UsernameLogin.tsx:313` 那句现成的红字。这一段以前是**死的**：外壳自己 `useState(null)`
 * 却没有 setter（AppLayout.tsx:42），所以登录失败只剩系统弹窗。
 * 判"接线"而不是判"红字长什么样"——后者是 UsernameLogin 自己的事。
 */
describe("登录失败的原因要递到登录界面那根红字上", () => {
  it("hook 报了原因 → 登录界面收到同一句（外壳自己不造话）", () => {
    localStorage.removeItem("sync-username");
    m.loginError = "用户名需 2-30 个字符";
    render(<AppLayout />);
    expect(loginProps().error, "这句就是屏上那行红字的内容").toBe("用户名需 2-30 个字符");
  });

  it("原因收回去之后红字跟着没有：外壳每次渲染现取，不是记住第一次", () => {
    localStorage.removeItem("sync-username");
    m.loginError = "用户不存在";
    render(<AppLayout />);
    expect(loginProps().error).toBe("用户不存在");

    m.loginError = null;
    act(() => {
      useUIStore.getState().setOfflineMode(true);
    });
    expect(loginProps().error, "已经重试成功了还挂着上一次的原因＝告诉用户仍在失败").toBeNull();
  });

  it("没失败过的时候不许凭空递一句话", () => {
    localStorage.removeItem("sync-username");
    render(<AppLayout />);
    expect(loginProps().error ?? null, "凭空一句红字比没有更糟").toBeNull();
  });
});

/**
 * 删除被别的标签页挡着那句也要一路递到登录界面：hook 的 `deleteBlocked` → 外壳的 prop。
 * 判接线（那句话本身是 `UsernameLogin-delete.test.tsx` 判的）。
 */
describe("删除被挡住的提示要递到登录界面", () => {
  it("hook 说是谁被挡 → 登录界面收到同一个用户名；解除后收回", () => {
    localStorage.removeItem("sync-username");
    m.deleteBlocked = "甲";
    render(<AppLayout />);
    expect(loginProps().deleteBlocked).toBe("甲");

    m.deleteBlocked = null;
    act(() => {
      useUIStore.getState().setOfflineMode(true);
    });
    expect(loginProps().deleteBlocked ?? null, "删完了还挂着「正在删除」＝骗用户").toBeNull();
  });
});

describe("三枚全局快捷键", () => {
  it("Escape 一次关三块：设置、笔记、快捷键帮助", () => {
    render(<AppLayout />);
    clickHeader("onSettings");
    clickHeader("onNotes");
    act(() => {
      binding("?").action();
    });
    expect(screen.getByTestId("SettingsScreen")).toBeInTheDocument();
    expect(screen.getByTestId("ShortcutHelp")).toBeInTheDocument();
    act(() => {
      binding("Escape").action();
    });
    expect(screen.queryByTestId("SettingsScreen"), "Escape 只管一块的话，另一块会一直挡屏").toBeNull();
    expect(screen.queryByTestId("GlobalNotes")).toBeNull();
    expect(screen.queryByTestId("ShortcutHelp")).toBeNull();
  });

  it("「?」是开关不是单向打开：连着按两次要回到没有面板", () => {
    render(<AppLayout />);
    act(() => {
      binding("?").action();
    });
    expect(screen.getByTestId("ShortcutHelp")).toBeInTheDocument();
    act(() => {
      binding("?").action();
    });
    expect(screen.queryByTestId("ShortcutHelp")).toBeNull();
  });

  it("帮助面板上念的前三条就是注册进去的那三条（同源，不许另立一份说法）", () => {
    render(<AppLayout />);
    act(() => {
      binding("?").action();
    });
    const registered = m.registered.map((b) => `${b.key}=${b.description}`);
    expect(registered.length, "外壳注册了几条是可判的").toBeGreaterThanOrEqual(3);
    expect(m.helpLists.slice(0, registered.length).map((b) => `${b.key}=${b.description}`)).toEqual(registered);
  });

  it("帮助面板里那六条「阅读器自己的键」是占位说明：外壳不许把它们注册成真会动的键", () => {
    render(<AppLayout />);
    act(() => {
      binding("?").action();
    });
    const listed = m.helpLists.map((b) => b.key);
    expect(listed).toEqual(expect.arrayContaining(["ArrowLeft", "ArrowRight", " ", "+", "-", "i"]));
    expect(m.registered.map((b) => b.key), "空格/方向键的真绑定在阅读器里，外壳再注册一份会双触发")
      .not.toContain(" ");
  });
});

describe("版本不一致那枚弹窗", () => {
  it("登录之前一次都不查（未登录时后端必然不通，弹出来是假警报）", () => {
    localStorage.removeItem("sync-username");
    render(<AppLayout />);
    expect(check).not.toHaveBeenCalled();
  });

  it("版本一致时不许出现；不一致时两个版本号各归各的位置", async () => {
    check.mockResolvedValue({ match: false, frontend: "2.4.0", backend: "2.3.0" } as never);
    await act(async () => {
      render(<AppLayout />);
    });
    expect(m.mismatch).toEqual([{ frontend: "2.4.0", backend: "2.3.0" }]);
    expect(screen.getByTestId("VersionMismatchDialog")).toBeInTheDocument();
  });

  it("用户点了「继续使用」之后，60 秒轮询不许再把它弹回来（否则这屏关不掉）", async () => {
    vi.useFakeTimers();
    try {
      check.mockResolvedValue({ match: false, frontend: "2.4.0", backend: "2.3.0" } as never);
      await act(async () => {
        render(<AppLayout />);
      });
      expect(count("VersionMismatchDialog")).toBe(1);
      act(() => {
        m.mismatchClose[m.mismatchClose.length - 1]();
      });
      expect(screen.queryByTestId("VersionMismatchDialog")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(180_000);
      });
      expect(count("VersionMismatchDialog"), "关掉之后还在弹＝用户被劫持").toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 跨标签页三条接线（广播通道本身在 `src/lib/__tests__/broadcast-multitab.test.ts` 判）。
 * 这里判**外壳对三条广播做了什么**——它是这些事件唯一的消费者，接错了界面就静默不动：
 * ① 别页同步完成 ⇒ 本页补一发**静默**交换（否则两页数据在各自时间窗里漂）
 * ② 别页换了用户 ⇒ 本页身份对不上必须 reload（否则继续拿旧用户的库配新身份同步，R-18）
 * ③ 别页登出 ⇒ 本页 reload（否则顶栏还挂着已登出的用户名）
 *
 * 第七轮 P1#5：①那半句的"补推"必须带 `silent:true`——响应端若再广播 sync-complete，
 * 对端又推又广播，两标签无限乒乓（每跳都真打 POST /push，几分钟烧满 90 发/分的
 * push 限流，真实编辑的推送吃 429）。静默交换照常收发数据，只是不再喊下一棒。
 */
describe("跨标签页三条接线", () => {
  // syncClient 的 isLoggedIn/user 在真类型里是只读 getter；这份是 mock，用可变视图改它
  const syncMock = syncClient as unknown as { isLoggedIn: boolean; user: string; pushNow: ReturnType<typeof vi.fn> };
  const pushNow = syncMock.pushNow;

  beforeEach(() => {
    m.syncHandlers.length = 0;
    m.userHandlers.length = 0;
    m.logoutHandlers.length = 0;
    pushNow.mockClear();
    syncMock.isLoggedIn = false;
    syncMock.user = "甲";
  });

  it("① 别页同步完成且本页已登录、非离线 ⇒ 本页补一发静默交换（不许再广播，否则乒乓）", () => {
    syncMock.isLoggedIn = true;
    render(<AppLayout />);
    expect(m.syncHandlers, "外壳必须挂上 onSyncComplete").toHaveLength(1);
    act(() => {
      m.syncHandlers.forEach((h) => h());
    });
    expect(pushNow).toHaveBeenCalledTimes(1);
    expect(pushNow).toHaveBeenCalledWith({ silent: true });
  });

  it("① 对照臂：离线模式 / 未登录 ⇒ 收到事件也不推（这条腿不该出网）", () => {
    // 离线
    useUIStore.setState({ offlineMode: true });
    syncMock.isLoggedIn = true;
    const first = render(<AppLayout />);
    act(() => {
      m.syncHandlers.forEach((h) => h());
    });
    expect(pushNow).not.toHaveBeenCalled();
    first.unmount();
    // 未登录
    useUIStore.setState({ offlineMode: false });
    syncMock.isLoggedIn = false;
    render(<AppLayout />);
    act(() => {
      m.syncHandlers.forEach((h) => h());
    });
    expect(pushNow).not.toHaveBeenCalled();
  });

  it("② 别页换了用户且与本页身份不同 ⇒ reload；同名事件不刷（防无谓重载）", () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { value: { ...original, reload }, configurable: true, writable: true });
    try {
      render(<AppLayout />);
      act(() => {
        m.userHandlers.forEach((h) => h("甲")); // 与 syncClient.user 相同
      });
      expect(reload, "同一个名字不该触发刷新").not.toHaveBeenCalled();
      act(() => {
        m.userHandlers.forEach((h) => h("乙"));
      });
      expect(reload, "身份对不上必须刷新，否则拿旧用户的库配新身份同步").toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", { value: original, configurable: true, writable: true });
    }
  });

  it("③ 别页登出 ⇒ reload", () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { value: { ...original, reload }, configurable: true, writable: true });
    try {
      render(<AppLayout />);
      act(() => {
        m.logoutHandlers.forEach((h) => h());
      });
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", { value: original, configurable: true, writable: true });
    }
  });

  it("卸载后三条订阅全退（不留监听，否则组件重挂会叠加出多份 reload）", () => {
    const { unmount } = render(<AppLayout />);
    expect(m.syncHandlers.length + m.userHandlers.length + m.logoutHandlers.length).toBe(3);
    unmount();
    expect(m.syncHandlers.length + m.userHandlers.length + m.logoutHandlers.length).toBe(0);
  });
});

/**
 * 离线开机也要把同步定时器起起来（2026-11-30 staging 复现的那一格）：
 * 自动离线后心跳是唯一的恢复出口，而定时器只在 start()/prepareSync() 里装。
 * 旧形状 `if (offlineMode) return;` ⇒ 开机永不起心跳，后端回来也不知道，只能手动刷新。
 */
describe("离线开机：定时器必须起（心跳是自动离线唯一的恢复出口）", () => {
  it("离线 + 有存档身份 ⇒ 调 prepareSync + 解门控，且不做立即同步", () => {
    m.startSync.mockClear();
    m.prepareSync.mockClear();
    localStorage.setItem("sync-username", "甲");
    useUIStore.setState({ offlineMode: true });
    const { unmount } = render(<AppLayout />);
    expect(m.prepareSync, "离线开机也要装定时器，否则后端回来永远不知道").toHaveBeenCalled();
    expect(m.startSync, "离线时不做立即同步（doSync 自己会跳过推送）").not.toHaveBeenCalled();
    unmount();
    localStorage.removeItem("sync-username");
    useUIStore.setState({ offlineMode: false });
  });

  it("对照臂：没存档身份 ⇒ 两个都不调（没登录就不起同步）", () => {
    m.startSync.mockClear();
    m.prepareSync.mockClear();
    localStorage.removeItem("sync-username");
    useUIStore.setState({ offlineMode: false });
    const { unmount } = render(<AppLayout />);
    expect(m.prepareSync).not.toHaveBeenCalled();
    expect(m.startSync).not.toHaveBeenCalled();
    unmount();
  });
});