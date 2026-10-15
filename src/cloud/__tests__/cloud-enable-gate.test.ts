/**
 * 口径 ⑩（云端总开关）在**交互层没有能翻红的刀**，所以这一格换判法钉在源码上。
 *
 * 为什么判不到：设置屏一打开，书架那一整块就卸载（`AppLayout.tsx` 的 `showSettings` 分支），
 * 所以"云端那一段正显示着、同时开关被关掉"这个状态在界面上不存在。实测过：
 * 把 `scanCloud` 顶上那道 `if (cloudCfg?.enabled !== true) return;` 摘掉（刀 KN1），
 * jsdom 那一档 10 条**全绿**——摘掉的是一段今天没有入口的保险，不是"这格没测"。
 *
 * 换成的这一条是真能翻红的：产品代码里**每一处云端请求出口**，函数上半段必须有那道开关闸
 * （`enabled !== true` 早退）。以后谁加第三个云端出口而忘了闸，这里当场红。
 * `checked >= 4` 是防自己：扫描命中 0 处的判据等于没有判据（坑账那条"0 命中的刀不算刀"）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
/**
 * 出口清单＝**任何**会往那朵云打东西的手，读腿与写腿都要在册。
 * P2 加写腿时把 `pushBookToCloud`／`flushCloudPending` 两支补进来：
 * 写腿是"导入那一跑"顺手做的，漏了闸的症状是**每导一本书就公网一发**，比读腿漏闸贵得多。
 * 2026-10-09 ㉝ 之后清单上少了一支：云端删除那一族已经从产品代码里撤掉（池子里删只归管理页），
 * 静态那条判据（`cloud-no-user-facing-delete.test.ts`）钉着它不许回来。
 * 2026-10-09 一期（进度上云）补两支：`scheduleProgressPush`（阅读挂点）与 `pullCloudProgress`（书架那一发）。
 * **`flushProgressPush` 不在册**，这一条要说清理由：它是"上一本那个已经排好的队立刻发"，
 * 队是 `scheduleProgressPush` 只在闸开了之后才排的——开关关着时它手里压根没有计时器，
 * 判它一道闸等于判一个恒不执行的动作（真漏闸的症状落在 `scheduleProgressPush` 那一支上）。
 * 2026-10-09 深夜二期（笔记／摘要整叠）再补两支：`scheduleCellPush` 与 `pullCloudCells`。
 * 写腿那一侧产品代码**只有 `useCloudCellSync.ts` 里那一处**能拿到 `scheduleCellPush`（八个调用点走的是
 * `scheduleCellPushGated` 那一扇门，闸就在那扇门里）——这一条不靠自觉，由下面那条"谁能 import `cell.ts`"钉住。
 * `flushCellPush` 同理不在册（与 `flushProgressPush` 同一根理由）。
 * 三期（地图／图谱整叠）照同一形状再补两支：`scheduleStackPush`（那一扇新门轴里的一处）与
 * `pullCloudStacks`（书架那两发）。`flushStackPush` 与 `restoreSupersededStack` 不在册：前者手里只有
 * 已经过了闸才排上的队；后者的闸在它自己那句 `pushNovelStack` 里（同一只文件内，扫描压根不看 `src/cloud`）。
 * 期末（偏好）照同一形状再补两支：第三只门轴 `useCloudPrefsSync.ts` 里那一处 `schedulePrefsPush`，
 * 与书架那一发的 `pullCloudPrefs`。`flushPrefsPush` 与 `restoreSupersededPrefs` 不在册，理由同三期那两句。
 */
const OUTBOUND = /(listCloudBooks|fetchCloudObject|probeCloud|signInCloud|pushBookToCloud|flushCloudPending|scheduleProgressPush|pullCloudProgress|pushNovelProgress|scheduleCellPush|pullCloudCells|scheduleStackPush|pullCloudStacks|schedulePrefsPush|pullCloudPrefs|retreatCloudBook)\s*\(/;
const GATE = /enabled\s*!==\s*true|enabled\s*===\s*true/;
/** 闸只认**本函数的上半段**：往前找到最近的一行函数起手（`function …`／`const x = (…) =>`），在那一段里找闸 */
const FUNC_START = /^\s*(export\s+)?(async\s+)?function\s|^\s*const\s+\w+\s*=\s*(async\s*)?\(/;
/** 一路上去压根认不出起手时，退回老的写法：只看上面 40 行（认出起手才是判据的本意，认不出就别装作判过了） */
const FALLBACK_BAND = 40;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "cloud") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe("每一处云端请求出口都得先过总开关那道闸", () => {
  const violations: string[] = [];
  let checked = 0;

  for (const file of walk(SRC)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!OUTBOUND.test(line) || /async function/.test(line)) return;
      checked += 1;
      // 往上看**到本函数的起手为止**（原来那版硬顶 40 行，把 `scanCloud` 里第 47 行那次取回判成了漏闸——
      // 那道闸在第 1 行，函数起手就在它上面一行，硬顶让扫描压根没走到那里）
      let top = Math.max(0, i - FALLBACK_BAND);
      for (let j = i - 1; j >= 0; j -= 1) {
        if (FUNC_START.test(lines[j])) { top = j; break; }
      }
      if (!lines.slice(top, i + 1).some((l) => GATE.test(l))) {
        violations.push(`${path.relative(SRC, file).replace(/\\/g, "/")}:${i + 1}: ${line.trim()}`);
      }
    });
  }

  it(`扫到的出口数够多（命中 0 处的那叫没有判据）：实扫 ${checked} 处`, () => {
    // 地板跟着出口走。这一跑**实扫 8 处**：书架三处（列目录／取回／补发）、云端设置两处（登录云端／检查）、
    // 导入挂点一处（`useFileParser.ts` 的 `pushBookToCloud`）、一期进度两处（阅读挂点的 `scheduleProgressPush`
    // 与书架那一发的 `pullCloudProgress`）。
    // 2026-10-09 ㉝ 把云端删除那一族从产品代码里撤掉，出口跟着少一支，所以 8 → 6；一期进度又补回两支。
    // **地板跟着升降都要有实测数字撑着，悄悄不判才是允许的反面**——少的那一支现在有静态那条专门钉（`cloud-no-user-facing-delete.test.ts`）。
    // §43 丙（指认原文件）新加一支：书架上那只「指认原文件」落完指纹**顺手推一发**（`pushNovelProgress`）。
    // 它是新写的出网点，所以 8 → **9**（红过一次：先只把它登进清单、产品还没写那一发时，`checked` 停在 8 就红）。
    // 二期（笔记／摘要整叠）再 +3 → **12**：门轴里那一处 `scheduleCellPush`，加书架那两发 `pullCloudCells`（笔记、摘要各一发）。
    // 三期（地图／图谱整叠）再 +3 → **15**：另一扇门轴里那一处 `scheduleStackPush`，加书架那两发 `pullCloudStacks`（地图、图谱各一发）。
    // 期末（偏好）再 +2 → **17**：第三只门轴 `useCloudPrefsSync.ts` 里那一处 `schedulePrefsPush`，加书架那一发 `pullCloudPrefs`。
    // （这一层只有**一格**要取回，不像二期三期按书／按两类各一发。）
    // 退仓 ㊀-C（云端对账）曾再 +1 → **19**（`reconcileCloudShelf` 与丙的 `purgeCloudBookCells` 那两支），
    // **㊁ 批次 9 把那两只手整条拆了**：对账那条腿拿"这台书架"当判据＝任何一台都能替整个账号决定"这本不要了"
    // （`cloud_data` 主键 `(owner_id, kind, key)` 没有设备那一维，真云 `18-退仓取回臂` 量到的正是这一形）。
    // ⇒ 清单上换成**一支**：`retreatCloudBook`——删除那一刻、由做删除动作的那台、按那一枚字节指纹摘格
    //（`BookSelect.handleDelete`，闸是它上面那句 `cloudCfg?.enabled === true && hash`）。
    // 它是这一族里**唯一会删东西**的一支，漏闸的症状是"开关关着也往云上发 DELETE"，比多读一发贵。
    // ⚠ **`replayRetreats`（待办账的补发那一支）不在册**，理由要说清：它的闸在函数体第一行
    // （`src/cloud/reconcile.ts` 的 `openCloudGate`，开关关着／没会话 ⇒ 整趟停手、一发都不出、也不许划账），
    // 而扫描面故意跳过 `src/cloud`——这一层"每只出口自己开一道闸"的形状本来就长这样（同 `cell.ts`／`stack.ts`／`prefs.ts`）。
    // 它的牙在另一档：`cloud-retreat.test.ts` 判据 R7C 两臂各量一次（关着⇒`skipped:off`、零发、账不动）。
    // 这一跑**实扫 18 处**，两界都是量回来的：地板 18 绿，抬到 19 当场红（`expected 18 to be greater than or equal to 19`）
    // ⇒ `retreatCloudBook` 那一支真在册（不在册就回 17，18 那一界绿不了）。地板跟着出口升降，
    // 悄悄不判才是允许的反面；那两支的旧读数留在 §18 的刀账里）。
    // ㊁ 批次 10（新设备自动搬整架）再 **+5 → 23**：`useSyncOrchestration.ts` 的同步那一趟里、搬完正文之后那五发
    // `pullCloudProgress` ×1 ＋ `pullCloudCells`("notes"/"summaries") ×2 ＋ `pullCloudStacks`("maps"/"graphs") ×2。
    // 这一跑**实扫 23 处**（地板 18 那时已经绿着跑到 23，所以 18 不再跟着出口＝地板落后于事实，抬到实测值）：
    // 界 23 绿，抬到 24 当场红（同一根句式的读数）。**这一支漏闸的症状比读腿贵一档**：
    // 它挂在**每次同步**上，开关关着也会变成每趟开机五发公网。
    // 第五轮「补指纹升级」再 **+1 → 24**（地板留在 23，只增不减）：书架那一栏里那只手整只搬进共用组件
    // `components/settings/HashBackfill.tsx`（本档少一处 `pushNovelProgress`），而那一只组件里
    // `pushNovelProgress` 与块 3 的 `pushBookToCloud` **各一处**（这一跑**实扫 24 处**，两界都量回来了：
    // 24 绿，抬到 25 当场红）。它那一支漏闸的症状＝"云关着也往云上推那五格"，
    // 而"本机与后端那两格照走"是设计（补指纹与云无关），所以闸只圈住云那几发、不早退整个函数。
    // ⚠ 这一条**抓不到"摘掉 `handleCloudImport` 顶上那道闸"**（刀 KP4a 实测：摘掉之后 7 条全绿）。
    // 原因在上面那句"往上看最近的函数起手"：`handleCloudImport` 的起手是 `const x = useCallback(async (…) =>`，
    // `FUNC_START` 认不出那种形状 ⇒ 窗一路够到上面 `scanCloud` 第 488 行那句 `enabled !== true`，白借了别人的闸。
    // 界面上这一格不是裸的：开关关着时云端那一段压根不进 DOM，那颗『取回』没处点（`BookSelect-cloud-shelf` 第一条
    // 与浏览器档 `BC1` 各判过一次）——但那是**另一层的防线**，不等于这条判据判到了。按坑账 93／161 记成**少牙**。
    // 同一根洞也盖着 `handleDelete` 里那一发 `retreatCloudBook`：`const handleDelete = useCallback(async (…) =>`
    // 同样认不出起手 ⇒ 它的窗是硬顶 40 行。摘掉那句 `cloudCfg?.enabled === true` 会红（闸字面就在窗里），
    // 但**摘掉 `hash` 那一半**不会红——那一半由 `cloud-retreat.test.ts` 的「算不出指纹 ⇒ 一发都不许出去」判。
    // （`dropCloudCells` 本身不在册：它在 `src/cloud/client.ts` 里，而扫描面故意跳过 `src/cloud`——
    //  那一层的闸由"每个编排出口自己开一道"钉，`reconcile.ts` 的 `openCloudGate` 就是那一道的实体。）
    // 六个组件调用点**不在这 18 里**，这是设计好的：它们调的是 `scheduleCellPushGated`／`scheduleStackPushGated`，
    // 正则按名字扫不到它（名字后面跟的是 `Gated(`），那一格的闸在门轴函数体内两行处——
    // "绕过门轴自己 import 发射手"由下面那条名单钉，不是没判。
    expect(checked).toBeGreaterThanOrEqual(23);
  });

  it("没有一处云端请求出口漏了闸", () => {
    expect(violations).toEqual([]);
  });
});

/**
 * 二期那一扇门的形状：产品代码里**只有一个地方**能拿到写腿发射手（`useCloudCellSync.ts` 里那一句
 * `scheduleCellPush`，闸在它上面两行），八个调用点拿到的是 `scheduleCellPushGated` 那个名字——
 * 正则按名字扫，`scheduleCellPush(` 匹配不上 `scheduleCellPushGated(`，所以调用点不会被误判成出口，
 * 而"新写的调用点绕过那扇门直接 import 发射手"这一格由这一条钉住（上面那条扫得到漏闸，扫不到绕过门）。
 *
 * 三期照同一形状再钉一层：`stack.ts` 与 `cell.ts` 走的是同一批名单。多放行一只组件
 * （`CloudStackNotice`）要说清它拿的是什么——`restoreSupersededStack`（甲那一记"换回被整叠换掉那份"的出口），
 * 它自己不发公网：那一发在 `stack.ts` 里面，过的是 `pushNovelStack` 自己的闸。
 */
describe("四层的写腿门轴各自一只（`cell.ts`／`stack.ts`／`prefs.ts` 的 import 处要点名）", () => {
  // 相对路径是从 `src/` 起算的（`SRC` 就是 `src`），别写成带 `src/` 前缀那一套——写错的那一版三条全落在名单外
  const ALLOWED = [
    "hooks/useCloudCellSync.ts",
    "hooks/useCloudPrefsSync.ts",
    "hooks/useCloudProgressSync.ts",
    "hooks/useSyncOrchestration.ts",
    "components/layout/BookSelect.tsx",
    "components/summary/shared/CloudStackNotice.tsx",
    // 期末甲那一记的出口：它拿的是 `restoreSupersededPrefs`（换回被整包换掉那套口味）与那句提示的文案，
    // 与 `CloudStackNotice` 同一格位置——自己不发公网，那一发过的是 `pushPrefs` 自己的闸。
    "components/settings/CloudSettings.tsx",
    // 第五轮「补指纹升级」块 1：老书补指纹那只共用组件（书架那一栏与设置页那只工具是**同一只**）。
    // 它拿的是 `pushNovelProgress` ＋ `pushNovelCell`／`pushNovelStack`（便宜件：补完指纹顺手把那五格各推一发）
    // 与 `pushBookToCloud`（块 3：顺手把原文那份字节也送上云）。**闸在它自己函数体开头**那句
    // `const cloudOn = cloudCfg?.enabled === true;` 上（上面那条扫描判得到它，实扫 24 处全绿），
    // 而"本机那一格与后端那一格"**照走**——补指纹这件事本身与云无关，这正是这一块要解开的结。
    "components/settings/HashBackfill.tsx",
  ];
  const hits: string[] = [];
  for (const file of walk(SRC)) {
    const text = readFileSync(file, "utf8");
    if (/from\s+"@\/cloud\/(cell|progress|stack|prefs|reconcile)"/.test(text)) hits.push(path.relative(SRC, file).replace(/\\/g, "/"));
  }

  it("确有 import 处（命中 0 处＝这条判据是空的）", () => {
    expect(hits.length).toBeGreaterThan(0);
  });

  /** 按**层**各点一次名：只判"名单外有没有多出来的"会漏掉另一头的失效——那一层的 import 全没了它照样绿 */
  const importersOf = (mod: "cell" | "progress" | "stack" | "prefs" | "reconcile") =>
    hits.filter((f) => readFileSync(path.join(SRC, f), "utf8").includes(`from "@/cloud/${mod}"`)).sort();

  it("三期那一层的 import 处逐字点名（少一只＝名单没跟上；多一只＝有人绕过门轴）", () => {
    // 第四只是 ㊁ 批次 10 的挂点：`useSyncOrchestration.ts` 里那一发 `pullCloudStacks`——
    // **只读的腿**（地图／图谱整叠取回），不是写腿发射手。它挂在同步那一趟"搬完正文之后"，
    // 因为三条下云腿都拿"本机书架有没有这本"起手，本机还没这本时只数 `orphan` 一个字不写
    // ⇒ 不跟着搬书那一圈跑，「新设备自动搬」搬回来的就是一本空书。牙在 `shelf-auto-move-cloud-legs`（T3）。
    expect(importersOf("stack")).toEqual([
      "components/layout/BookSelect.tsx",
      "components/settings/HashBackfill.tsx",
      "components/summary/shared/CloudStackNotice.tsx",
      "hooks/useCloudCellSync.ts",
      "hooks/useSyncOrchestration.ts",
    ]);
  });

  it("期末那一层的 import 处逐字点名（多一只＝有人绕过 `useCloudPrefsSync` 那扇门自己拿到发射手）", () => {
    expect(importersOf("prefs")).toEqual([
      "components/layout/BookSelect.tsx",
      "components/settings/CloudSettings.tsx",
      "hooks/useCloudPrefsSync.ts",
    ]);
  });

  it("㊁ 那一层（退仓那一只手＋待办账补发）的 import 处逐字点名：多一只＝有人把能发 DELETE 的手挂到别处", () => {
    // ㊁ 之后这一层只剩两只手，但**挂点也只有两处**：书架删除那一刻（`retreatCloudBook`）与
    // 同步那一趟补那句没说完的（`replayRetreats`）。旧档那句"只许书架一只"跟着 ㊀-C 一起没了——
    // 那只手当时挂在 `scanCloud` 上，正是它最大的问题：任何一台点一次『读取云端书库』就能替整个账号摘格。
    expect(importersOf("reconcile")).toEqual([
      "components/layout/BookSelect.tsx",
      "hooks/useSyncOrchestration.ts",
    ]);
  });

  it("除两扇门轴与书架那一发之外，谁都不许自己拿到云端那两手", () => {
    expect(hits.filter((f) => !ALLOWED.includes(f))).toEqual([]);
  });
});
