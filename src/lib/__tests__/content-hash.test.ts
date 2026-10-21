/**
 * `server/lib/content-hash.mjs` 是外部输入的第一道形状闸：只认 64 位小写十六进制。
 * 放宽成“看起来像”的字符串，脏指纹就会被后端当身份下发给别人。
 */
import { describe, it, expect } from "vitest";

// @ts-expect-error - 后端纯 JS 模块无类型声明
import { sanitizeContentHash } from "../../../server/lib/content-hash.mjs";

const HASH = "a".repeat(64);

describe("sanitizeContentHash", () => {
  it("64 位小写十六进制原样收下", () => {
    expect(sanitizeContentHash(HASH)).toBe(HASH);
  });

  it("大写、半截、超长、非字符串一律落 null（不猜、不截断）", () => {
    expect(sanitizeContentHash(HASH.toUpperCase())).toBeNull();
    expect(sanitizeContentHash(HASH.slice(0, 63))).toBeNull();
    expect(sanitizeContentHash(HASH + "a")).toBeNull();
    expect(sanitizeContentHash(` ${HASH}`)).toBeNull();
    expect(sanitizeContentHash(123)).toBeNull();
    expect(sanitizeContentHash(null)).toBeNull();
    expect(sanitizeContentHash(undefined)).toBeNull();
  });

  it("非十六进制字符（g-z、连字符）不许混进来", () => {
    expect(sanitizeContentHash("g".repeat(64))).toBeNull();
    expect(sanitizeContentHash("-".repeat(64))).toBeNull();
  });
});
