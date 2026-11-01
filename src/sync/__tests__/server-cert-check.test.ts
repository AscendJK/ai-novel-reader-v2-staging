/**
 * server/lib/cert-check.mjs（第八轮 P2）：key.pem 损坏/不配对不再判"证书有效"。
 *
 * 旧形状 index.js 的 isCertValid 只解析证书、只看有效期——key.pem 损坏时判有效，
 * https.createServer({ key }) 当场同步抛，startServers 裸调用下进程活着但零监听（挂死）。
 * 夹具是一次性自签对（2126 年到期，无安全价值）：
 *   fixture-cert.pem + fixture-key.pem        配对
 *   fixture-other-key.pem                     同算法但不配对
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

// @ts-expect-error - 后端 JS 模块无类型声明
const { isCertPairValid } = await import("../../../server/lib/cert-check.mjs");

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/cert-check");
const CERT = path.join(FIX, "fixture-cert.pem");
const KEY = path.join(FIX, "fixture-key.pem");
const OTHER = path.join(FIX, "fixture-other-key.pem");

describe("isCertPairValid（第八轮 P2）", () => {
  it("配对的一对 ⇒ true（锚自身别空转）", async () => {
    expect(await isCertPairValid(CERT, KEY)).toBe(true);
  });

  it("证书有效但私钥是垃圾 ⇒ false（旧形状这里判 true → createServer 同步抛 → 零监听挂死）", async () => {
    const garbage = path.join(os.tmpdir(), `anr-garbage-key-${Date.now()}.pem`);
    fs.writeFileSync(garbage, "this is not a key at all\n");
    try {
      expect(await isCertPairValid(CERT, garbage)).toBe(false);
    } finally {
      fs.rmSync(garbage, { force: true });
    }
  });

  it("证书有效但私钥与证书不配对 ⇒ false", async () => {
    expect(await isCertPairValid(CERT, OTHER)).toBe(false);
  });

  it("私钥文件缺失 / 证书文件缺失 ⇒ false（走重签或 HTTP 兜底，不猜）", async () => {
    expect(await isCertPairValid(CERT, path.join(FIX, "nope.pem"))).toBe(false);
    expect(await isCertPairValid(path.join(FIX, "nope.pem"), KEY)).toBe(false);
  });

  it("index.js 接线锚：验对、HTTPS 兜底、startServers 有观察（半截行为造不出来，机制用锚钉）", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "server/index.js"), "utf8");
    expect(src).toMatch(/isCertPairValid\(certPath, keyPath\)/);
    expect(src, "启动流程不许再裸调用——意外失败宁可退出也不活成零监听").toMatch(/startServers\(\)\.catch/);
    expect(src, "HTTPS 腿要有 HTTP 兜底").toMatch(/继续以 HTTP 模式运行/);
  });
});
