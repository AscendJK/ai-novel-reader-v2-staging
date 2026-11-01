/**
 * 证书+私钥这一对还能不能撑起 HTTPS 腿（第八轮 P2）。
 *
 * 旧形状 `index.js` 的 `isCertValid` 只解析证书、只看有效期——`key.pem` 损坏／被截断／
 * 与证书不配对时判"有效"，随后 `https.createServer({ key })` **当场同步抛**，而
 * `startServers()` 是裸调用：unhandledRejection 只 log 不退 ⇒ 进程活着但**零监听**，
 * 用户看到的是"启动了却连不上"。这里把私钥解析与公钥配对一起验：任何一步过不了都判
 * 不可用，调用方走重签（mkcert 会把两个文件都重写）或 HTTP 兜底，不再挂死。
 *
 * 只做格式与配对判断，不读环境、不做 IO 之外的副作用；文件缺失按不可用处理。
 */
import fs from "node:fs";

export async function isCertPairValid(certFile, keyFile) {
  try {
    const { X509Certificate, createPublicKey, createPrivateKey } = await import("node:crypto");
    const cert = new X509Certificate(fs.readFileSync(certFile));
    if (!(new Date(cert.validTo) > new Date())) return false;
    if (!keyFile || !fs.existsSync(keyFile)) return false;
    const key = createPrivateKey(fs.readFileSync(keyFile));
    // cert.publicKey 已经是公钥 KeyObject（再包一层 createPublicKey 会抛
    // "Invalid key object type public"）；私钥那边才需要 createPublicKey 从私钥导出公钥。
    // export('pem') 在 Node 22 回的是字符串不是 Buffer——按字符串比
    const certPub = cert.publicKey.export({ type: "spki", format: "pem" });
    const keyPub = createPublicKey(key).export({ type: "spki", format: "pem" });
    return certPub === keyPub;
  } catch {
    return false;
  }
}
