/**
 * 模型回源那道时间闸的探针（#354 乙，制作人 2026-10-13「全部按你建议做」第 4 档）
 *
 * 钉的是 `/api/rag/model-proxy` 那一条腿的五个形状：
 *  M0 静态：这一条腿**不许**再把整只文件读进内存（`arrayBuffer()`／`readFileSync(cachePath)`），
 *     必须走那只带空闲看门狗与背压的下载器，旧那道 120 秒绝对闸不许还挂在上面。
 *     旧形状在这三条上直接红——它就是"22.9MB 整只进内存＋每发 120 秒封顶"那一版。
 *  M1 一只**连响应头都不给**的镜像：空闲闸在窗内掐掉它并换下一镜像下全（旧的要在这挂满 120 秒）。
 *  M2 一只**喂半截就停手**的镜像：那一发不许落进缓存——客户端拿到的是下一镜像的完整字节，
 *     库里躺着的也是完整那一份，且不留 `.tmp-` 残留。
 *  M3 一只 32MB 的模型、分块慢慢到：只要每块都在空闲窗内，就该**下得完**（这正是旧绝对闸掐死的那一形）。
 *  M4 一滴一滴喂、永不触发空闲的那一形：在总长硬顶处掐掉，回 502，且 `error` 是人话、`detail` 留着原始证据。
 *  M5 缓存那一腿：第二次请求同一只文件不许再出网，交回来的字节与第一次逐字相同，
 *     且回源腿与命中腿的 Content-Type 出自同一张表（旧的两腿各一套）。
 *
 * 两道闸用 env 改小（`ANR_MODEL_DOWNLOAD_IDLE_MS`／`ANR_MODEL_DOWNLOAD_MAX_MS`），所以整档跑在几十秒内，
 * 不是真等两分钟。分两个进程：阶段 A 空闲窗小／总长宽（M1–M5），阶段 B 空闲窗大／总长小（M4 那一形
 * 不能被空闲闸先抢走）。全程跑在临时目录里的空库上；PATH 剥掉 mkcert（没证书就只起 HTTP，
 * 不动这台机器的系统信任根）。用法：node scripts/probe-model-download-gate.mjs
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort } from "./lib/probe-ports.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-model-gate-probe-"));
const dataDir = path.join(workDir, "data");
const cacheDir = path.join(dataDir, "models-cache");
fs.mkdirSync(dataDir, { recursive: true });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/** 小的是日常第一发，大的用来量"慢而不断"与"整只进内存"那一形 */
const SMALL = "Xenova/bge-small-zh-v1.5/resolve/main/config.json";
const BIG = "Xenova/bge-small-zh-v1.5/resolve/main/model.onnx";
/** 只有假镜像认得的一只（真那两家对它回 404），阶段 B 靠它把"落到 502"变成必然而非侥幸 */
const DRIP = "Xenova/bge-small-zh-v1.5/resolve/main/probe-drip-only.bin";
const SMALL_BYTES = Buffer.from(JSON.stringify({ probe: "模型闸探针的小文件", pad: "甲".repeat(2000) }), "utf8");
const BIG_LEN = 32 * 1024 * 1024;
const DRIP_PIECE = 64 * 1024;
const DRIP_PIECES = 20; // 每 300ms 一块 ⇒ 全程约 6 秒：比阶段 B 那道 3 秒顶长，比旧的 120 秒短

const hits = { silent: 0, stall: 0, drip: 0, good: 0 };

const mirror = http.createServer((req, res) => {
  const url = req.url || "";
  const file = url.split("/resolve/main/")[1] || "";
  if (url.startsWith("/silent/")) {
    hits.silent++;
    // 一只活着却什么都不肯回的镜像：不 writeHead、不 end，让 socket 挂着
    return;
  }
  if (url.startsWith("/stall/")) {
    hits.stall++;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(SMALL_BYTES.length) });
    res.write(SMALL_BYTES.subarray(0, 8 * 1024)); // 只给半截，然后永远不再来
    return;
  }
  if (url.startsWith("/drip/")) {
    hits.drip++;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(DRIP_PIECE * DRIP_PIECES) });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(Buffer.alloc(DRIP_PIECE, 0x41));
      sent++;
      if (sent >= DRIP_PIECES) { clearInterval(timer); res.end(); }
    }, 300);
    req.on("close", () => clearInterval(timer));
    return;
  }
  // /good/：正经镜像。大的分块慢慢给（2MB 一块），小的直接给
  hits.good++;
  const body = file.endsWith(".onnx") ? Buffer.alloc(BIG_LEN, 0x42) : SMALL_BYTES;
  res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) });
  (async () => {
    for (let off = 0; off < body.length; off += 2 * 1024 * 1024) {
      if (!res.write(body.subarray(off, off + 2 * 1024 * 1024))) await new Promise((r) => { res.once("drain", r); });
    }
    res.end();
  })();
});
await new Promise((r) => { mirror.listen(0, "127.0.0.1", r); });
const mirrorPort = mirror.address().port;
const host = (p) => `http://127.0.0.1:${mirrorPort}/${p}/`;
const hitTotal = () => hits.silent + hits.stall + dripPlusGood();
function dripPlusGood() { return hits.drip + hits.good; }

async function startServer({ idleMs, maxMs, envLeg }) {
  const port = await freePort();
  const httpsPort = await freePort();
  const child = spawn(process.execPath, [path.join(repoRoot, "server", "index.js")], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PORT: String(port),
      HTTPS_PORT: String(httpsPort),
      NOVEL_READER_DATA_DIR: dataDir,
      ANR_MODEL_DOWNLOAD_IDLE_MS: String(idleMs),
      ANR_MODEL_DOWNLOAD_MAX_MS: String(maxMs),
      HF_MIRROR: host(envLeg),
      // 证书目录不存在时会触发 `generateCert`：把装着 mkcert 的那格从 PATH 剥掉，它就报"没找到"、
      // 退回 HTTP-only。**2026-10-15 起 `-install` 默认不再带**（除非显式设 `ANR_MKCERT_INSTALL=1`），
      // 但这一剥照旧留着——探针不该有改写本机信任库的能力，哪怕是手滑设了那个 env
      PATH: (process.env.PATH || "").split(path.delimiter).filter((p) => !/[\\/](mkcert|Links)$/i.test(p)).join(path.delimiter),
    },
  });
  let logs = "";
  child.stdout.on("data", (c) => { logs += c; });
  child.stderr.on("data", (c) => { logs += c; });
  return { child, port, getLogs: () => logs };
}

async function waitUp(srv) {
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/version`);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => { setTimeout(r, 200); });
  }
  console.log(`[probe] 后端 30 秒没起来，日志尾巴：${srv.getLogs().slice(-500)}`);
  return false;
}

/** 配置文件里那一只排在环境变量前面（`resolveMirrorHosts` 的形状），所以"坏的那只"从这儿进来 */
function setBadLeg(leg) {
  fs.writeFileSync(path.join(dataDir, "rag-config.json"), JSON.stringify({ mirrorHost: host(leg) }), "utf8");
}
const cacheFileOf = (sub) => path.join(cacheDir, sub.replace("/resolve/main/", "/"));
/** 清掉某一腿的磁盘缓存，好让下一发**真的出网**——忘了清就是把"命中缓存"读成"回源成功"（假绿） */
function clearCacheFor(sub) {
  try { fs.unlinkSync(cacheFileOf(sub)); } catch { /* 还没落过 */ }
}
function tmpResidue() {
  if (!fs.existsSync(cacheDir)) return [];
  return fs.readdirSync(cacheDir, { recursive: true, encoding: "utf8" }).map(String).filter((n) => n.includes(".tmp-"));
}

async function pull(srv, sub, signal) {
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/rag/model-proxy/${sub}`, signal ? { signal } : undefined);
  const body = Buffer.from(await r.arrayBuffer());
  return { status: r.status, body, ct: r.headers.get("content-type") || "", len: r.headers.get("content-length") || "-1", ms: Date.now() - t0 };
}

let keepA = null, keepB = null;
try {
  // ── M0：静态判据（不需要起后端，两平台都能咬）──────────────
  const ragSrc = fs.readFileSync(path.join(repoRoot, "server", "routes", "rag.js"), "utf8");
  const from = ragSrc.indexOf('router.get("/model-proxy');
  const to = ragSrc.indexOf("router.get(", from + 10);
  const leg = ragSrc.slice(from, to > 0 ? to : ragSrc.length);
  check("M0 这一腿不再整只读进内存（没有 arrayBuffer、没有 readFileSync(cachePath)）",
    !/arrayBuffer\(\)/.test(leg) && !/readFileSync\(cachePath\)/.test(leg),
    `arrayBuffer=${(leg.match(/arrayBuffer\(\)/g) || []).length} readFileSync(cachePath)=${(leg.match(/readFileSync\(cachePath\)/g) || []).length}`);
  check("M0b 这一腿走的是那只带空闲看门狗的下载器", /modelDownloader\(/.test(leg), `命中 ${(leg.match(/modelDownloader\(/g) || []).length} 处`);
  check("M0c 旧那道 120 秒绝对闸已经不在这条腿上", !/AbortSignal\.timeout\(120_?000\)/.test(leg), "");
  check("M0d 交付走的是流（pipeline + createReadStream），不是 res.send 整只", /pipeline\(fs\.createReadStream/.test(leg) && !/res\.send\(/.test(leg), "");

  // ── 阶段 A：空闲窗 1.5 秒／总长 120 秒 ─────────────────────
  keepA = await startServer({ idleMs: 1500, maxMs: 120000, envLeg: "good" });
  check("阶段 A 后端已启动", await waitUp(keepA), "");

  // M1：坏的那只挂着不答，环境变量那只是好的
  setBadLeg("silent");
  clearCacheFor(SMALL);
  const m1 = await pull(keepA, SMALL);
  // 第七轮 P2：假腿命中数必须进断言（原先只进 detail）——产品侧哪天不再把 mirrorHost
  // 排第一，坏腿直接被跳过、请求直奔好镜像，三臂会全绿而「空闲闸」这一核心行为零覆盖。
  check("M1 不回话的镜像在空闲窗内被掐掉、换下一镜像下全（旧形状在这要挂满 120 秒）",
    m1.status === 200 && m1.body.equals(SMALL_BYTES) && m1.ms < 20000 && hits.silent >= 1,
    `status=${m1.status} 字节对=${m1.body.equals(SMALL_BYTES)} 用时=${m1.ms}ms（上限 20000）silent 命中=${hits.silent}`);

  // M2：坏的那只喂半截就停手
  setBadLeg("stall");
  clearCacheFor(SMALL);
  const m2 = await pull(keepA, SMALL);
  const inCache = fs.existsSync(cacheFileOf(SMALL)) ? fs.readFileSync(cacheFileOf(SMALL)) : null;
  check("M2 半截那一发没落进缓存：交回来的与库里躺着的都是完整那一份",
    m2.status === 200 && m2.body.equals(SMALL_BYTES) && !!inCache && inCache.equals(SMALL_BYTES) && hits.stall >= 1,
    `status=${m2.status} 客户端字节对=${m2.body.equals(SMALL_BYTES)} 缓存=${inCache ? `${inCache.length}B 对=${inCache.equals(SMALL_BYTES)}` : "没有"} stall 命中=${hits.stall}`);
  check("M2b 缓存目录里没有 .tmp- 残留（半途而废那一发自己擦干净）", tmpResidue().length === 0, `残留=${tmpResidue().join(",") || "无"}`);

  // M3：32MB，2MB 一块地慢慢到——每块都在空闲窗内 ⇒ 该下得完
  setBadLeg("silent");
  clearCacheFor(BIG);
  const m3 = await pull(keepA, BIG);
  const stat3 = fs.existsSync(cacheFileOf(BIG)) ? fs.statSync(cacheFileOf(BIG)) : null;
  check("M3 一只 32MB 的模型下得完、字节全对、整份落进缓存（空闲计时被每一块重置）",
    m3.status === 200 && m3.body.length === BIG_LEN && !!stat3 && stat3.size === BIG_LEN && hits.silent >= 1,
    `status=${m3.status} 收到=${m3.body.length} 缓存=${stat3 ? stat3.size : "没有"} 用时=${m3.ms}ms`);

  // M5：第二次请求同一只文件不许再出网
  const beforeHits = hitTotal();
  const cachedBytes = fs.readFileSync(cacheFileOf(BIG));
  const m5 = await pull(keepA, BIG);
  check("M5 第二次请求命中磁盘缓存：一发都没出网，字节与第一次逐字相同",
    m5.status === 200 && m5.body.equals(cachedBytes) && hitTotal() === beforeHits,
    `字节对=${m5.body.equals(cachedBytes)} 出网新增=${hitTotal() - beforeHits} Content-Length=${m5.len}`);

  // 两腿的 Content-Type 出自同一张表（旧的回源腿用上游头、命中腿按扩展名，同一只文件两次不一样）
  clearCacheFor(SMALL);
  const fresh = await pull(keepA, SMALL); // 这一发是回源
  const again = await pull(keepA, SMALL); // 这一发是缓存命中
  check("M5c 回源腿与缓存腿的 Content-Type 同一张表（都是 application/json）",
    fresh.ct.includes("application/json") && again.ct.includes("application/json"),
    `回源=${fresh.ct} 命中=${again.ct}`);

  keepA.child.kill();
  await new Promise((r) => { keepA.child.on("exit", r); });
  keepA = null;

  // ── 阶段 B：空闲窗 30 秒／总长 3 秒（让 M4 那一形只能撞总长）──
  // 用的是一只**只有假镜像认得**的文件名：两条假腿被总长掐掉之后，后面那两只真镜像
  // 各回一发 404（只求 404、不下东西），这一发才必然落到 502——不然真镜像把真 config.json
  // 交回来，这一档就变成"绿在错的证据上"。
  keepB = await startServer({ idleMs: 30000, maxMs: 3000, envLeg: "drip" });
  check("阶段 B 后端已启动", await waitUp(keepB), "");
  setBadLeg("drip");
  clearCacheFor(DRIP);
  const m4 = await pull(keepB, DRIP);
  let detail = "";
  if (m4.status === 502) {
    try { const j = JSON.parse(m4.body.toString("utf8")); detail = `error＝${String(j.error).slice(0, 30)}… detail＝${String(j.detail).slice(0, 90)}`; } catch { detail = "正文不是 JSON"; }
  }
  check("M4 一滴一滴喂（永不触发空闲）那一形在总长硬顶处被掐掉并回 502",
    m4.status === 502 && m4.ms < 45000,
    `status=${m4.status} 用时=${m4.ms}ms ${detail}`);
  check("M4b 502 那句是人话且没丢原始证据（error 有「模型没下载下来」，detail 非空）",
    /模型没下载下来/.test(m4.body.toString("utf8")) && /"detail":"[^"]/.test(m4.body.toString("utf8")),
    m4.body.toString("utf8").slice(0, 120));
  // 这一格不是设计出来的刀，是读数里撞见的：阶段 B 把总长改成 3 秒，旧那句按分钟去除出来是「最长等 0 分钟」。
  // 话术里的时间数由闸门常量拼出来，所以拼法本身要有牙：不足一分钟就得说秒，不许说 0。
  check("M4d 句子里那两个时间数不许被拼成 0（这一跑的闸门是 30 秒／3 秒，正好踩这一形）",
    !/[（等]\s*0\s*[秒分]/.test(m4.body.toString("utf8")),
    (m4.body.toString("utf8").match(/（[^）]*）/g) || ["没有括号段"]).join(" | ").slice(0, 120));
  check("M4c 这一形没把半截文件留在缓存里", tmpResidue().length === 0 && !fs.existsSync(cacheFileOf(DRIP)),
    `残留=${tmpResidue().join(",") || "无"}`);
  // #363 审查（D）：那一刀原来是**每只镜像各一份**（`setTimeout` 建在镜像循环里），而清单里至少
  // 有 [配置那只, 环境那只, hf-mirror, huggingface] ⇒ 最坏 4×硬顶，而 502 那句写的是「一趟最长等 X」。
  // 这一格钉"闸是全局的"：那道「撞上总长上限」的日志**只许出现一次**（旧的每只镜像各撞一次 ⇒ 红）。
  const capHits = (keepB.getLogs().match(/撞上总长上限/g) || []).length;
  check("M4e 总长硬顶是全局的（不是每只镜像各一份）：撞顶那一行只许出现一次",
    capHits === 1, `实际 ${capHits} 次；用时=${m4.ms}ms`);
  // #363 审查（C）：客户端中途走了（关页面／换书）后端要**当场**掐掉这一发——
  // 旧形状没有这只手，后端会替一个没人等的响应把镜像连接与带宽占住（最长撞到硬顶）。
  // 这一格拿真断开量：发起之后 1.2 秒 `abort()`，再看后端日志里有没有那行。
  {
    const ac = new AbortController();
    const pending = pull(keepB, DRIP, ac.signal).catch(() => "aborted");
    await new Promise((r) => { setTimeout(r, 1200); });
    ac.abort();
    await pending;
    await new Promise((r) => { setTimeout(r, 800); });
    const log = keepB.getLogs();
    const went = /客户端走了，掐掉这一发/.test(log);
    check("M4f 客户端中途走了 ⇒ 后端当场掐掉这一发（不许替没人等的响应占着连接）",
      went, went ? "日志里有那行「客户端走了，掐掉这一发」" : "日志里没有那一行（旧形状就是这么漏的）");
  }
  keepB.child.kill();
  keepB = null;
} finally {
  if (keepA) keepA.child.kill();
  if (keepB) keepB.child.kill();
  mirror.close();
  fs.rmSync(workDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n探针结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
