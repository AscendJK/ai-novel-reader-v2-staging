/**
 * 客户端送上来的字节指纹只认这一种形状：64 位小写十六进制（＝sha256 的 hex）。
 * 这一枚是外部输入（`express.json` 收来的正文），而后端把它**下发给别人当身份用**
 * （本机缺指纹那几行会采纳它），所以宁可落成 NULL 也不把半截字符串、大写或别人的垃圾存成身份。
 * 落 NULL 是安全的：写入侧 fill-once，空着的那格下次上传还能补。
 */
export function sanitizeContentHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}
