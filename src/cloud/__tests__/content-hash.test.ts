/**
 * ㉘-SHA-A 的两条钉死判据（方案 §23.2，制作人 2026-10-09 拍「自带一份纯 TS 的 SHA-256」）：
 * ① 已知答案向量**逐字节**相等；
 * ② **同一份字节**，`crypto.subtle` 与自带实现必须给出**同一个哈希**。
 *
 * ②是这一格真正怕的那件事：两条腿各算各的而云上出现"同一本书两个指纹"，
 * 症状是**每次都重传**（白花出站流量）与"云端已有这一本"永远判不出来，
 * 而界面上一句红都没有。所以除了逐字节比对，还要拿**第三方实现**（node 的 `crypto`）
 * 当对照臂——我自己抄的表如果错了一位，只有第三个声音能翻出来（坑账 98：外部取证要带一条
 * "已知必然不同"的对照臂；这里反过来用：三条独立来源必须**相同**）。
 */
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { hasWebCryptoDigest, sha256Hex, sha256HexOfBlob, sha256HexPure } from "../content-hash";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
/** 独立第三方实现，用来校我自己那张表有没有抄错一位 */
const oracle = (bytes: Uint8Array): string => createHash("sha256").update(Buffer.from(bytes)).digest("hex");

describe("① 已知答案向量逐字节相等（FIPS 180-4 那批标准向量）", () => {
  const vectors: Array<[string, string]> = [
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"],
  ];

  for (const [text, hex] of vectors) {
    it(`sha256HexPure(${text.length === 0 ? "空串" : `${text.length} 字节`}) = ${hex.slice(0, 12)}…`, () => {
      expect(sha256HexPure(bytesOf(text))).toBe(hex);
    });
  }

  it("一百万个 'a'（跨过补齐与多块的整条路径）", () => {
    expect(sha256HexPure(bytesOf("a".repeat(1_000_000))))
      .toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  });
});

describe("② 同一份字节：自带实现 ＝ node crypto ＝ crypto.subtle", () => {
  const samples: Array<[string, Uint8Array]> = [
    ["空字节", new Uint8Array(0)],
    ["一字节", new Uint8Array([0x61])],
    ["尾块 55（正好塞得下 0x80＋长度）", new Uint8Array(55).fill(0x41)],
    ["尾块 56（要第二块）", new Uint8Array(56).fill(0x42)],
    ["整块 64", new Uint8Array(64).fill(0x43)],
    ["63", new Uint8Array(63).fill(0x44)],
    ["65", new Uint8Array(65).fill(0x45)],
    ["119", new Uint8Array(119).fill(0x46)],
    ["120（两块）", new Uint8Array(120).fill(0x47)],
    ["一整块加一字节 0x00（补齐位不是只有尾部）", new Uint8Array(65).fill(0x00)],
    ["中文正文一段", bytesOf("凡人修仙传 第一章 的山洞里，韩立见到那枚青色小瓶。")],
    ["带增补平面字符（emoji 在 UTF-8 里是 4 字节）", bytesOf("第①章 😀 结尾 \u{1f600}")],
    ["一 MB 伪随机字节", (() => { const b = new Uint8Array(1024 * 1024); let x = 123456789; for (let i = 0; i < b.length; i += 1) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x & 0xff; } return b; })()],
  ];

  for (const [label, bytes] of samples) {
    it(`${label}：三种来源同一个哈希`, async () => {
      const mine = sha256HexPure(bytes);
      expect(mine).toBe(oracle(bytes));
      expect(await sha256Hex(bytes)).toBe(mine);
      if (hasWebCryptoDigest()) {
        const subtle = await globalThis.crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
        expect([...new Uint8Array(subtle)].map((x) => x.toString(16).padStart(2, "0")).join("")).toBe(mine);
      }
    });
  }

  it("`sha256Hex` 在有 subtle 的环境里确实走了 subtle 那一条（不是只会算纯 TS 的那份）", async () => {
    expect(hasWebCryptoDigest()).toBe(true);
    const spy = spyOnDigest();
    await sha256Hex(bytesOf("abc"));
    expect(spy.state.calls).toBe(1);
    spy.restore();
  });
});

describe("Blob 入口（写腿拿到的就是 File／Blob，不是字节）", () => {
  it("同一个内容从 Blob 与从字节算出来的指纹相同", async () => {
    const text = "第一章 山\n第二章 水\n";
    const blob = new Blob([text], { type: "text/plain" });
    expect(await sha256HexOfBlob(blob)).toBe(sha256HexPure(bytesOf(text)));
  });

  it("epub 那种二进制 Blob 也按字节算（不许走字符串）", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x80, 0xc2, 0x01]);
    expect(await sha256HexOfBlob(new Blob([bytes]))).toBe(oracle(bytes));
  });
});

/**
 * 只盯"`crypto.subtle.digest` 被叫过一次"这一件事：
 * 这条判据防的是"以后有人把 `sha256Hex` 改成永远走纯 TS"——那在 https 上等于白白慢一倍，
 * 而所有逐字节比对照样绿（两份都对，所以只有调用次数能分辨）。
 */
function spyOnDigest(): { state: { calls: number }; restore: () => void } {
  const subtle = globalThis.crypto.subtle;
  const original = subtle.digest.bind(subtle);
  const state = { calls: 0 };
  Object.defineProperty(subtle, "digest", {
    configurable: true,
    writable: true,
    value: (...args: Parameters<SubtleCrypto["digest"]>) => {
      state.calls += 1;
      return original(...args);
    },
  });
  return { state, restore: () => Object.defineProperty(subtle, "digest", { configurable: true, writable: true, value: original }) };
}
