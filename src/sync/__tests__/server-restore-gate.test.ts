/**
 * 恢复窗拒写那一扇的判据（A6）。
 *
 * 以前这一格只有 `snapwindow` 那只臂——它读的是旗值（`isRestoringBackup()` 在快照进行中就已经挂上），
 * 而 `server/index.js` 里那枚中间件本体（挂没挂、挂在路由之前还是之后、回不回 503）**没人钉**：
 * 把 `app.use` 那行删掉或挪到路由后面，全套判据照样绿。后果是恢复期间的写入被随后的换库吞掉，
 * 而客户端拿到 200＝静默丢数据。
 *
 * 两条都钉：
 *  1. 真 Express＋真 HTTP：旗子挂着 ⇒ 写请求 503、路由一次都没进；旗子落下 ⇒ 照常进去。
 *  2. 挂载顺序：静态扫 `server/index.js`，这一扇必须在每一只路由之前。
 * （不碰 `server/routes/rag.js`，所以不会踩坑 322 那记覆盖率拖累。）
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// @ts-expect-error - 后端 JS 模块无类型声明
import { restoringGate, RESTORING_MESSAGE } from "../../../server/lib/restoring-gate.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const realFetch = (globalThis as unknown as { __nodeFetch?: typeof fetch }).__nodeFetch ?? fetch;

let flag = false;
let entered = 0;
let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(restoringGate(() => flag));
  app.post("/api/novels", (_req, res) => { entered += 1; res.json({ ok: true }); });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

async function post() {
  const res = await realFetch(`${base}/api/novels`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* 原文 */ }
  return { status: res.status, json };
}

describe("恢复窗拒写闸", () => {
  it("旗子挂着 ⇒ 503＋那句实话，而且一发都没进到路由里", async () => {
    flag = true; entered = 0;
    const r = await post();
    expect(r.status, "恢复期间的写必须被拒：不然会被随后的换库吞掉，客户端却拿到成功").toBe(503);
    expect(entered, "闸没拦住，请求已经进到路由").toBe(0);
    expect((r.json as { error?: string }).error).toBe(RESTORING_MESSAGE);
    flag = false;
  });

  it("旗子落下 ⇒ 同一发照常进去（不许把闸焊死）", async () => {
    flag = false; entered = 0;
    const r = await post();
    expect(r.status).toBe(200);
    expect(entered).toBe(1);
  });

  it("server/index.js 里这一扇确实挂着，而且挂在每一只路由之前", () => {
    const lines = readFileSync(path.join(REPO, "server/index.js"), "utf8").split(/\r?\n/);
    // 只认**没被注释掉**的那一行挂载：`// app.use(restoringGate(...))` 也含 "restoringGate("，
    // 按子串找会把"摘掉但留了注释"当成还挂着（这条是下刀时量出来的）
    const reGate = /^ {0,2}app\.use\(restoringGate\(/;
    const gateLine = lines.findIndex((l) => reGate.test(l));
    expect(gateLine, "恢复窗那道闸没挂上（摘掉 app.use 那一行以前没有任何判据会红）").toBeGreaterThan(-1);
    for (const mount of ['app.use("/api/novels"', 'app.use("/api/rag"', 'app.use("/api/sync"', 'app.use("/api/proxy"', "mountAdminRoutes("]) {
      const routeLine = lines.findIndex((l) => l.includes(mount));
      expect(routeLine, `${mount} 找不到了＝这条判据自己先失效`).toBeGreaterThan(-1);
      expect(gateLine, `恢复窗的闸被挪到了 ${mount} 之后，那一发会先被路由处理掉`).toBeLessThan(routeLine);
    }
  });
});
