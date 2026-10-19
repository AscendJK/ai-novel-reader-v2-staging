import { expect, type Locator, type Page } from "@playwright/test";
import { openApp, sel } from "./app";

/**
 * 设置页（2026-10-16 拆页后是**六页分栏**，`SettingsScreen.tsx`）的定位符与动作。
 *
 * 放在 pages/ 而不是各 spec 里：D 组管"配置存到哪"，C 组管"配置驱动出去的请求长什么样"，
 * 两边点的是同一批控件——抄两份的话产品改一次文案要记两处。
 *
 * 拆页后的页序（制作人拍：API 配置必须是第一个）：api → sync → voice → search → data → about。
 * `gotoSettingsPage` 走按钮上的 `data-settings-tab`（判据不按可见文案找，改文案不连带改判据）；
 * 落地页就是 api，进设置后不切页 = 在 API 配置那一页。
 */
export type SettingsTab = "api" | "sync" | "voice" | "search" | "data" | "about";

export async function gotoSettingsPage(page: Page, tab: SettingsTab): Promise<void> {
  await page.locator(`[data-settings-tab="${tab}"]`).click();
  await expect(page.locator(`[data-settings-page="${tab}"]`)).toBeVisible();
}

export const settings = (page: Page) => ({
  add: page.getByRole("button", { name: "添加 API" }),
  // `exact` 是被云端那块逼出来的：`getByRole(name)` 默认按**子串**匹配，设置屏现在多了
  // 「保存地址与密钥」那一枚，不加 exact 就是 strict mode violation（实测一次砸红 56 条）。
  save: page.getByRole("button", { name: "保存", exact: true }),
  name: page.locator("#api-name"),
  key: page.locator("#api-key"),
  baseUrl: page.locator("#api-baseurl"),
  model: page.locator("#api-model"),
  emptyList: page.getByText("暂无 API 配置，点击上方按钮添加"),
});

export async function signIn(page: Page, username: string): Promise<void> {
  await openApp(page);
  await sel.usernameSelect(page).selectOption({ value: "__new__" });
  await sel.newUsername(page).fill(username);
  await sel.loginSubmit(page).click();
  // 20 秒：满并发的"重 boot + 拉书架"实测要走十几秒（B7 量过），这条判据要红在
  // "永远进不去"上，而不是红在"这台机器此刻很忙"
  await expect(sel.loginGate(page)).toHaveCount(0, { timeout: 20_000 });
}

export async function signOut(page: Page): Promise<void> {
  // 不接 dialog 的话 Playwright 默认 dismiss，等于用户点了"取消"，根本退不出去
  page.once("dialog", (d) => d.accept());
  await page.getByTitle("退出登录").click();
  await expect(sel.loginGate(page)).toBeVisible({ timeout: 20_000 });
}

export async function openSettings(page: Page): Promise<void> {
  await sel.settingsButton(page).click();
  // 落地页是 API 配置（SettingsScreen 的 PAGES[0]，单测钉住）；标题在那页自己的壳上
  await expect(page.getByRole("heading", { name: "API 配置" })).toBeVisible();
}

/** 离开设置屏。用的是它自己顶部的「返回」——阅读器里那枚"书架"按钮在设置屏上并不存在。 */
export async function leaveSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "返回" }).click();
  await expect(page.getByRole("heading", { name: "API 配置" })).toHaveCount(0);
}

/** 走完"添加 API → 填表 → 保存"。不填的字段留产品默认（格式默认 OpenAI，流式默认开）。 */
export async function addProvider(
  page: Page,
  f: {
    name: string; key?: string; baseUrl?: string; model?: string; maxTokens?: number; contextWindow?: number;
    /** 「接口格式」那枚下拉。不填就是表单默认值 OpenAI——**Anthropic 那条腿只有这一处入口**，
     *  想让它进浏览器层就必须从这里选，别在测试里绕过界面直接写库（那就判不到"选了就真接上"） */
    format?: "openai" | "anthropic";
  },
): Promise<void> {
  const s = settings(page);
  await s.add.click();
  await s.name.fill(f.name);
  if (f.format !== undefined) await page.locator("#api-format").selectOption(f.format);
  if (f.key !== undefined) await s.key.fill(f.key);
  if (f.baseUrl !== undefined) await s.baseUrl.fill(f.baseUrl);
  if (f.model !== undefined) await s.model.fill(f.model);
  // 「上下文窗口」留空时按模型表取值；表里没有的模型（假厂商的 e2e-model 就是）默认 128k，
  // 要演"预算把原文挤掉"的那类判据就得把它填小。
  if (f.contextWindow !== undefined) await page.locator("#api-ctx").fill(String(f.contextWindow));
  // 「最大输出 token」填了就是**一份压所有任务的天花板**（`wanted = 用户填的 ?? 任务常数`）。
  // 老注释写的是"留空时产品按模型表给默认 4096"——那一列已经删了（`8a4a750`）：留空时每个任务
  // 按自己的预设要（问答/范围总结 2,048 … 分析/时间线/地图 16,384），厂商嫌多回带数字的 400 时
  // 由 `output_limit` 自愈按它给的数缩。填这里只用于判"预算把正文挤没了"那一类。
  if (f.maxTokens !== undefined) await page.locator("#api-max-output").fill(String(f.maxTokens));
  await s.save.click();
}

/** 打开阅读器右侧的 AI 分析面板（`ReadingPanel.tsx:93-106`，只有 md 以上宽度有这枚按钮） */
/**
 * 云端那一块（`CloudSettings.tsx` 那一屏）的开关＋地址＋钥匙。
 *
 * 放在 pages/ 而不是各 spec 里：B 组（书架那一段）与 C 组（生成之后那一发自动上云）
 * 点的是同一批控件，抄两份就会漂（原来只在 `b4-cloud-shelf.spec.ts` 里有一份）。
 */
export async function enableCloudFromUi(page: Page, base: string, key: string): Promise<void> {
  await openSettings(page);
  // 云端书库那一块在第二页「同步与云端」（2026-10-16 拆页），落地页是 API 配置——先切过去
  await gotoSettingsPage(page, "sync");
  // `check()` 在这一枚上会红在工具自己手里：`#cloud-enabled` 是受控框，落库是异步的
  // （`CloudSettings.tsx handleToggle` 先 `await saveCloudConfig` 再 `setCfg`），
  // React 在事件收尾时把 DOM 的 checked 回滚成旧值，Playwright 当场判"点了没变"。
  // 实测：满并发的 4 条都红在这一句，单跑那条反而是绿的——所以用 click + 自动等的断言。
  await page.locator("#cloud-enabled").click();
  await expect(page.locator("#cloud-enabled")).toBeChecked();
  await page.locator("#cloud-baseurl").fill(base);
  await page.locator("#cloud-key").fill(key);
  await page.getByRole("button", { name: "保存地址与密钥" }).click();
}

/** 云端登录（地址与钥匙已经存过之后）。凭证由调用方给——这一层不认任何 fixture。 */
export async function loginThroughUi(page: Page, email: string, password: string): Promise<void> {
  await page.locator("#cloud-email").fill(email);
  await page.locator("#cloud-password").fill(password);
  await page.getByRole("button", { name: "登录云端" }).click();
  await expect(page.getByText("已登录这台浏览器的云端账号")).toBeVisible();
}

export function summaryPanelToggle(page: Page): Locator {
  return page.getByLabel("展开 AI 分析面板");
}

export async function openSummaryPanel(page: Page): Promise<void> {
  const toggle = summaryPanelToggle(page);
  const open = page.getByLabel("收起 AI 分析面板");
  // 面板可能本来就开着：同一浏览器会话里读完一本回书架、再开另一本，展开状态是留着的。
  // 那时「展开」这枚按钮不存在，硬点会把 60 秒耗在超时上，报出来像"按钮不见了"的产品缺陷
  // （实测 R-E12 就是这么红的）。
  if (await toggle.count() === 0) {
    await expect(open).toBeVisible();
    return;
  }
  await toggle.click();
  // 面板里第一枚收起按钮，同时也就等到了 Suspense 后面的真组件
  await expect(open).toBeVisible();
}
