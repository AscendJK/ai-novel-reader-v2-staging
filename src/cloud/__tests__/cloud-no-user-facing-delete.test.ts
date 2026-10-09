/**
 * 口径 ㉝（制作人 2026-10-09 拍，文档 §34）：**云端那一池原文是全家共用的**，
 * 从 App 里删它＝把别人书架上的一起打掉，所以池子的删除权只在管理页（admin）那一档；
 * App 里连「取回」以外的第二根手指都不许碰云端。
 *
 * 为什么这一格换静态判据钉源码，而不是只写交互层用例：界面上没有入口的东西，
 * 交互层天生判不到（坑账 93）——把那颗按钮加回去之前，得先有一条会红的刀拦着，
 * 而"没有按钮"这件事只有按源码扫才扫得干净。
 *
 * ⚠ 静态判据最容易绿在"我根本没扫到东西"上，所以每条负向断言旁边都放一条**同引擎的对照臂**
 * （坑账 115）：同一个 walk 必须在 admin 那一页扫到两发 DELETE、在 `src/cloud` 扫到 POST 原语。
 * 对照臂与负向臂共用 `walk()`，一侧扫空了另一侧也扫不到，红会先落在对照臂上。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
const REPO = path.resolve(SRC, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const rel = (p: string) => path.relative(SRC, p).replace(/\\/g, "/");
/** 假云是**桩**，它当然得能接 DELETE（管理页那一发要打它）——所以从"产品代码"里排除，
 *  而"它没被产品代码引用"由 `假云只被测试引` 那一条单独钉住，排除项就不成洞。 */
const isStub = (p: string) => rel(p) === "cloud/fake-cloud.ts";

const productFiles = walk(SRC).filter((p) => !isStub(p));
const read = (needle: string) => {
  const hit = productFiles.find((p) => rel(p) === needle);
  if (!hit) throw new Error(`扫描面里没有 ${needle}——判据在扫错目录，红不算数`);
  return readFileSync(hit, "utf8");
};
const allText = productFiles.map((p) => readFileSync(p, "utf8")).join("\n");

describe("App 这一侧没有任何通往「删云端那一份」的手", () => {
  it("对照臂：扫描面活着（同一个 walk 能扫到读腿、写腿与取回锚点）", () => {
    // 这一条红了 = 我扫错了地方，下面几条的"零命中"就全不算数
    expect(productFiles.some((p) => rel(p) === "cloud/client.ts")).toBe(true);
    expect(productFiles.some((p) => rel(p) === "components/layout/BookSelect.tsx")).toBe(true);
    expect(allText).toContain('method: "POST"');
    expect(read("components/layout/BookSelect.tsx")).toContain("data-cloud-pull");
  });

  it("产品代码里不许出现发往云端的 DELETE 方法", () => {
    const offenders = productFiles
      .filter((p) => rel(p).startsWith("cloud/"))
      .filter((p) => /method:\s*["']DELETE["']/i.test(readFileSync(p, "utf8")))
      .map(rel);
    expect(offenders, "㉝：池子里那一本删只归管理页（admin），App 里不许有这一发").toEqual([]);
  });

  it("`deleteCloud*` 这一族名字在整个产品代码里一次都不许出现", () => {
    const names = [...allText.matchAll(/\bdeleteCloud\w*/g)].map((m) => m[0]);
    expect(
      [...new Set(names)].sort(),
      // 扫的是**含注释的源码**（写判据时选它是因为注释也会把那一族带回来）。
      // 所以想在产品文件里提这件事，就写"那两支删除原语"，别把那族名字再打一遍。
      "删除原语与它的编排手都得从 App 这一侧消失（连注释也不许把这族名字带回来）",
    ).toEqual([]);
  });

  it("界面上没有「云端删除」那颗按钮（文案与锚点都不许）", () => {
    const ui = productFiles.filter((p) => /^(components|hooks|stores)\//.test(rel(p)));
    const BANNED = ["从云端删除", "删除云端", "云端删除", "data-cloud-forget", "forgetCloudBook"];
    const hits = ui
      .flatMap((p) => readFileSync(p, "utf8").split(/\r?\n/).map((l, i) => ({ p: rel(p), n: i + 1, l })))
      .filter(({ l }) => BANNED.some((b) => l.includes(b)))
      .map(({ p, n, l }) => `${p}:${n}: ${l.trim()}`);
    expect(hits).toEqual([]);
  });

  it("假云只被测试与 e2e 引，产品代码一行都不碰它", () => {
    const importers = [...walk(REPO)]
      .filter((p) => /(\.tsx?|\.mjs)$/.test(p))
      .filter((p) => /fake-cloud/.test(readFileSync(p, "utf8")))
      .map((p) => path.relative(REPO, p).replace(/\\/g, "/"))
      .filter((p) => !p.startsWith("src/cloud/fake-cloud.ts"));
    expect(
      // `[/\\]e2e[/\\]` 那种写法要求 `e2e` 前面还有一个分隔符，而相对路径是从 `e2e/` 开头的——
      // 第一次跑就红在 `e2e/fixtures/cloud.ts` 上，红的是我的正则，不是产品代码。
      importers.filter((p) => !/__tests__|(^|[/\\])e2e[/\\]|\.test\.|\.spec\./.test(p)),
      "上面那条把它从产品扫描里排除了，所以必须钉住它真的只在测试里",
    ).toEqual([]);
  });
});

describe("池子的删除权在管理页那一档，不在 App", () => {
  it("对照臂：`server/admin.html` 那两发 DELETE（先对象后行）还在", () => {
    // ㉝ 说"删只归 admin"——这句要成立，admin 那一侧必须真有这一发；
    // 它和上面那条共用同一个正则在找什么，所以这里绿、上面红＝洞真被堵住了。
    const html = readFileSync(path.join(REPO, "server", "admin.html"), "utf8");
    const methods = [...html.matchAll(/method:\s*["'](DELETE|POST|GET|PUT)["']/gi)].map((m) => m[1].toUpperCase());
    expect(methods.filter((m) => m === "DELETE").length).toBeGreaterThanOrEqual(2);
  });
});
