/**
 * 「离线模式」这句话不许再说成"这台什么都不往外发"（制作人 10-11 拍甲：只改话术，不改开关语义）。
 *
 * 为什么要这条静态判据：jsdom 那两条只在"那一屏渲染出来时"读得到文案，而这三处话
 * （设置页卡片说明／开启时的确认框／顶栏气泡）是同一句实话的三个副本——将来谁把其中一处
 * 搬走或删掉，jsdom 那条会跟着搬走，静态这一条不会。
 *
 * 真凭据在这儿：10-11 构建产物台架实测——离线模式开着＋云端开着并登录，导一本书往外发 4 发
 * （含 `POST /cloud/storage/v1/object/...` 一枚真上传），跳一章再多 2 发（`POST /cloud/rest/v1/cloud_data`）。
 * 云端那 17 处出口只认 `cfg.enabled`，一处都不看 `offlineMode`（口径 ⑩／㉞ 的分工）。
 *
 * **对照臂不是装饰**（坑 115／134／155／189）：那条"假话零命中"是句否定判据，
 * 所以先用同一把尺在一只代表"实话已经落地"的文件上命中一次——扫描器瞎了的时候它会红。
 *
 * **确认框那一处不走静态**：`ApiSettings.tsx:312` 本来就有一句带「云端书库」的注释，
 * 拿 `includes("云端书库")` 去扫整只文件会**恒真**（坑 184：注释把命中喂饱了）。
 * 那一格由 `SyncPage.test.tsx` 里那条"确认文案要点名云端"判——它读的是真的 `window.confirm` 入参。那格判据 2026-10-16 拆页后搬进了 `SyncPage.test.tsx`（卡片在那一页）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");

/** 产品源码（`__tests__` 整目录不扫：判据自己写的"不许说的那句"会红在自己身上，坑 184 那一族） */
function productSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__") continue;
      out.push(...productSources(full));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const FILES = productSources(SRC);
const READ = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");
/**
 * 「必须命中」那两条要先剥注释——否则注释里那句说明会把命中喂饱，判据恒真。
 * 这不是假想：W4 那把刀第一次跑就是没翻红——我在 `Header.tsx` 里加的那行 JSX 块注释里也写着「云端书库」，
 * 命中被注释喂饱了（坑 184 的第二次兑现；这一格的注释本身就不许出现成对的注释收尾符，否则把这段说明提前关掉）。
 * "不许出现那句假话"这一条**不剥**（它是否定判据，注释里出现也算说错话）。
 */
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
const READ_CODE = (rel: string) => stripComments(READ(rel));

describe("离线模式的话术（甲）", () => {
  it("对照臂：设置页卡片那句「已开启。」现在确实点名了云端（这条红＝扫描器活了而实话没落地）", () => {
    const text = READ_CODE("components/settings/pages/SyncPage.tsx");
    expect(/"已开启。[^"]*云端[^"]*"/.test(text), "卡片说明里那句「已开启。」得写成一句带「云端」的话").toBe(true);
  });

  it("顶栏那只离线气泡也要点名云端书库（三处话同源，不许只改一处）", () => {
    expect(READ_CODE("components/layout/Header.tsx").includes("云端书库"), "Header 的离线说明里要有「云端书库」").toBe(true);
  });

  it("整个产品代码里不许再出现那句把云端算进去的说法", () => {
    const hits = FILES.filter((f) => readFileSync(f, "utf8").includes("数据仅保存在本地"));
    expect(hits, `这句假话回来了：${hits.map((f) => path.relative(SRC, f)).join(", ")}`).toEqual([]);
  });
});
