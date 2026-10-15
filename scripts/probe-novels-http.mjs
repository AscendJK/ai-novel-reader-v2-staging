/**
 * `server/routes/novels.js` 的 HTTP 层探针（10-13 重算地板后唯一的"真无保护"格）
 *
 * 为什么单开一支：`probe:reupload` 是**直接 import `database.js`** 去调 `insertNovel` 那两只，
 * 它证的是"库里那张表怎么写"，**跨不过路由这一层**——把路由里的上传处理器整段删掉，它照样全绿。
 * `probe:boot` 只对 `/api/novels` 列表发过一发"200 就通过"，回 500 看得出来，可路由真正管着的
 * 那些判定（authNovel 挂在哪四个端点上、客户端 id 认不认、指纹经不经 sanitize、正文下不下发、
 * join/leave 按人记账）它一条都碰不到。所以这一支走真 HTTP 打真后端，一个端点一条判据。
 *
 * 变异台账（产品基线 server/routes/novels.js 4958 字节，git-hash-object `77827a5e8277…`；
 * 一次手改一处 → 跑本探针 → 按字节 `git restore` → 当场核 sha 逐字相同；11 轮全干净）：
 *   N1  上传路由摘掉 `if (!authNovel…)`     30/31  A1 红
 *   N2  `/chapters` 摘掉 authNovel           30/31  A2 红
 *   N3  join 摘掉 authNovel                  28/31  A3＋E3＋E4 红（A3 拿到 404≠401）
 *   N4  leave 摘掉 authNovel                 29/31  A4＋E4 红
 *   N5  单章路由摘掉 authNovel               30/31  A5 红
 *   N6  客户端 id 不再采纳（永远 randomUUID） 16/31  15 红（书换了个号，后面按老号全落空）
 *   N7  指纹不过 sanitizeContentHash         30/31  C2 红
 *   N8  详情路由改回下发正文                 30/31  D3 红
 *   N8b leave 改成 deleteNovel               29/31  E4＋E5 红（跨用户红线＋书被连带删）
 *   N9  对照：加一行注释                     31/31  0 红（不是写坏的都算保护）
 *
 * 2026-10-15 第四轮补：判据 31 → **39**（F 组八条），基线换成 server/routes/novels.js
 * 6879 字节 / git-hash-object `a94cf745b566…`（内容变了，旧基线 `77827a5e8277…` 作废）＋
 * server/database.js 的 `insertChapters` 改成全量替换、`server/index.js` 的错误处理器透传状态码
 * 与"默认不改系统信任库"。
 * ⚠ 同一批把 **E3／E4 的读法改了**：列表路由不再认 `?username=`（身份只认 token），而那两条原来
 * 就是靠不登录读别人的 joined 位做的判据 ⇒ 现在各带自己的令牌（跟着新口径走，不是放宽判据）。
 * 追加的刀账（每把都跑完按字节还原并核 sha 逐字相同）：
 *   KE1 `insertChapters` 摘掉"先删该书旧章"那一句（单独下）→ **F1 红**（36/37）
 *   KE2 `/chapters` 摘掉那一次 `db.getNovel` 存在性判断 ┐
 *   KE3 全局错误处理器改回 `res.status(500)`            │ 四把**一起**下 ⇒
 *   KE4 上传回执去掉 `hashDropped` 那一格               │ 恰好 **F2／F3／F5／F6 红**（33/37），
 *   KE5 上传路由摘掉 `rateLimit(120)`                   ┘ 其余（含 F5b 对照臂）照绿
 *   KF7 上传路由改回"采纳客户端章节 id"（单独下）→ **只 F7 红**（38/39）
 *   KF8 列表路由改回认 `req.query.username`（单独下）→ **E3＋E4＋F8 红**（36/39；那三条同一口径）
 *   （KE2..KE5 是合并下的、不是逐把隔离；KF7／KF8 逐把隔离过）
 *
 * 全程临时库 + 空闲端口，`NOVEL_READER_DATA_DIR` 指到临时目录，绝不碰 server/data。
 * 用法：node scripts/probe-novels-http.mjs
 *
 * 2026-10-15 第五轮「补指纹升级」块 2 再补：判据 39 → **42**（G 组三条，`PATCH /api/novels/:id/hash`）。
 * 基线换成 server/routes/novels.js 8565 字节 / git-hash-object `1bc040810a13…`
 * （内容变了，旧基线 `a94cf745b566…` 作废）。
 * 追加的刀账（逐把单独下、跑完按字节还原并核 sha 逐字相同）：
 *   KG1 `database.js` 的 `setNovelContentHash` 摘掉 fill-once 那半边 WHERE（单独下）→ **只 G2 红**（41/42）
 *   KG2 路由里把 `sanitizeContentHash(...)` 换成原样收下        （单独下）→ **只 G1 红**（41/42）
 *   KG3 路由里摘掉 `if (!authNovel(req, res)) return;`          （单独下）→ **只 G3 红**（41/42）
 * ⚠ G1 与 G2 各自用一本书：同一本上先落一枚脏值会把 G2 那一幕的起点带坏（KG2 实测 G1／G2 一起红）。
 *
 * 同日块 4 再补：判据 42 → **43**（H1，`GET /api/admin/novels/stats` 那句 SQL）。
 * 这一格为什么落在这支探针里：管理页那一档 e2e 伺服的是**假管理端点**（`e2e/serve-admin.mjs`），
 * 它判得到"页面那一行摆出来没有"，判不到真后端那句 SQL。口令走 `NOVEL_READER_ADMIN_TOKEN_FILE`
 * （`server/admin.js` 里那只 env 本来就是给探针用的），探针先自己写一个已知值再起服务。
 *   KG4 把那句 `WHERE content_hash IS NULL OR content_hash = ''` 换成 `WHERE 1=1`（单独下）→ **只 H1 红**（42/43）
 * ⚠ 下刀别用 `sed -i` 打**没匹配上**的模式：它照样重写整个文件，把 CRLF 静默换成 LF ⇒
 *   语义没变、sha 却变了，"还原后核 sha 逐字相同"当场判不出来（本轮真踩到一次，靠换回 CRLF 复原）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort } from "./lib/probe-ports.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "anr-novels-http-"));
const HTTP_PORT = Number(process.env.PROBE_PORT || 0) || await freePort();
const results = [];
/**
 * 管理面那把口令：`server/admin.js` 的 `NOVEL_READER_ADMIN_TOKEN_FILE` 就是给探针用的
 * （免得碰真的 `.admin_token`）。这里先自己写一个已知值，起完服务拿它打管理端点。
 */
const ADMIN_TOKEN = "probe-admin-token";
const adminTokenFile = path.join(workDir, "admin-token");
fs.writeFileSync(adminTokenFile, ADMIN_TOKEN, "utf-8");

function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const server = spawn(process.execPath, [path.join(repoRoot, "server", "index.js")], {
  cwd: repoRoot,
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    PORT: String(HTTP_PORT),
    HTTPS_PORT: String(await freePort()),
    // 一只 env 退掉全部落盘位置（DB / 备份 / 口令 / 证书 / rag-config / tts 缓存与中转）
    NOVEL_READER_DATA_DIR: workDir,
    NOVEL_READER_ADMIN_TOKEN_FILE: adminTokenFile,
  },
});
let logs = "";
server.stdout.on("data", (c) => { logs += c; });
server.stderr.on("data", (c) => { logs += c; });

// 「退出」要分清是中途还是收尾：收尾时探针自己发 SIGTERM，POSIX 上后端 process.exit(0)（退出码 0、
// 信号 null），Windows 的 libuv 报成 signal=SIGTERM；只看退出码/信号会把"我们杀的"判成"它崩了"。
let tearing = false;
let diedEarly = null;
server.on("exit", (code, signal) => { if (!tearing) diedEarly = { code, signal }; });

const base = `http://127.0.0.1:${HTTP_PORT}`;
async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/version`);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => { setTimeout(r, 200); });
  }
  return false;
}

async function api(method, url, body, token) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${url}`, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.clone().json(); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, json };
}

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const BOOK_1 = "probe-book-1";
const BOOK_2 = "probe-book-2";
const bookBody = (id, title, over = {}) => ({
  novel: { id, title, author: "作者甲", fileName: "probe.txt", fileFormat: "txt", totalChars: 5, chapterCount: 2, createdAt: 111, ...over },
  chapters: [
    { id: `${id}-ch0`, index: 0, title: "第一章", content: "甲甲甲", startOffset: 0, endOffset: 3 },
    { id: `${id}-ch1`, index: 1, title: "第二章", content: "乙乙", startOffset: 3, endOffset: 5 },
  ],
});

try {
  check("后端已启动", await waitForServer(), logs.slice(-240));

  const alice = await api("POST", "/api/sync/register", { username: "probe-novels-alice", clientId: "c-a", mode: "create" });
  const bob = await api("POST", "/api/sync/register", { username: "probe-novels-bob", clientId: "c-b", mode: "create" });
  const aliceToken = alice.json?.token;
  const bobToken = bob.json?.token;
  check("前置条件：两个账号各拿到会话 token", !!aliceToken && !!bobToken, `alice=${!!aliceToken} bob=${!!bobToken}`);

  // ── A. 鉴权闸门：authNovel 挂在这四个端点上（缺一个就是"局域网里谁都能改别人的书"）──
  // N1 刀：摘掉上传路由那一句 `if (!authNovel(req, res)) return;` → A1 红
  const upNoAuth = await api("POST", "/api/novels", bookBody(BOOK_1, "未登录上传", {}));
  check("A1 未登录不许上传（POST /api/novels → 401）", upNoAuth.status === 401, `status=${upNoAuth.status}`);
  // N2 刀：摘掉 `/chapters` 路由的 authNovel → A2 红
  const chNoAuth = await api("GET", `/api/novels/${BOOK_1}/chapters`);
  check("A2 未登录不许拉整本正文（GET /:id/chapters → 401）", chNoAuth.status === 401, `status=${chNoAuth.status}`);
  // N3 刀：摘掉 join 路由的 authNovel → A3 红
  const joinNoAuth = await api("POST", `/api/novels/${BOOK_1}/join`, {});
  check("A3 未登录不许往别人书架塞书（POST /:id/join → 401）", joinNoAuth.status === 401, `status=${joinNoAuth.status}`);
  // N4 刀：摘掉 leave 路由的 authNovel → A4 红
  const leaveNoAuth = await api("POST", `/api/novels/${BOOK_1}/leave`, {});
  check("A4 未登录不许替别人下架（POST /:id/leave → 401）", leaveNoAuth.status === 401, `status=${leaveNoAuth.status}`);
  // N5 刀：摘掉单章路由的 authNovel → A5 红
  const oneNoAuth = await api("GET", `/api/novels/${BOOK_1}/chapters/0`);
  check("A5 未登录不许按章号取正文（GET /:id/chapters/:index → 401）", oneNoAuth.status === 401, `status=${oneNoAuth.status}`);

  // 对照臂：`/api/novels/:id` 是**公开**的（只回元数据与章标题，正文另挂闸门）。
  // 这一条钉的是"公开面不许被顺手加上闸门"——否则上传后别人连书名都看不到，补传就找不到母书。
  // 先传一本再验（此时前面那几发 401 都没落库，库还是空的）
  const up = await api("POST", "/api/novels", bookBody(BOOK_1, "探针之书", { contentHash: HASH_A }), aliceToken);
  check("前置条件：合法上传返回 200 且 novelId 就是客户端带来的那个 id",
    up.status === 200 && up.json?.novelId === BOOK_1, `status=${up.status} novelId=${up.json?.novelId}`);
  const metaNoAuth = await api("GET", `/api/novels/${BOOK_1}`);
  check("A6 对照：GET /:id 是公开的（不发 token 也 200，补传方拿它找母书）",
    metaNoAuth.status === 200, `status=${metaNoAuth.status}`);

  // ── B. 上传路由的入参闸门与 id 归属 ──
  const noChapters = await api("POST", "/api/novels", { novel: bookBody(BOOK_2, "没有正文").novel }, aliceToken);
  check("B1 少带 chapters 时 400（不许走进 insertChapters 的 map 崩掉）", noChapters.status === 400, `status=${noChapters.status}`);
  const noNovel = await api("POST", "/api/novels", { chapters: bookBody(BOOK_2, "没有主体").chapters }, aliceToken);
  check("B2 少带 novel 时 400", noNovel.status === 400, `status=${noNovel.status}`);
  // N6 刀：把 `const novelId = novel.id || crypto.randomUUID();` 改成永远 `crypto.randomUUID()` → B3 红
  const noIdBody = bookBody("placeholder", "服务端自己给号");
  delete noIdBody.novel.id;
  const serverId = await api("POST", "/api/novels", noIdBody, aliceToken);
  const sid = serverId.json?.novelId;
  check("B3 不带客户端 id 时由服务端生成一个非空 id（且不是空串/undefined）",
    serverId.status === 200 && typeof sid === "string" && sid.length > 0 && sid !== "undefined",
    `status=${serverId.status} novelId=${JSON.stringify(sid)}`);
  const foreign = await api("GET", `/api/novels/${sid}`);
  check("B3b 服务端生成的 id 落得住（能按它读回这本）", foreign.status === 200 && foreign.json?.novel?.title === "服务端自己给号",
    `status=${foreign.status} title=${foreign.json?.novel?.title}`);

  // ── C. 指纹那一格：经路由透传 sanitizeContentHash + fill-once ──
  // N7 刀：`contentHash: sanitizeContentHash(novel.contentHash)` 改成 `contentHash: novel.contentHash` → C2 红
  const meta1 = await api("GET", `/api/novels/${BOOK_1}`);
  check("C1 合法 64 位十六位指纹原样落库并读得回",
    meta1.json?.novel?.contentHash === HASH_A, `contentHash=${meta1.json?.novel?.contentHash}`);

  const junk = await api("POST", "/api/novels", bookBody(BOOK_2, "垃圾指纹", { contentHash: "NOT-A-HASH" }), aliceToken);
  check("C2 非 64hex 的指纹落 NULL，不许把半截字符串存成身份",
    junk.status === 200 && (await api("GET", `/api/novels/${BOOK_2}`)).json?.novel?.contentHash === null,
    `status=${junk.status} contentHash=${(await api("GET", `/api/novels/${BOOK_2}`)).json?.novel?.contentHash}`);

  await api("POST", "/api/novels", bookBody(BOOK_1, "二次上传换个指纹", { contentHash: HASH_B }), aliceToken);
  const afterSecond = await api("GET", `/api/novels/${BOOK_1}`);
  check("C3 fill-once：二次上传带来的另一个指纹不许改写已记下的那一枚",
    afterSecond.json?.novel?.contentHash === HASH_A, `contentHash=${afterSecond.json?.novel?.contentHash}`);

  await api("POST", "/api/novels", bookBody(BOOK_1, "三次上传空指纹", { contentHash: null }), aliceToken);
  const afterThird = await api("GET", `/api/novels/${BOOK_1}`);
  check("C4 空指纹也不许把已记下的那枚抹掉（fill-once 的另一个方向）",
    afterThird.json?.novel?.contentHash === HASH_A, `contentHash=${afterThird.json?.novel?.contentHash}`);
  check("C5 二次上传不许改写标题元数据（以后到那次为准）",
    afterThird.json?.novel?.title === "三次上传空指纹", `title=${afterThird.json?.novel?.title}`);

  // ── D. 读取面：列表白名单、详情结构、正文只在挂闸门那两只端点上 ──
  const list = await api("GET", "/api/novels");
  const listed = Array.isArray(list.json) ? list.json.find((n) => n.id === BOOK_1) : null;
  check("D1 列表 200 且白名单字段真带得出（fileName/fileFormat/totalChars/chapterCount/contentHash）",
    list.status === 200 && listed
      && listed.fileName === "probe.txt" && listed.fileFormat === "txt"
      && listed.totalChars === 5 && listed.chapterCount === 2 && listed.contentHash === HASH_A,
    `status=${list.status} 命中=${JSON.stringify(listed)}`);

  const missing = await api("GET", "/api/novels/no-such-book");
  check("D2 未知 id 时 404（不是 200 空壳）", missing.status === 404, `status=${missing.status}`);

  // N8 刀：详情路由 `db.getChapterList` 改成 `db.getAllChapters` → D3 红（正文跟着标题一起下发）
  const detail = await api("GET", `/api/novels/${BOOK_1}`);
  const dChaps = detail.json?.chapters ?? [];
  check("D3 详情里章节只有标题、没有正文（正文得走挂闸门的那两只端点）",
    detail.status === 200 && dChaps.length === 2
      && dChaps.every((c) => c.title && !("content" in c)),
    `chapters=${JSON.stringify(dChaps).slice(0, 160)}`);

  const fullChaps = await api("GET", `/api/novels/${BOOK_1}/chapters`, undefined, aliceToken);
  check("D4 带 token 拉整本：两章都带正文，且按 index 排好",
    fullChaps.status === 200 && Array.isArray(fullChaps.json) && fullChaps.json.length === 2
      && fullChaps.json[0].content === "甲甲甲" && fullChaps.json[1].content === "乙乙",
    `status=${fullChaps.status} ${JSON.stringify(fullChaps.json)?.slice(0, 160)}`);

  const oneCh = await api("GET", `/api/novels/${BOOK_1}/chapters/1`, undefined, aliceToken);
  check("D5 单章端点按 index 命中该章正文", oneCh.status === 200 && oneCh.json?.content === "乙乙",
    `status=${oneCh.status} content=${oneCh.json?.content}`);
  const noCh = await api("GET", `/api/novels/${BOOK_1}/chapters/9`, undefined, aliceToken);
  check("D5b 章号不存在时 404（不是 200 空壳）", noCh.status === 404, `status=${noCh.status}`);

  // ── E. join / leave：按人记账，且不许碰别人那一格 ──
  const joinGhost = await api("POST", "/api/novels/no-such-book/join", {}, aliceToken);
  check("E1 join 一本不存在的书 → 404（不许凭空建一条 user_novels）", joinGhost.status === 404, `status=${joinGhost.status}`);

  const joinAlice = await api("POST", `/api/novels/${BOOK_1}/join`, {}, aliceToken);
  check("E2 alice join 成功（200 ok:true）", joinAlice.status === 200 && joinAlice.json?.ok === true,
    `status=${joinAlice.status} body=${JSON.stringify(joinAlice.json)}`);
  const joinBob = await api("POST", `/api/novels/${BOOK_1}/join`, {}, bobToken);
  // 身份只认 token（2026-10-15 审查 ②）：列表路由不再认 `?username=`，所以这两发各带自己的令牌
  const listAlice = (await api("GET", "/api/novels", undefined, aliceToken)).json ?? [];
  const listBob = (await api("GET", "/api/novels", undefined, bobToken)).json ?? [];
  const rowOf = (arr) => arr.find((n) => n.id === BOOK_1);
  check("E3 加入是**按人**记的：alice 与 bob 各自那一发 join 只改自己那一格",
    joinBob.status === 200 && rowOf(listAlice)?.joined === true && rowOf(listBob)?.joined === true,
    `alice.joined=${rowOf(listAlice)?.joined} bob.joined=${rowOf(listBob)?.joined}`);

  // N8b 刀：leave 路由 `db.leaveNovel(req._username, ...)` 改成 `db.deleteNovel(req.params.id)` → E4/E5 红
  // （跨用户红线：alice 下架不许把 bob 那一格、以及书本身一起带走）
  const leaveAlice = await api("POST", `/api/novels/${BOOK_1}/leave`, {}, aliceToken);
  const listAlice2 = (await api("GET", "/api/novels", undefined, aliceToken)).json ?? [];
  const listBob2 = (await api("GET", "/api/novels", undefined, bobToken)).json ?? [];
  check("E4 alice 下架只摘自己那一格：alice.joined 变 false，bob 那格不受动",
    leaveAlice.status === 200 && rowOf(listAlice2)?.joined === false && rowOf(listBob2)?.joined === true,
    `alice.joined=${rowOf(listAlice2)?.joined} bob.joined=${rowOf(listBob2)?.joined}`);
  const stillThere = await api("GET", `/api/novels/${BOOK_1}`);
  check("E5 leave 不舍得删书：这本本身还在（别人书架上那本不许被连带干掉）",
    stillThere.status === 200, `status=${stillThere.status}`);

  // ── F. 重传 / 未知 id / 错误码透传 / 限流（第四轮补，2026-10-15）──
  // F1 刀：`insertChapters` 摘掉"先删该书旧章"那一句 → F1 红（复演读数：3 章重传成 1 章后仍数到 3 条）
  const shrink = bookBody(BOOK_1, "缩水重传");
  shrink.chapters = [bookBody(BOOK_1, "x").chapters[0]];
  shrink.novel.chapterCount = 1;
  await api("POST", "/api/novels", shrink, aliceToken);
  const afterShrink = await api("GET", `/api/novels/${BOOK_1}/chapters`, undefined, aliceToken);
  check("F1 同 id 重传且章变少时旧章不残留（本应只剩 1 条）",
    Array.isArray(afterShrink.json) && afterShrink.json.length === 1,
    `chapters=${Array.isArray(afterShrink.json) ? afterShrink.json.length : `status=${afterShrink.status}`}`);

  // F2 刀：`/chapters` 里摘掉那一次 `db.getNovel` 存在性判断 → F2 红（回 200 空数组）
  const ghostCh = await api("GET", "/api/novels/no-such-book/chapters", undefined, aliceToken);
  check("F2 未知 id 拉正文 → 404（不是 200 空壳，别让客户端把「查无此书」读成「这本书 0 章」）",
    ghostCh.status === 404, `status=${ghostCh.status}`);

  // F3 刀：全局错误处理器改回 `res.status(500)` → F3 红
  const badJson = await fetch(`${base}/api/novels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
    body: "{",
  });
  check("F3 畸形 JSON 回 400（错误处理器透传 err.status，不许一律 500）",
    badJson.status === 400, `status=${badJson.status}`);

  // F4 刀：上传路由 `res.json(hashDropped ? … : …)` 改回 `res.json({ ok: true, novelId })` → F5 红
  const junkUp = await api("POST", "/api/novels", bookBody("probe-book-junk", "坏指纹上传", { contentHash: "NOT-A-HASH" }), aliceToken);
  check("F5 指纹没被收下时回执要带 hashDropped（不许静默丢弃）",
    junkUp.status === 200 && junkUp.json?.hashDropped === true, `status=${junkUp.status} body=${JSON.stringify(junkUp.json)}`);
  const goodUp = await api("POST", "/api/novels", bookBody("probe-book-good", "好指纹上传", { contentHash: HASH_B }), aliceToken);
  check("F5b 对照：指纹收下时不带 hashDropped（不许多喊）",
    goodUp.status === 200 && !("hashDropped" in (goodUp.json ?? {})), `body=${JSON.stringify(goodUp.json)}`);

  // F7 刀：上传路由改回"采纳客户端给的章节 id"（`id: ch.id || ...`）→ F7 红
  // （真打读数：bob 冒用 alice 那本的章节 id 上传 ⇒ alice 那本 2 章变 1 章）
  await api("POST", "/api/novels", bookBody(BOOK_1, "被抢的那本"), aliceToken);
  const beforeA = await api("GET", `/api/novels/${BOOK_1}/chapters`, undefined, aliceToken);
  const stealBody = bookBody("probe-book-steal", "抢章的书");
  stealBody.chapters = [{ ...stealBody.chapters[0], id: `${BOOK_1}-ch0` }];
  await api("POST", "/api/novels", stealBody, bobToken);
  const afterA = await api("GET", `/api/novels/${BOOK_1}/chapters`, undefined, aliceToken);
  const afterSteal = await api("GET", "/api/novels/probe-book-steal/chapters", undefined, bobToken);
  check("F7 别人拿我这本书的章节 id 上传，不许把我的章抢走（章 id 由服务端按本书生成）",
    Array.isArray(afterA.json) && Array.isArray(beforeA.json)
      && afterA.json.length === beforeA.json.length && afterA.json.length > 0
      && afterSteal.json?.[0]?.id === "probe-book-steal-ch0",
    `alice 那本 ${beforeA.json?.length}→${afterA.json?.length} 章；bob 那本首章 id=${afterSteal.json?.[0]?.id}`);

  // F8 刀：列表路由改回认 `req.query.username` → F8 红
  // （真打读数：bob 拿自己的令牌问 `?username=alice`，读回的是 alice 的 joined=true）
  await api("POST", "/api/novels", bookBody("probe-book-lst", "只给 alice 上架的那本"), aliceToken);
  await api("POST", "/api/novels/probe-book-lst/join", {}, aliceToken);
  const bobPeek = await api("GET", "/api/novels?username=probe-novels-alice", undefined, bobToken);
  const bobRow = (bobPeek.json ?? []).find((n) => n.id === "probe-book-lst");
  const anonPeek = await api("GET", "/api/novels?username=probe-novels-alice");
  const anonRow = (anonPeek.json ?? []).find((n) => n.id === "probe-book-lst");
  check("F8 书架列表的身份只认 token：拿 bob 的令牌问 alice 的名字，读到的必须是 bob 的状态（false）；未登录则连 joined 位都没有",
    bobRow?.joined === false && anonRow?.joined === undefined,
    `bob 读到 joined=${bobRow?.joined}；未登录读到 joined=${anonRow?.joined}`);

  // ── G. 补指纹那一格（PATCH /api/novels/:id/hash，2026-10-15 第五轮「补指纹升级」块 2）──
  // 为什么要有这一条端点：老书（指纹功能上线之前导的）在本机与后端两处都没有 `content_hash`，
  // 而这一格是**别的设备**按内容认这本的唯一凭据（客户端只在自己那一行上补得动）。
  // 三条形状各自对应一把刀：
  //   KG1 路由里摘掉 `AND (content_hash IS NULL OR content_hash = '')` → G2 红（fill-once 被破坏）
  //   KG2 路由里摘掉 `sanitizeContentHash` 那道形状校验        → G1 红（脏形状落库）
  //   KG3 路由里摘掉 `authNovel`                              → G3 红
  // G1 与 G2 各自用一本书：同一本上先落一枚脏值会把 G2 那一幕的起点带坏
  // （KG2 那把刀实测：脏值落进 G1 那本之后 G1／G2 一起红，账就分不清是谁的牙了）。
  await api("POST", "/api/novels", bookBody("probe-book-nohash", "没指纹那本"), aliceToken);
  await api("POST", "/api/novels", bookBody("probe-book-nohash2", "没指纹那本之二"), aliceToken);
  const hashBeforePatch = (await api("GET", "/api/novels/probe-book-nohash")).json?.novel?.contentHash;
  const junkPatch = await api("PATCH", "/api/novels/probe-book-nohash/hash", { contentHash: "NOT-A-HASH" }, aliceToken);
  const hashAfterJunk = (await api("GET", "/api/novels/probe-book-nohash")).json?.novel?.contentHash;
  check("G1 补指纹只收 sha256 形状：脏形状回 400，且库里那一格一个字没动（不许把半截字符串存成身份）",
    junkPatch.status === 400 && hashBeforePatch === null && hashAfterJunk === null,
    `status=${junkPatch.status} 补前=${hashBeforePatch} 补后=${hashAfterJunk}`);

  const firstPatch = await api("PATCH", "/api/novels/probe-book-nohash2/hash", { contentHash: HASH_A }, aliceToken);
  const hashAfterFirst = (await api("GET", "/api/novels/probe-book-nohash2")).json?.novel?.contentHash;
  const secondPatch = await api("PATCH", "/api/novels/probe-book-nohash2/hash", { contentHash: HASH_B }, aliceToken);
  const hashAfterSecond = (await api("GET", "/api/novels/probe-book-nohash2")).json?.novel?.contentHash;
  check("G2 补指纹是 fill-once：空 → 补上（changed:true）；已有一枚再补另一枚不许改写（changed:false，读回还是原来那枚）",
    firstPatch.status === 200 && firstPatch.json?.changed === true && hashAfterFirst === HASH_A
      && secondPatch.status === 200 && secondPatch.json?.changed === false && hashAfterSecond === HASH_A,
    `第一次=${JSON.stringify(firstPatch.json)} 读回=${hashAfterFirst}；第二次=${JSON.stringify(secondPatch.json)} 读回=${hashAfterSecond}`);

  const anonPatch = await api("PATCH", "/api/novels/probe-book-nohash/hash", { contentHash: HASH_B });
  check("G3 未登录不许补指纹（PATCH → 401）", anonPatch.status === 401, `status=${anonPatch.status}`);

  // ── H. 管理页只读盘点（第五轮块 4）──
  // 这一格为什么在这支探针里：管理页那一档 e2e（`e2e/specs-admin/`）伺服的是 `server/admin.html`
  // ＋**假管理端点**（`e2e/serve-admin.mjs`），它判得到"页面那一行摆出来没有"，
  // **判不到真后端那句 SQL**。所以真 SQL 在这儿判。
  // 到这一步为止**恰好三本**有指纹：`probe-book-1`（C 组那次带 HASH_A 的上传）、`probe-book-good`
  // （F5b 带 HASH_B）、`probe-book-nohash2`（G2 补上的 HASH_A）；其余（含"坏指纹"那两本）都是空的。
  //   KG4 刀：把那句 `WHERE content_hash IS NULL OR content_hash = ''` 整句摘掉 → H1 红（noHash 变成 total）
  const stats = await api("GET", "/api/admin/novels/stats", undefined, ADMIN_TOKEN);
  check("H1 管理页只读盘点：共 N 本、其中 M 本没有指纹（M 只数那一格空着的，不许把有指纹的算进去）",
    stats.status === 200 && stats.json?.total >= 9 && stats.json?.noHash === stats.json.total - 3,
    `status=${stats.status} total=${stats.json?.total} noHash=${stats.json?.noHash}（这一步应当恰好三本有指纹）`);

  // F6 刀：上传路由摘掉 `rateLimit(...)` → F6 红。§局域网自用模型下它只是"防跑飞"，不是安全闸。
  // （排在最后：这一发会把本 IP 的名额打满，之后的 POST 都会 429）
  let saw429 = false;
  for (let i = 0; i < 135; i++) {
    const r = await api("POST", "/api/novels", {}, aliceToken); // 空体 ⇒ 400，不写库，只占限流名额
    if (r.status === 429) { saw429 = true; break; }
  }
  check("F6 上传端点有每分钟上限（连打会收到 429）", saw429);
} catch (e) {
  check("探针自身没有抛出", false, String(e && e.message ? e.message : e));
} finally {
  tearing = true;
  const exited = await new Promise((resolve) => {
    server.on("exit", (code, signal) => resolve({ code, signal }));
    if (server.killed || server.exitCode !== null) { resolve({ code: server.exitCode, signal: null }); return; }
    server.kill("SIGTERM");
    setTimeout(() => resolve({ code: server.exitCode, signal: "timeout" }), 5000);
  });
  const cleanTeardown = exited.code === 0 || exited.code === null || exited.signal === "SIGTERM";
  check("后端全程未崩溃退出", diedEarly === null && cleanTeardown,
    diedEarly ? `判据跑完之前就退出了 ${JSON.stringify(diedEarly)}` : cleanTeardown ? "" : JSON.stringify(exited));
  check("日志里没有 unhandledRejection / uncaughtException",
    !/unhandledRejection|uncaughtException/.test(logs), logs.match(/(unhandledRejection|uncaughtException).{0,80}/)?.[0] || "");
  fs.rmSync(workDir, { recursive: true, force: true });
}

const failed = results.filter((x) => !x.ok);
console.log(`\n探针结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
