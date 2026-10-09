/**
 * 丁-4 那条口径的静态判据：**管理页不许把云端的地址、钥匙、会话落到浏览器存储里。**
 *
 * 制作人 2026-10-09 拍的是「管理员那把钥匙不留」——所以这一页上的凭证只许活在内存里，
 * 关掉页面就没了。浏览器层有 AD7／AC10 两道会在真浏览器里量存储，但那是"跑到的路径"：
 * 谁都能在下一次改动里加一行落盘而测试恰好走不到那一支。这条按**裸字符串**扫源码，
 * 扫不到就红，不需要有人去点。
 *
 * ⚠ 本文件自己**不在**扫描范围内（它扫的是 `server/admin.html`），所以禁串可以直接写。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const PAGE = path.resolve(__dirname, "../../../server/admin.html");

const BANNED = ["localstorage", "sessionstorage", "indexeddb", "document.cookie", "caches.open", "opendatabase"];

describe("丁-4：管理页不留钥匙（静态）", () => {
  it("server/admin.html 存在，且是那一页（不是空文件或别的页）", () => {
    expect(fs.existsSync(PAGE)).toBe(true);
    const text = fs.readFileSync(PAGE, "utf8");
    // 正向对照：锚定"这确实是带云端那一档的管理页"，否则下面那条"零命中"可能是扫了个空文件
    expect(text).toContain('data-tab="cloud"');
    expect(text).toContain("登录云端");
    expect(text.length).toBeGreaterThan(10000);
  });

  it("这一页的源码里不许出现任何浏览器存储的入口", () => {
    const lower = fs.readFileSync(PAGE, "utf8").toLowerCase();
    expect(BANNED.filter((w) => lower.includes(w))).toEqual([]);
  });
});
