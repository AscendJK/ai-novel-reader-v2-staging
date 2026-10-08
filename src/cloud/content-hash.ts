/**
 * 内容指纹（`content_hash`）：原文字节的 SHA-256，云端写腿的幂等锚（方案 §8）。
 *
 * **为什么要自带一份实现**：浏览器只在**安全上下文**里给 `crypto.subtle`，
 * 而制作人的真机用法是 `http://192.168.x.x:5173`（登录页那两枚「连接方式」默认 HTTP）——
 * 那一档里 `crypto.subtle` 是 `undefined`。仓库早就踩过同一格并记在
 * `src/tts/tts-cache.ts:80`（「大文件与非安全上下文（http://局域网 IP 无 `crypto.subtle`）返回 null=不校」）。
 * 朗读那一腿可以不校，云端这一腿不行：没有锚就判不出"云端已经有这一本"（口径 ㉕-A），
 * 于是 2026-10-09 制作人拍 **㉘-SHA-A＝自带一份不依赖安全上下文的 SHA-256**。
 *
 * 三条规矩：
 * 1. **有 `crypto.subtle` 就优先用它**（那是原生速度），没有才走下面这份纯 TS——
 *    两条腿必须给**同一个哈希**，这条有判据逐字节钉着（`__tests__/content-hash.test.ts`）。
 * 2. **不许拿弱锚兜底**（文件名＋字节数之类）。方案 §8 写得明：弱锚会造出
 *    "两本不同的书共用一行"这种**不可回**的坏法；算不出来就红，不降级。
 * 3. 只吃 `Uint8Array`（字节），不吃字符串——epub 是二进制，按字符串走一遍会一路坏。
 */

const K = new Uint32Array([
  // ⚠ 这张表**逐格对过定义**（`floor(frac(cbrt(第 i 只质数)) × 2^32)`，用 BigInt 整数立方根算的）：
  // 我第一版凭印象抄错了两位（第 6 格与第 46 格），判据 ① 当场红——凭印象抄常量表是这仓库的老坑。
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** 一个 64 字节块压进 `h`（FIPS 180-4 的 6.2.2） */
function compress(block: Uint8Array, offset: number, h: Uint32Array): void {
  const w = new Uint32Array(64);
  for (let i = 0; i < 16; i += 1) {
    const p = offset + i * 4;
    w[i] = ((block[p] << 24) | (block[p + 1] << 16) | (block[p + 2] << 8) | block[p + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i += 1) {
    const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
    const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }

  let [a, b, c, d, e, f, g, hh] = h;
  for (let i = 0; i < 64; i += 1) {
    const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
    const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) >>> 0;
    hh = g; g = f; f = e;
    e = (d + temp1) >>> 0;
    d = c; c = b; b = a;
    a = (temp1 + temp2) >>> 0;
  }
  const next = [a, b, c, d, e, f, g, hh];
  for (let i = 0; i < 8; i += 1) h[i] = (h[i] + next[i]) >>> 0;
}

/**
 * 纯 TS 的 SHA-256（**不碰 `crypto.subtle`，所以在 `http://` 局域网上照样能算**）。
 * 补齐那一段不复制整条消息：只把最后不足 64 字节的那一（或两）块单独拼，
 * 21 MB 的书 peak 内存就是那份字节本身。
 */
export function sha256HexPure(bytes: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const full = Math.floor(bytes.length / 64) * 64;
  for (let offset = 0; offset < full; offset += 64) compress(bytes, offset, h);

  const tail = bytes.subarray(full);
  const blocks = tail.length <= 55 ? 1 : 2;
  const pad = new Uint8Array(blocks * 64);
  pad.set(tail);
  pad[tail.length] = 0x80;
  // 长度是**比特**数的大端 64 位：`length * 8` 超过 32 位时要写高位，不然 >512MB 的消息会算错
  const bits = BigInt(bytes.length) * 8n;
  const view = new DataView(pad.buffer);
  view.setUint32(blocks * 64 - 8, Number(bits >> 32n));
  view.setUint32(blocks * 64 - 4, Number(bits & 0xffffffffn));
  for (let offset = 0; offset < pad.length; offset += 64) compress(pad, offset, h);

  let out = "";
  for (let i = 0; i < 8; i += 1) out += h[i].toString(16).padStart(8, "0");
  return out;
}

/** 这一台浏览器有没有原生 `crypto.subtle`（`https://` 与 `localhost` 才有） */
export function hasWebCryptoDigest(): boolean {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  return typeof subtle?.digest === "function";
}

async function digestWithSubtle(bytes: Uint8Array): Promise<string> {
  // `as BufferSource` 是为了绕 DOM 类型那条过严的区分（它只肯收 `Uint8Array<ArrayBuffer>`，
  // 而我们手上的视图背后是 `ArrayBufferLike`）——运行时是同一块内存，不做复制
  const buffer = await (globalThis as { crypto: Crypto }).crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(buffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * 一份字节的 `content_hash`。**两条腿同一个结果**（判据 ②），差别只有速度。
 *
 * 不吞异常：`crypto.subtle` 在极端内存压力下会抛，那时**让它红**——
 * 静默退化成一个弱锚会让云上出现两本不同的书共用一行（方案 §8 明令禁止的坏法）。
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (hasWebCryptoDigest()) return digestWithSubtle(bytes);
  return sha256HexPure(bytes);
}

/** `File`／`Blob` 版本的入口（读腿与写腿共用的只有这一只手） */
export async function sha256HexOfBlob(blob: Blob): Promise<string> {
  return sha256Hex(new Uint8Array(await blob.arrayBuffer()));
}
