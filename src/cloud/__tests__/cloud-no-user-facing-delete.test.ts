/**
 * 口径 ㉝（制作人 2026-10-09 拍，文档 §34）＋㊀-C（制作人 2026-10-12 深夜拍「比对取代送达」）：
 * **云端那一池原文是全用户共用的**，从 App 里删它＝把别人书架上的一起打掉，所以池子的删除权只在管理页（admin）那一档。
 * ㊀-C 只放开了一格：App 可以摘掉**自己名下**那些按书的小格（`cloud_data`，一格＝一本一类），
 * 因为㊀-A 说「除了池子里那本原文，都以这台为准」——那一格不属于别人，是这台自己的账。
 *
 * 所以这一格的射程从「产品代码里零 DELETE」改窄成**「DELETE 只许有一发，且只许指向 `cloud_data`」**。
 * 两条都还钉得住的原因：那一发在源码里是唯一的一处，射程由它自己拼 URL 那一行决定，
 * 谁想把池子那两只手加回来（或者把那一发改指向 `cloud_books`／桶），这里当场红。
 *
 * 为什么这一格换静态判据按源码扫，而不是只写交互层用例：界面上没有入口的东西，
 * 交互层天生判不到（坑账 93）——把那颗按钮加回去之前，得先有一条会红的刀拦着，
 * 而"没有按钮"这件事只有按源码扫才扫得干净。
 *
 * ⚠ 静态判据最容易绿在"我根本没扫到东西"上，所以每条负向断言旁边都放一条**同引擎的对照臂**
 * （坑账 115）：同一个 walk 必须在 admin 那一页扫到两发 DELETE、在 `src/cloud` 扫到 POST 原语。
 * ㉝ 那几条的对照臂今天多了一条**正向**的：`client.ts` 里那一发 DELETE 必须**恰好扫到一次**——
 * 扫到 0 次说明我的正则瞎了（那下面几条"零命中"就全不算数），扫到 2 次说明有人加了第二只手。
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
      // 第八轮 P2：生成目录一并跳过——coverage/（v8 报告几千个文件）在插桩跑里把
      // 全仓 walk 拖过 5s 测试超时；.git 的 objects 子树同理
      if (name === "__tests__" || name === "node_modules" || name === "coverage" ||
          name === "test-results" || name === "playwright-report" || name === "dist" ||
          name === "release" || name === ".git") continue;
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

/**
 * 按**函数边界**切出那一段源码（找到起手，一路走到顶格的那个 `}`）。
 * 不硬顶行数：窗的大小不是语义，硬顶要么把函数尾巴切掉、要么吃进下一个函数（坑账 176）。
 * 认不出起手就抛——"找不到那只函数"是判据自己瞎了，不许当成"产品里没那一发"绿过去（坑账 184）。
 */
function bodyOf(fnName: string, file = "cloud/client.ts"): string {
  const lines = read(file).split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^(export\\s+)?(async\\s+)?function\\s+${fnName}\\b`).test(l));
  if (start < 0) throw new Error(`${file} 里找不到 function ${fnName}——判据的靶子没了，这一条的红不算数`);
  let end = lines.length - 1;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\}/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end + 1).join("\n");
}
const deleteHitsIn = (src: string) => (src.match(/method:\s*["']DELETE["']/gi) ?? []).length;

describe("App 这一侧没有任何通往「删云端那一份」的手", () => {
  it("对照臂：扫描面活着（同一个 walk 能扫到读腿、写腿与取回锚点）", () => {
    // 这一条红了 = 我扫错了地方，下面几条的"零命中"就全不算数
    expect(productFiles.some((p) => rel(p) === "cloud/client.ts")).toBe(true);
    expect(productFiles.some((p) => rel(p) === "components/layout/BookSelect.tsx")).toBe(true);
    expect(allText).toContain('method: "POST"');
    expect(read("components/layout/BookSelect.tsx")).toContain("data-cloud-pull");
  });

  it("对照臂（正向）：摘自己那几格那一发 DELETE 扫得到，且 URL 只由 `CLOUD_TABLE_DATA` 拼", () => {
    // 这一条是下面两条负向臂的**眼睛**：扫到 0 次＝函数改名了或我的正则瞎了，
    // 那时候"别处零命中"全是假的绿（坑账 115——负向判据旁边必须有一条已知能落住的正向臂）。
    const body = bodyOf("dropCloudCells");
    expect(deleteHitsIn(body), "㊀-C 放开的就是这一发，它得在").toBe(1);
    expect(body).toContain("CLOUD_TABLE_DATA");
    const urls = [...body.matchAll(/restUrl\([^)]*\)/g)].map((m) => m[0]).join("\n");
    expect(urls, "这一发的 URL 只许指向 `cloud_data`").not.toMatch(/cloud_books|CLOUD_TABLE_BOOKS|storage/i);
  });

  it("产品代码里的 DELETE 只许有那几发：普通用户那一发只指 `cloud_data`；admin 那两发只许在 adminDeleteCloudBook 一只函数里", () => {
    const offenders = productFiles
      .filter((p) => rel(p).startsWith("cloud/"))
      .filter((p) => /method:\s*["']DELETE["']/i.test(readFileSync(p, "utf8")))
      .map(rel);
    expect(offenders.filter((f) => f !== "cloud/client.ts"), "㉝／㊀-C：池子里那一本删只归管理页（admin），App 这一侧除了摘自己名下那几格不许有第二只手").toEqual([]);
    expect(offenders, "那一只手必须扫得到（扫不到＝我扫错了地方）").toContain("cloud/client.ts");
    // client.ts 里 DELETE 发数：`dropCloudCells`（普通用户摘自己格，只指 cloud_data）＋
    // `adminDeleteCloudBook`（管理页删共享书：桶对象＋目录行各一发＋**向量五张表各一发**＝乙方案）。
    // 射程按函数边界钉：admin 那只函数的**函数体之外**多一发就多一个可能指错的地方。
    expect(deleteHitsIn(read("cloud/client.ts")), "client.ts 里 DELETE 调用点：dropCloudCells 一发＋admin 三处（对象/行/向量循环——循环内跑五张表）").toBe(4);
    const adminBody = bodyOf("adminDeleteCloudBook");
    expect(deleteHitsIn(adminBody), "admin 的 DELETE 调用点三处（对象/行/向量循环）都在 adminDeleteCloudBook 函数体内").toBe(3);
    const adminUrls = [...adminBody.matchAll(/restUrl\([^)]*\)|objectUrl\([^)]*\)/g)].map((m) => m[0]).join("\n");
    expect(adminUrls, "admin 删书那一发只许指目录行（cloud_books）；桶那一发只许走 objectUrl；向量那几发只许指五张引擎表").toMatch(/CLOUD_TABLE_BOOKS/);
    expect(adminBody, "向量那腿的五张引擎表名必须逐一在函数体内（循环数组）").toMatch(/cloud_rag_vectors_bge/);
    expect(adminBody).toMatch(/cloud_rag_vectors_para/);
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
    // 管理块（件一）是**唯一**豁免的文件：它就是管理员那一档，删共享书是它的职责；
    // 但那五个锚点（按钮 data 锚与那族函数名）在它里面同样不许出现——豁免的是面向管理员的确认文案，
    // 不是那颗「把 App 伪装成还能删云端」的普通按钮。
    const hits = ui
      .filter((p) => rel(p) !== "components/settings/pages/CloudAdminSection.tsx")
      .flatMap((p) => readFileSync(p, "utf8").split(/\r?\n/).map((l, i) => ({ p: rel(p), n: i + 1, l })))
      .filter(({ l }) => BANNED.some((b) => l.includes(b)))
      .map(({ p, n, l }) => `${p}:${n}: ${l.trim()}`);
    expect(hits).toEqual([]);
    const adminText = readFileSync(path.join(SRC, "components/settings/pages/CloudAdminSection.tsx"), "utf8");
    expect(
      BANNED.filter((b) => b !== "删除云端" && b !== "云端删除" && adminText.includes(b)),
      "管理块豁免的只是文案那两枚；锚点与那族名字在它里面也不许出现",
    ).toEqual([]);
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
