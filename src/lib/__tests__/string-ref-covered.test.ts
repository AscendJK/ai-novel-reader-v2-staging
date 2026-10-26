/**
 * 字符串引用型覆盖名单的自检臂（低强度区方案三，2026-10-26）。
 *
 * 名单（`scripts/lib/string-ref-covered.mjs`）说"server/admin.html 与 server/cloud-schema.sql
 * 各有 N 只读源码型判据看着"。这一只测试钉的就是这句话不许说谎：
 *  - 名单里每个"看门测试"文件必须真实存在；
 *  - 它的内容必须真的 `readFileSync` 引用了名单里那个目标文件（防止测试改名、改读法、
 *    或名单条目抄错——三种腐化对地板读数都是隐形的）。
 *
 * 刀账：从名单里摘掉 `server/admin.html` ⇒ S1 红（名单与事实脱钩）；往名单塞一个
 * 不存在的测试文件名 ⇒ S1 红。刀后立刻还原并核 sha256。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error - 名单模块是纯 JS 没有类型声明（与 pack-gate 同一待遇；.d.ts 不在 tsconfig 的 include 里）
import { STRING_REF_COVERED } from "../../../scripts/lib/string-ref-covered.mjs";

const ROOT = join(__dirname, "../../..");

describe("S 字符串引用型覆盖名单不许腐化", () => {
  it("S1 名单里的每只看门测试都真实存在，且 readFileSync 引用了名单里的目标文件", () => {
    expect(STRING_REF_COVERED.size, "名单一条都没有＝这一只测试在空转（名单被清了？）").toBeGreaterThan(0);
    for (const [target, guards] of STRING_REF_COVERED) {
      expect(guards.length, `${target} 的看门清单不能是空的`).toBeGreaterThan(0);
      for (const guard of guards) {
        const p = join(ROOT, guard);
        expect(existsSync(p), `看门测试不存在：${guard}（名单说它在盯着 ${target}）`).toBe(true);
        const src = readFileSync(p, "utf8");
        expect(
          src.includes("readFileSync") && src.includes(target),
          `${guard} 没有以 readFileSync 的方式引用 ${target}（名单在说谎：改了读法或抄错了路径）`,
        ).toBe(true);
      }
    }
  });

  it("S2 名单里只有确实无 import 边的形状（.html/.sql）——防名单被顺手扩成 'text 引用也算覆盖' 的造假口", () => {
    for (const target of STRING_REF_COVERED.keys()) {
      expect(target, "名单只收无模块引用的文件形状").toMatch(/\.(html|sql)$/);
    }
  });

  /**
   * 反漏报腿：S1 只验"名单里说的都真"，名单被整条删掉它照样绿（2026-10-26 刀 2 实测）。
   * 这两枚是 2026-10-26 立项时逐只核过的既成事实（各 4/3 只看门测试），谁把它们从名单
   * 里摘掉＝把已知有判据看着的文件重新变回"变异工具看不见"，这里当场红。
   * 往名单加新目标时，把它的名字加进这一条（并写清看门的测试是谁）。
   */
  it("S3 已知的两只字符串引用型文件必须还在名单里", () => {
    expect(STRING_REF_COVERED.has("server/admin.html"), "admin.html 的 4 只看门判据还在，名单不许把它摘了").toBe(true);
    expect(STRING_REF_COVERED.has("server/cloud-schema.sql"), "cloud-schema.sql 的 3 只看门判据还在，名单不许把它摘了").toBe(true);
    expect(STRING_REF_COVERED.get("server/admin.html")).toHaveLength(4);
    expect(STRING_REF_COVERED.get("server/cloud-schema.sql")).toHaveLength(3);
  });
});
