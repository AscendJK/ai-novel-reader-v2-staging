/**
 * 第六轮 R6G-09／R6G-08 的静态判据：管理页的写操作回执与按钮注入面。
 *
 * R6G-09：五处写操作（保存超时／镜像／备份配置、立即备份、清理旧备份）原先 fetch 后
 * **不看 `r.ok`** 就弹「已保存」——服务端 400/500 也弹成功（假成功最贵的是备份：
 * 用户以为有备份、实际没有）。修法＝统一走带 `if (!r.ok) throw` 的 helper。
 * 静态判据按裸字符串扫 `server/admin.html`：这页没有组件测试，谁再写出一处
 * "fetch 后无条件 toast 成功"就当场红。
 *
 * R6G-08：备份文件名经 `h()` 嵌**内联 onclick** 的 JS 字符串——HTML 实体解码先于
 * JS 解析，`h()` 挡不住单引号闭合（今日文件名由服务端生成不可利用，但这是潜伏
 * 注入面）。修法＝`addEventListener` + `data-filename`（与页内其余按钮同款）。
 * 静态判据钉"备份区不许再出现内联 onclick"。
 *
 * ⚠ 本文件扫的是 `server/admin.html`，禁串可以直接写（同 admin-page-no-credential-storage 的口径）。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const PAGE = path.resolve(__dirname, "../../../server/admin.html");

describe("R6G-09：管理页写操作的回执必须看服务端的脸色（静态）", () => {
  it("admin.html 存在且带备份区（扫空文件=假绿的前置守卫）", () => {
    const text = fs.readFileSync(PAGE, "utf8");
    expect(text).toContain("backups/create");
    expect(text.length).toBeGreaterThan(10000);
  });

  it("五处写操作（timeout/mirror/backupConfig/create/clean）都必须走带 r.ok 检查的 helper", () => {
    const text = fs.readFileSync(PAGE, "utf8");
    // helper 本身必须带 r.ok 闸（R6G-09 的正主）
    for (const helper of ["async function put(path, body)", "async function post(path)"]) {
      const at = text.indexOf(helper);
      expect(at, `${helper} 找不到`).toBeGreaterThan(-1);
      expect(text.slice(at, at + 300), `${helper} 里没有 r.ok 闸`).toMatch(/if\s*\(!r\.ok\)\s*throw/);
    }
    // 五个端点的调用点都必须走 helper，不许绕过去直接 fetch
    for (const endpoint of ["/settings/timeout", "/settings/mirror", "/backups/config", "/backups/create", "/backups/clean"]) {
      const callShape = new RegExp("await\\s+(?:put|post)\\(\\s*[\"']" + endpoint + "[\"']");
      expect(text, `${endpoint} 必须走 put/post helper`).toMatch(callShape);
      // 直接 fetch 该端点的旧形状必须绝迹（helper 内部除外——helper 只按 path 收参）
      const direct = text.match(new RegExp("fetch\\(API \\+ [\"']" + endpoint + "[\"']", "g"));
      expect(direct, `${endpoint} 还有直连 fetch：${direct?.join(", ")}`).toBeNull();
    }
  });

  it("不许再出现「fetch 后无条件 toast 成功」的写法（负向）", () => {
    const text = fs.readFileSync(PAGE, "utf8");
    // 形状：await fetch(...) 那一行的闭合 }) 之后紧跟 toast("...成功类", true)——中间没有 if (!r.ok)
    const bad = text.match(/await fetch\([^;]*?\);\s*\n\s*toast\("[^"]*",\s*true\)/);
    expect(bad, `抓到无条件成功回执：${bad?.[0]?.slice(0, 120)}`).toBeNull();
  });
});

describe("R6G-08：备份区不许用内联 onclick 拼 JS 字符串（静态）", () => {
  it("动态生成的按钮一律 addEventListener + data-*，不许 onclick='fn(\"${...}\")'", () => {
    const text = fs.readFileSync(PAGE, "utf8");
    const inline = text.match(/onclick=\\?["'][^"']*\$\{/);
    expect(inline, `抓到模板串内联 onclick：${inline?.[0]?.slice(0, 100)}`).toBeNull();
    // 正向锚：备份行的恢复/删除按钮必须走 dataset
    expect(text).toContain("data-filename");
  });
});
