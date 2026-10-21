/**
 * 浏览器闸门自己的形状有人钉（2026-10-21 批次二·第一件）。
 *
 * 为什么这一只需要存在：并发数以前只写在 `release-backend.yml` 的命令行里，
 * `pages.yml` 与本机 `npm run e2e` 都吃默认＝核数一半，于是同一套代码在三个地方跑出三种结论
 * （本机默认并发连跑两次，E8／E3 各随机红一次、单跑都绿）。数字搬进 `playwright.config.ts`
 * 之后，"删掉这一行"就等于把三种结论漂移的老病重新请回来，而删它的人看不见任何代价。
 *
 * 抬预算这件事本身也有代价：全局 `expect.timeout` 一抬，"点了没反应"那一类缺陷就不红了。
 * 所以钉两头——并发与全局判别力不许动，个别用例的天花板只许写在那几只里面。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(path.join(REPO, rel), "utf8").split(/\r?\n/);

describe("e2e 并发与取证闸", () => {
  const config = read("e2e/playwright.config.ts");

  it("并发数钉在 config 里，值就是 2", () => {
    const hit = config.filter((l) => /^\s*workers:\s*\d+\s*,?$/.test(l));
    expect(hit.length, `config 里应当只有一处 \`workers:\`，实得 ${JSON.stringify(hit)}`).toBe(1);
    expect(hit[0], "并发数被人改了：CI 与本机又要各跑各的").toContain("workers: 2");
  });

  it("全局判别力没被抬走：expect 5 秒、retries 0 仍在", () => {
    const text = config.join("\n");
    expect(config.some((l) => /^\s*retries:\s*0\s*,?$/.test(l)), "`retries` 不再是 0（时灵时不灵的用例＝没有判据）").toBe(true);
    expect(
      /expect:\s*\{\s*timeout:\s*5_000\s*\}/.test(text),
      "`expect.timeout` 被人抬走了：把并发造成的等待换成预算，判别力就一起放掉了",
    ).toBe(true);
  });

  it("两条 CI 工作流的命令里不再各自传 --workers（单一真源）", () => {
    for (const rel of [".github/workflows/pages.yml", ".github/workflows/release-backend.yml"]) {
      // 注释里讲历史读数的 `npm run e2e -- --workers=…` 不算命令（坑 335 同族：按子串找会把注释行当成挂着的那行）
      const e2eLines = read(rel).filter((l) => l.includes("npm run e2e") && !/^\s*#/.test(l));
      expect(e2eLines.length, `${rel} 里没有真跑的 \`npm run e2e\` 那一步？浏览器门不见了`).toBeGreaterThan(0);
      for (const l of e2eLines) {
        expect(l.includes("--workers"), `${rel} 又自己传了并发数：三处会漂回三种结论 → ${l.trim()}`).toBe(false);
      }
    }
  });

  it("失败时两边都留证据：报告与 trace 进 artifact", () => {
    for (const rel of [".github/workflows/pages.yml", ".github/workflows/release-backend.yml"]) {
      const text = read(rel).join("\n");
      expect(text.includes("upload-artifact"), `${rel} 失败时不上传报告：没 trace 的红当场没法定性`).toBe(true);
      expect(text.includes("playwright-report"), `${rel} 的 artifact 里没有 playwright-report`).toBe(true);
      expect(text.includes("test-results"), `${rel} 的 artifact 里没有 test-results（trace 在这儿）`).toBe(true);
    }
  });

  it("抬天花板只许抬在个别用例里，真判据的 20 秒窗不许跟着抬", () => {
    const spec = read("e2e/specs/e-sync.spec.ts");
    const has = (l: string, ...parts: string[]) => parts.every((p) => l.includes(p));
    // E8 的真判据在**另一只页**上：A 页导入之后，B 页书架自己长出那张卡片——这一发仍是 20 秒。
    // （A 页自己那一眼是回显，钉它等于没钉：`shelfCard(second` 这一枚必须写进匹配里。）
    const judgment = spec.findIndex((l) => has(l, "shelfCard(second", "A 新装的书", "toBeVisible", "timeout: 20_000"));
    expect(judgment, "E8 那句真判据被人抬了预算或改写了：并发导致的等待会把这条判据一起糊掉").toBeGreaterThan(-1);
    // setup 那一发（等 B 页开机完）才是被单独抬的那一发
    const setup = spec.findIndex((l) => has(l, "loginGate(second)", "toHaveCount", "timeout: 30_000"));
    expect(setup, "E8 的 setup 那发没按并发余量单独抬——并发下红的就是它").toBeGreaterThan(-1);
    expect(spec.filter((l) => has(l, "loginGate(second)", "timeout: 20_000")).length, "E8/E9 的 setup 预算不该有两个 20 秒").toBe(1);
  });
});
