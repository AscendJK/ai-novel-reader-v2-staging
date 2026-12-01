// @vitest-environment jsdom
/**
 * Kokoro **v1.1** 中文音色表的判据（2026-12-01 从 v1.0 的 8 个升到 100 个）。
 *
 * 为什么值得单独立判据：这张表是**手写常量**，而它错起来不报错、只是"声音不对"——
 *  · sid 抄错一个 ⇒ 用户选到的音色跟名字对不上；
 *  · 少抄/多抄 ⇒ 界面上少几个音色，没人会发现；
 *  · 与官方区间不一致 ⇒ 服务端 `numSpeakers` 闸（103）放行的 sid 在浏览器里映射不到名字。
 * 官方映射：https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html
 */
import { describe, it, expect } from "vitest";
import { ZH_VOICES, ZH_VOICE_SID_MIN, ZH_VOICE_SID_MAX } from "../zipvoice-engine";

const entries = Object.entries(ZH_VOICES);

describe("Kokoro v1.1 中文音色表", () => {
  it("数量与区间：100 个，sid 恰好连续覆盖 3–102", () => {
    expect(ZH_VOICE_SID_MIN, "v1.1 的中文音色从 sid 3 起（0–2 是英文 af/bf）").toBe(3);
    expect(ZH_VOICE_SID_MAX, "v1.1 共 103 个说话人，最后一个中文男声是 sid 102").toBe(102);
    expect(entries, "v1.1 有 100 个中文音色（v1.0 只有 8 个）").toHaveLength(100);

    const sids = entries.map(([id]) => Number(id)).sort((a, b) => a - b);
    expect(sids[0]).toBe(ZH_VOICE_SID_MIN);
    expect(sids[sids.length - 1]).toBe(ZH_VOICE_SID_MAX);
    // 连续、不跳号：区间长度 == 条目数
    expect(sids[ZH_VOICE_SID_MAX - ZH_VOICE_SID_MIN], `sid ${ZH_VOICE_SID_MAX} 必须存在`).toBe(ZH_VOICE_SID_MAX);
    for (let i = 1; i < sids.length; i++) {
      expect(sids[i] - sids[i - 1], `sid ${sids[i - 1]} 与 ${sids[i]} 之间有跳号`).toBe(1);
    }
  });

  it("性别分组与官方一致：女声 55 个（3–57）、男声 45 个（58–102）", () => {
    const female = entries.filter(([, v]) => v.gender === "female");
    const male = entries.filter(([, v]) => v.gender === "male");
    expect(female, "官方表：zf 中文女声 3–57，共 55 个").toHaveLength(55);
    expect(male, "官方表：zm 中文男声 58–102，共 45 个").toHaveLength(45);

    // 区间也是硬的：女声不许越过 57，男声不许低于 58
    expect(Math.max(...female.map(([id]) => Number(id))), "女声上界 57").toBe(57);
    expect(Math.min(...male.map(([id]) => Number(id))), "男声下界 58").toBe(58);
  });

  it("名字不重名、且 raw 与 sid 的前缀一栏对得上（zf↔female、zm↔male）", () => {
    const names = entries.map(([, v]) => v.name);
    expect(new Set(names).size, "显示名不许重复（不然界面上分不出两个音色）").toBe(names.length);

    for (const [id, v] of entries) {
      const sid = Number(id);
      if (v.gender === "female") {
        expect(v.raw.startsWith("zf_"), `sid ${sid} 是女声，raw 应以 zf_ 开头，实际 ${v.raw}`).toBe(true);
      } else {
        expect(v.raw.startsWith("zm_"), `sid ${sid} 是男声，raw 应以 zm_ 开头，实际 ${v.raw}`).toBe(true);
      }
      // 显示名里带着官方编号（女声 001 ↔ zf_001），方便对着官方样例页核对
      expect(v.name.endsWith(v.raw.slice(3)), `${v.name} 与 ${v.raw} 的编号对不上`).toBe(true);
    }
  });

  it("默认音色（sid 3）在这张表里——不然 normalize 回落会落到一个查不到名字的号上", () => {
    expect(ZH_VOICES["3"], "默认音色必须在表里").toBeTruthy();
    expect(ZH_VOICES["3"].raw).toBe("zf_001");
  });
});
