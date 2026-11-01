/**
 * 「云端书库」这块设置面板的直接判据。
 *
 * 判的是**这块面板会不会说谎**，不判云端本身（云层在 `src/cloud/__tests__` 那边）：
 * - 三态必须各说各话（口径 ㉒）：未开启／已开启但未登录／已登录——徽章与能按的按钮都不一样。
 * - **没开启时「检查」不许能按**（按下去就是白打公网）。
 * - 地址与钥匙只落本机那一条记录，且落的是规范化后的值。
 * - 登录失败要说准是哪一格：密码不对 ≠ 没填地址 ≠ 没登录（`aff23c0` 那一整套实话的形状）。
 * - 「检查」那三行读数不许合并成"云端没有书"这一句假话。
 *
 * 这一档不引任何真公网：把假云的 `fetchImpl` 挂成全局 `fetch`，
 * 面板走的还是产品自己那套拼 URL 的手（`src/cloud/client.ts`）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { sharedDB } from "@/db/database";
import { CloudSettings } from "../CloudSettings";
import { createFakeCloud } from "@/cloud/fake-cloud";

const EMAIL = "reader@example.org";
const PASSWORD = "hunter2-hunter2";
const FAKE_URL = "http://127.0.0.1:59999/cloud";

let fake: ReturnType<typeof createFakeCloud>;
const realFetch = globalThis.fetch;

// 第八轮 P3 深审：面板的 promise 路径要有「失败要说话」的判据。四只手包一层 pass-through
// 的 vi.fn，平时走真实现（假云那套照旧），臂里用 mockRejectedValueOnce/mockImplementationOnce 注入失败。
vi.mock("@/cloud/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/auth")>();
  return {
    ...actual,
    saveCloudConfig: vi.fn(actual.saveCloudConfig),
    saveCloudSession: vi.fn(actual.saveCloudSession),
    clearCloudSession: vi.fn(actual.clearCloudSession),
  };
});
vi.mock("@/cloud/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/client")>();
  return { ...actual, probeCloud: vi.fn(actual.probeCloud) };
});

beforeEach(async () => {
  localStorage.clear();
  await sharedDB.settings.clear();
  fake = createFakeCloud({ books: [] });
  globalThis.fetch = fake.fetchImpl as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  cleanup();
  vi.restoreAllMocks();
});

async function renderPanel() {
  render(<CloudSettings />);
  return screen.findByRole("checkbox", { name: /启用云端书库/ });
}

describe("三态（㉒）：各说各话", () => {
  it("初始是「未开启」，那颗「检查」按不下去", async () => {
    await renderPanel();
    await screen.findByText("未开启");
    expect(screen.getByRole("button", { name: /检查/ }).hasAttribute("disabled")).toBe(true);
    // 没开启时登录区根本不该出现（出现了就会有人以为要先登录才能用应用）
    expect(screen.queryByRole("button", { name: /登录云端/ })).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("打开开关但没登录 → 「已开启 · 未登录」，登录区出现，检查这时能按", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByText("已开启 · 未登录")).toBeTruthy());
    expect(screen.getByRole("button", { name: /登录云端/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /检查/ }).hasAttribute("disabled")).toBe(false);
    const record = await sharedDB.settings.get("cloud-config:_anonymous");
    expect((record?.value as { enabled?: boolean }).enabled).toBe(true);
  });

  it("登录后徽章换成「已登录」，退出之后回到「已开启 · 未登录」并且会话从库里消失", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    await waitFor(() => expect(screen.getByText("已登录")).toBeTruthy());
    // 登录顺手把刚填的地址落了盘（不然登录成功后状态一刷新，输入框会被空配置盖回去）
    expect((await sharedDB.settings.get("cloud-config:_anonymous"))?.value).toBeTruthy();
    expect((await sharedDB.settings.get("cloud-auth:_anonymous"))?.value).toBeTruthy();

    // 2026-10-16 制作人在这一支问过"云端用户填在哪"：登录之后登录框收起来了，
    // 所以这句"两个身份是两件事、要换账号点退出云端"必须在**已登录这一支**也说一遍
    expect(screen.getByText(/与书架上那个本地用户名是两件事/)).toBeTruthy();
    expect(screen.getByText(/点右边「退出云端」/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /退出云端/ }));
    await waitFor(() => expect(screen.getByText("已开启 · 未登录")).toBeTruthy());
    expect(await sharedDB.settings.get("cloud-auth:_anonymous")).toBeUndefined();
  });
});

describe("地址与钥匙：只落本机，落的是规范化值", () => {
  it("填完点保存 → 库里存的是去掉尾斜杠的地址，输入框跟着显示同一个值", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: `${FAKE_URL}/` } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.click(screen.getByRole("button", { name: /保存地址与密钥/ }));

    await waitFor(() => expect(String(screen.getByLabelText("项目地址").getAttribute("value"))).toBe(FAKE_URL));
    const record = await sharedDB.settings.get("cloud-config:_anonymous");
    expect((record?.value as { baseUrl: string }).baseUrl).toBe(FAKE_URL);
    // 保存这一发不该打到云上去
    expect(fake.calls.filter((c) => c.path.includes("/rest/v1/"))).toHaveLength(0);
  });

  it("密码不对 → 说的是「邮箱或密码不对」，并且带一句「账号在控制台创建」，不许只报「登录失败」", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: "错的密码" } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("邮箱或密码不对");
    expect(alert.textContent).toContain("没有注册入口");
  });

  it("没填地址就点登录 → 说的是「还没填云端地址与密钥」，不许转圈也不许报「连不上」", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("还没填云端地址与密钥");
    expect(fake.calls.filter((c) => c.path.includes("/auth/v1/token"))).toHaveLength(0);
  });
});

describe("「检查」那三行读数不许合成一句假话", () => {
  it("开了但没登录 → 说「还没登录云端账号」，不许说成「云端没有书」", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));

    await waitFor(() => expect(screen.getByText(/还没登录云端账号/)).toBeTruthy());
    expect(screen.queryByText(/读得到目录/)).toBeNull();
  });

  it("登录后 → 报「能读到云端书库：N 本」，并且明说这一版没验写入那一格", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    await screen.findByText("已登录");

    fireEvent.click(screen.getByRole("button", { name: /检查/ }));
    await waitFor(() => expect(screen.getByText(/能读到云端书库：0 本/)).toBeTruthy());
    expect(screen.getByText(/这里只检查/)).toBeTruthy();
  });

  /**
   * 钥匙不对时云端**照样回话**（401 `Invalid API key`），所以 `reachable` 是 `true`。
   * 第一行要是写成「地址与密钥没问题」，它就会和第三行当场打嘴——用户看到的第一行是绿的，
   * 就只会去反复确认自己有没有复制错地址。这一条钉的是"读数不许互相说谎"。
   */
  it("钥匙不对 → 第三行说准那一格，第一行不许顺嘴说「密钥没问题」", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: "another-ascii-key" } });
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));

    await waitFor(() => expect(screen.getByText(/Invalid API key/)).toBeTruthy());
    expect(screen.getByText(/云端连接正常/)).toBeTruthy();
    expect(screen.queryByText(/地址与密钥没问题/)).toBeNull();
    // 2026-10-16 加的那一行：红字只回答"哪儿不对"，还得说"下一步做什么"——
    // 制作人当天真撞的就是这一格（界面那时只说"地址或 key 不对"，没说去哪核对什么）
    expect(document.querySelector("[data-cloud-fix-hint]")?.textContent, "得给可行动的那一步").toMatch(/不是同一朵云|各复制一次/);
  });

  it("对照臂：坏在「地址根本连不上」时给的是**另一句**（不许和「钥匙不对」混成一句）", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    // 摆一份**还没过期**的会话（这样第一行不会变成"没登录"），再把 fetch 打成"连不上" ⇒ 这一格的形状就是 offline
    await sharedDB.settings.put({
      key: "cloud-auth:_anonymous",
      value: { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3_600_000, userSub: "s" },
    });
    globalThis.fetch = (() => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));

    await waitFor(() => expect(document.querySelector("[data-cloud-fix-hint]")).toBeTruthy());
    const hint = document.querySelector("[data-cloud-fix-hint]")!.textContent ?? "";
    expect(hint, "连不上要给「核对地址」那一步").toMatch(/核对|解析/);
    expect(hint, "连不上却教人去换钥匙＝把人支错方向").not.toMatch(/不是同一朵云|各复制一次/);
  });

  it("key 里有非 ASCII → 第一行不许说「连接正常」，且假云零命中", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: "钥匙里有中文" } });
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));

    await waitFor(() => expect(screen.getByText(/无法发送的字符/)).toBeTruthy());
    expect(screen.queryByText(/云端连接正常/)).toBeNull();
    expect(screen.getByText("❌ 云端没有响应")).toBeTruthy();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("云端云端书库还没有初始化（真云实测形状，文档 §22）", () => {
  it("第三行要说「云端书库还没有初始化」，不许说成「云端没有这个文件」", async () => {
    fake = createFakeCloud({ books: [], tableMissing: true });
    globalThis.fetch = fake.fetchImpl as unknown as typeof fetch;

    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.click(screen.getByRole("button", { name: "保存地址与密钥" }));
    // 保存是异步落库的：不等它落定就去点「检查」，面板会拿旧的（空的）地址去探——
    // 这一格单跑绿、整档红就是这个时序洞（坑 95 同族）
    await waitFor(async () => {
      const record = await sharedDB.settings.get("cloud-config:_anonymous");
      expect((record?.value as { baseUrl?: string }).baseUrl).toBe(FAKE_URL);
    });
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));

    await screen.findByText("✅ 云端连接正常");
    expect(screen.getByText(/云端书库还没有初始化/).textContent).not.toContain("没有这个文件");
    expect(screen.queryByText("云端没有这个文件")).toBeNull();
  });
});

/**
 * 表建好之后紧接着会撞上的那一格（真云实测 401 `42501 permission denied for table cloud_books`，文档 §25.2）。
 * 已登录的人撞上它时，旧分类会说成「地址或钥匙不对」——钥匙其实是对的（不对就回不到"哪张表"这一句），
 * 照那句去改地址的人只会白折腾。这一档钉的是：**第三行点名授权，且不许出现「钥匙」二字。**
 */
describe("表在、但登录角色没被授权（真云实测 401 42501，文档 §25.3）", () => {
  it("已登录点「检查」→ 第一行仍说「连接正常」，第三行说「没有给这个账号授权」，不许说钥匙不对", async () => {
    fake = createFakeCloud({ books: [], grantDenied: true });
    globalThis.fetch = fake.fetchImpl as unknown as typeof fetch;

    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    await waitFor(() => expect(screen.getByText("已登录")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /检查/ }));
    await screen.findByText("✅ 云端连接正常");
    const line = await screen.findByText(/没有给这个账号授权/);
    expect(line.textContent).not.toContain("钥匙");
    expect(screen.queryByText(/地址或钥匙不对/)).toBeNull();
  });
});

/**
 * 审计第 8 条：**云端登录进行中关开关，被旧 `cfg` 写回 `enabled:true`**。
 *
 * `handleLogin` 开头用点登录那一刻的 `cfg` 组 `effective`（其中 `enabled:true`）落盘；这发
 * read-modify-write 还在飞的时候用户把开关关掉，两发交错、登录那发晚落地 ⇒ 用户明明关了，
 * 界面/库里又变成开着。这条把"写 enabled:true 的那次落盘"拖慢 60ms，让关开关那发先写。
 * 登录故意用错密码（后面会失败）：旧路径失败时直接 return、不再 refresh，界面就停在旧值上。
 */
describe("登录途中关掉开关：旧配置不许把它写回去", () => {
  it("登录那发被拖慢、用户中途关掉 ⇒ 库里与界面都必须是「关」（登录失败也不许弹回来）", async () => {
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: "错的密码" } });

    const realPut = sharedDB.settings.put.bind(sharedDB.settings);
    const spy = vi.spyOn(sharedDB.settings, "put").mockImplementation((async (row: { key: string; value: { enabled?: boolean } }) => {
      // 登录那发带着 enabled:true；把它拖慢，模拟"读到旧快照、落盘却晚到"
      if (row.value?.enabled === true) await new Promise((r) => setTimeout(r, 60));
      return realPut(row as never);
    }) as never);

    try {
      fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
      // 登录那发还在飞（被拖慢），用户中途关开关
      fireEvent.click(toggle);
      await screen.findByText("未开启");
      // 登录这一发会失败（密码不对）：旧路径失败时直接 return、不再 refresh
      await screen.findByRole("alert");

      expect(
        (await sharedDB.settings.get("cloud-config:_anonymous"))?.value,
        "库里被登录那发写回 enabled:true 了：刷新/重开又变成开着",
      ).toMatchObject({ enabled: false });
      expect(
        (screen.getByRole("checkbox", { name: /启用云端书库/ }) as HTMLInputElement).checked,
        "用户中途关掉的开关在界面上被旧配置弹回开了",
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

// 第七轮 P2：SyncPage 的「暂停云端上传与取回」走 saveCloudConfig({enabled:false}) →
// gate 翻 off——cfg 只在挂载时读一次的话，同屏上方这块停在旧态（开关看着勾着、一次点不回「开」）
describe("gate 翻动后 cfg 必须重读（P2）", () => {
  it("外部把云端关掉 ⇒ 复选框跟着取消勾选", async () => {
    const checkbox = await renderPanel();
    fireEvent.click(checkbox); // 打开（handleToggle 落库 enabled:true）
    await waitFor(() => expect(checkbox).toBeChecked());

    const { saveCloudConfig } = await import("@/cloud/auth");
    await saveCloudConfig({ enabled: false });

    await waitFor(() => expect(checkbox, "停在旧态＝用户一次点不回「开」").not.toBeChecked());
  });
});

// ================================================================ 失败要说话（第八轮 P3 深审）
// 五条 promise 路径的失败形状各不相同：开关腿连 try 都没有、保存/登录/退出/检查四条
// try/finally 没有 catch——rejection 漏到 React 事件 handler 外＝静默无反应（busy 复位、
// 无提示、unhandled rejection）。每一臂钉「屏上有一句能行动的话」＋各自的后果面。
describe("失败要说话：五条 promise 路径不许静默（P3 深审）", () => {
  it("开关腿：saveCloudConfig 抛 ⇒ 屏上有话，开关停在原态（不许无声弹回）", async () => {
    const auth = await import("@/cloud/auth");
    vi.mocked(auth.saveCloudConfig).mockRejectedValueOnce(new Error("库被锁住"));
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("开关没存上");
    expect(alert.textContent).toContain("库被锁住");
    await settledOff();
    expect(screen.getByText("未开启")).toBeTruthy();
  });

  it("保存腿：saveCloudConfig 抛 ⇒ 屏上有话（busy 照常复位）", async () => {
    const auth = await import("@/cloud/auth");
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    vi.mocked(auth.saveCloudConfig).mockRejectedValueOnce(new Error("配额满"));
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.click(screen.getByRole("button", { name: /保存地址与密钥/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("地址与密钥没存上");
    expect(alert.textContent).toContain("配额满");
    // busy 复位＝按钮能再按（finally 那一格不许被 catch 挤掉）
    expect((screen.getByRole("button", { name: /保存地址与密钥/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("检查腿：probeCloud 抛 ⇒ 屏上有话，不冒充成功读数", async () => {
    const client = await import("@/cloud/client");
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    vi.mocked(client.probeCloud).mockRejectedValueOnce(new Error("网络断了"));
    fireEvent.click(screen.getByRole("button", { name: /检查/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("检查没做成");
    expect(alert.textContent).toContain("网络断了");
    expect(screen.queryByText(/能读到/)).toBeNull();
  });

  it("登录腿 fail-closed 要说话：saveCloudSession 抛（清账手炸的形状）⇒ 屏上有话，且会话不许落盘", async () => {
    const auth = await import("@/cloud/auth");
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    vi.mocked(auth.saveCloudSession).mockRejectedValueOnce(new Error("清账手炸了"));
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("登录没完成");
    expect(alert.textContent).toContain("清账手炸了");
    // fail-closed 的可观察面：sweep 排在会话落盘之前，它炸了会话就不许写进库
    await settledOff();
    expect(await sharedDB.settings.get("cloud-auth:_anonymous"), "会话没落盘＝账号没有换过去").toBeUndefined();
  });

  it("退出腿先删后清：clearCloudSession 删完才抛 ⇒ 屏上有话，且徽章必须跟盘上的真话（回到未登录）", async () => {
    const auth = await import("@/cloud/auth");
    const toggle = await renderPanel();
    fireEvent.click(toggle);
    await screen.findByText("已开启 · 未登录");
    fireEvent.change(screen.getByLabelText("项目地址"), { target: { value: FAKE_URL } });
    fireEvent.change(screen.getByLabelText(/Publishable Key/), { target: { value: fake.key } });
    fireEvent.change(screen.getByLabelText("云端邮箱"), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText("云端密码"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /登录云端/ }));
    await screen.findByText("已登录");

    // 真删（走默认 pass-through 那条腿）之后才抛＝「先删后清」顺序的实况
    vi.mocked(auth.clearCloudSession).mockImplementationOnce(async (...a: Parameters<typeof auth.clearCloudSession>) => {
      await auth.clearCloudSession(...a);
      throw new Error("清账炸了");
    });
    fireEvent.click(screen.getByRole("button", { name: /退出云端/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("退出没做完");
    expect(alert.textContent).toContain("清账炸了");
    // 会话在盘上已经没了 ⇒ 徽章必须重读到「未登录」，不许停在已登录骗人
    await waitFor(() => expect(screen.getByText("已开启 · 未登录")).toBeTruthy());
    expect(await sharedDB.settings.get("cloud-auth:_anonymous")).toBeUndefined();
  });
});

/** 等异步尾巴（Dexie 写／catch 里的刷新）落定 */
async function settledOff() {
  await new Promise((r) => setTimeout(r, 0));
}
