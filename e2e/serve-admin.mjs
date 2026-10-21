/**
 * 为什么单独起这一只伺服：`/admin` 是后端 Express 发的（`server/index.js:71-73`），
 * 而浏览器主档跑的是 vite dev——那一档里 `/admin` 根本不存在。所以管理页的判据需要自己的 origin。
 *
 * 分工点名（别拿它当端到端）：这一只只伺服 `server/admin.html` ＋假的管理端点，
 * 判据钉的是**这一页自己的 JS 干了什么**——确认框给不给、取消时那一发出去没有、失败时说哪句、
 * 有没有把东西落到浏览器存储里。真后端那套契约由服务端探针那一档管（`scripts/probe-*.mjs`）。
 *
 * 现场按 **bearer token 分份**：管理页把 `?token=` 原样带进每个请求的 `Authorization` 头
 * （`admin.html:67,76-78`），所以每条用例用自己的 token 就自动拿到一份互不干扰的书单。
 * 这不是省事——上一版共用一份全局现场时，前一条用例删掉的书会串到后一条的"第一行"上，
 * 判据红在别人的动作上（并发跑与串档跑都出现过）。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = path.join(ROOT, "server", "admin.html");
const PORT = Number(process.env.E2E_ADMIN_PORT ?? 5276);

const seed = () => [
  // nv-01 带指纹、nv-02／nv-03 不带：块 4 那一行只读盘点要有个"有带、有不带"的对照（全带或全不带都判不出分不分）
  { id: "nv-01", title: "《萧十一郎》", author: "古龙", fileFormat: "txt", chapterCount: 1, totalChars: 703145, joinCount: 2, contentHash: HASH_A, createdAt: Date.parse("2026-03-01"), ragIndices: [{ engine: "Xenova/bge-small-zh-v1.5", status: "ready", chunkCount: 1200, dim: 512, buildTime: 41000 }] },
  { id: "nv-02", title: "测试书乙", author: null, fileFormat: "epub", chapterCount: 12, totalChars: 2097152, joinCount: 0, createdAt: Date.parse("2026-04-02"), ragIndices: [{ engine: "tfidf", status: "building", chunkCount: 0 }] },
  // nv-03 的两格故意不是数字：上传端点不校验形状，管理页必须把它们当字面量显示，不许执行。
  // 判据 AD10 靠这两格；改回数字就等于把那条判据的现场撤了。
  { id: "nv-03", title: "测试书丙", author: "某人", fileFormat: "txt", chapterCount: '<img src=x onerror="window.__adminXss=1">', totalChars: '<img src=y onerror="window.__adminXss=2">', joinCount: 1, createdAt: Date.parse("2026-05-03"), ragIndices: [] },
];

/**
 * 假云端（`/cloud/*`）：形状照 10-08 深夜～10-09 在真云上抄回来的读数写，不是编的——
 * 认证走 `POST /auth/v1/token?grant_type=password`，目录行走 PostgREST 的 `select=/DELETE ?col=eq.`，
 * 原文走 `/storage/v1/object/<桶>/<整段路径>`；**同路径不存在时删除回的是 HTTP 400＋正文里 404 NoSuchKey**
 * （不是 404，这条在文档 §31 里量过），行级安全拒绝回 403 带 `row-level security`。
 * 管理员身份看的是 `user.app_metadata.role`（顶层 `role` 恒是 authenticated，真云实测）。
 */
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const cloudSeed = () => [
  { content_hash: HASH_A, title: "萧十一郎", author: "古龙", file_name: "萧十一郎.txt", file_format: "txt", size_bytes: 2048576, storage_path: `novels/${HASH_A}.txt`, status: "ok", uploaded_at: "2026-10-09T02:00:00.000Z", owner_id: "2f89c2c8-1111-4444-8888-000000000001" },
  { content_hash: HASH_B, title: "测试书乙", author: null, file_name: "乙.epub", file_format: "epub", size_bytes: 30720, storage_path: `novels/${HASH_B}.epub`, status: "ok", uploaded_at: "2026-10-09T03:00:00.000Z", owner_id: "23dac5b7-1111-4444-8888-000000000002" },
];
/**
 * 五类小数据那张表（`public.cloud_data`，主键 `(owner_id,kind,key)`）。
 * 现场照 10-09 夜他真云七臂的读数演（文档 §38.4 与 §41.3），四格是要害：
 *  - 每人一格：甲／乙两枚 `owner_id` 各占自己的行，家人之间读不到（丁2）；
 *  - 软删不消失：`deleted=true` 那一行仍列得出来，只是翻了那一格（㉝ 五类＝本人软删）；
 *  - 两把戳：`updated_at`＝设备那把、`arrived_at`＝云端盖的那把，㉛ 的离谱臂靠这两列的差；
 *  - `key` 是内容指纹（进度那一类用 `content_hash`），不是本机会变的 UUID。
 */
const OWNER_JIA = "2f89c2c8-1111-4444-8888-000000000001";
const OWNER_YI = "23dac5b7-1111-4444-8888-000000000002";
const OWNER_ADMIN = "26254d52-1111-4444-8888-000000000009";
const HASH_JIA_BOOK = "c".repeat(64);
const dataSeed = () => [
  { owner_id: OWNER_JIA, kind: "progress", key: HASH_JIA_BOOK, json: { chapterIndex: 7, scrollTop: 625 }, updated_at: "2026-10-09T09:00:00.000Z", arrived_at: "2026-10-09T09:00:03.000Z", deleted: false },
  // 原先是 `preferences`（`key: "ui"`）那一格：2026-10-15 口味不上云把它撤了，这一格换成**同一本书的
  // 地图**——时间戳照旧（AC19 要的就是"两把戳差过一天"那一行），于是四格现场与它教的形状一个字没少
  { owner_id: OWNER_JIA, kind: "maps", key: HASH_JIA_BOOK, json: { places: [] }, updated_at: "2026-01-01T00:00:00.000Z", arrived_at: "2026-10-09T09:30:00.000Z", deleted: false },
  { owner_id: OWNER_YI, kind: "notes", key: "n-1", json: { text: "乙的笔记" }, updated_at: "2026-10-08T20:00:00.000Z", arrived_at: "2026-10-08T20:00:02.000Z", deleted: false },
  { owner_id: OWNER_YI, kind: "progress", key: "d".repeat(64), json: { chapterIndex: 2 }, updated_at: "2026-10-08T21:00:00.000Z", arrived_at: "2026-10-08T21:00:01.000Z", deleted: true },
];

const newCloud = () => {
  const rows = cloudSeed();
  return {
    rows,
    data: dataSeed(),
    objects: new Set(rows.map((r) => r.storage_path)),
    role: "admin",
    // 这一页登录的是谁＝假云眼里的那枚 `sub`：管理员与家人的差别只在「能不能删／列别人的那一格」，
    // 形状照 10-09 夜他真云七臂的读数演（文档 §41.3），不是编的。
    caller: OWNER_ADMIN,
    loginStatus: 0,
    token: "",
    log: [],
    tableMissing: false,
    denyObject: false,
    denyRow: false,
    dataTableMissing: false,
    dataGrantMissing: false,
    denyDataDelete: false,
    // 200 但 0 行那一臂：策略没放开时 PostgREST 就是这么回的（HTTP 200＋空列表，不是错误）。
    // AC 里那条"不许把 0 行说成已清理"只能靠它测——`denyDataDelete` 测的是 403 那一形，两形不一样，别合用。
    dataDeleteEmpty: false,
  };
};

/** token → 这一条用例自己的现场 */
const rooms = new Map();
const room = (tok) => {
  if (!rooms.has(tok)) rooms.set(tok, { novels: seed(), deletes: [], failNextDelete: false, cloud: newCloud() });
  return rooms.get(tok);
};

const readBody = (req) => new Promise((resolve) => {
  let b = "";
  req.on("data", (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on("end", () => resolve(b));
});

const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  // 注意：这里**不**先 decodeURIComponent——引擎名是 `Xenova%2Fbge-small-zh-v1.5` 这样的编码形状，
  // 解码成真斜杠之后正则的 `[^/]+` 就吞不下它（上一版就是这么把删除请求漏给兜底分支的，症状是"点了没记账"）。
  const raw = (req.url || "").split("?")[0];
  const query = (req.url || "").split("?")[1] || "";
  const tok = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "") || "(无 token)";
  // 云端那一腿的 `Authorization` 带的是**假会话**，拿它当现场键会把云端请求分到另一间房（症状：删完复列还是两行）。
  // 所以云地址由用例填成 `…/cloud/<本条的 admin token>`，房间键取那一段——两条腿这才落在同一间房。
  const cloudMatch = raw.match(/^\/cloud\/([^/]+)(\/.*)$/);
  const key = cloudMatch ? decodeURIComponent(cloudMatch[1]) : tok;
  const R = room(key);
  const C = R.cloud;

  if (raw === "/admin" || raw === "/admin/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(fs.readFileSync(PAGE, "utf8"));
  }
  if (raw === "/__probe/reset") { rooms.set(tok, { novels: seed(), deletes: [], failNextDelete: false, cloud: newCloud() }); return json(res, 200, { ok: true }); }
  if (raw === "/__probe/fail-delete") { room(tok).failNextDelete = true; return json(res, 200, { ok: true }); }
  if (raw === "/__probe/state") return json(res, 200, { deletes: room(tok).deletes, ids: room(tok).novels.map((n) => n.id) });

  // 现场开关：{role,loginStatus,tableMissing,denyObject,denyRow,rows,
  //           dataTableMissing,dataGrantMissing,denyDataDelete,data:[行]}
  if (raw === "/__probe/cloud") {
    const cfg = JSON.parse((await readBody(req)) || "{}");
    const st = room(tok).cloud;
    if ("role" in cfg) st.role = cfg.role;
    if ("loginStatus" in cfg) st.loginStatus = cfg.loginStatus;
    if ("tableMissing" in cfg) st.tableMissing = cfg.tableMissing;
    if ("denyObject" in cfg) st.denyObject = cfg.denyObject;
    if ("denyRow" in cfg) st.denyRow = cfg.denyRow;
    if ("dataTableMissing" in cfg) st.dataTableMissing = cfg.dataTableMissing;
    if ("dataGrantMissing" in cfg) st.dataGrantMissing = cfg.dataGrantMissing;
    if ("denyDataDelete" in cfg) st.denyDataDelete = cfg.denyDataDelete;
    if ("dataDeleteEmpty" in cfg) st.dataDeleteEmpty = cfg.dataDeleteEmpty;
    if ("data" in cfg) st.data = cfg.data;
    return json(res, 200, { ok: true });
  }
  if (raw === "/__probe/cloud-state") {
    const st = room(tok).cloud;
    return json(res, 200, {
      hashes: st.rows.map((r) => r.content_hash.slice(0, 1)),
      objects: [...st.objects],
      // 五类那张表的现场按「哪一类／哪一枚锚／谁的格（取 uid 末位）／软删没软删」回——
      // 判据要钉的是**云端侧现场**，不是界面话术（坑 81／86）
      data: st.data.map((r) => `${r.kind}/${String(r.key).slice(0, 1)}@${r.owner_id.slice(-1)}${r.deleted ? "(软删)" : ""}`),
      log: st.log,
      token: st.token,
    });
  }

  // ── 假云端 ──
  if (cloudMatch) {
    const sub = cloudMatch[2];
    C.log.push(`${req.method} ${sub}${query ? "?" + query : ""}`);

    if (sub === "/auth/v1/token" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (C.loginStatus) {
        const code = C.loginStatus;
        C.loginStatus = 0;
        return json(res, code, { error: "invalid_grant", error_description: "Invalid login credentials", message: "Invalid login credentials" });
      }
      if (!body.email || !body.password) return json(res, 400, { message: "缺少邮箱或密码" });
      C.token = "fake-session-" + Math.random().toString(36).slice(2, 10);
      const meta = C.role === "admin" ? { role: "admin" } : {};
      // 登录者是谁＝后面那六道 RLS 形状的闸看的那枚 `sub`（管理员与家人的差别只在「能否列／删别人的那一格」）
      C.caller = C.role === "admin" ? OWNER_ADMIN : OWNER_JIA;
      return json(res, 200, {
        access_token: C.token, refresh_token: "fake-refresh", expires_in: 3600,
        user: { id: C.caller, email: body.email, app_metadata: meta, user_metadata: {}, role: "authenticated" },
      });
    }

    // 三件套里的会话那一枚：没登录／登录过期一律 401（真云实测：匿名读表就是 401）
    const authed = () => {
      if (C.token && String(req.headers.authorization || "").endsWith(C.token)) return true;
      json(res, 401, { message: "JWT not found", code: "42000" });
      return false;
    };

    if (sub === "/rest/v1/cloud_books" && req.method === "GET") {
      if (!authed()) return;
      if (C.tableMissing) return json(res, 404, { code: "PGRST205", message: "Could not find the table 'public.cloud_books' in the schema cache" });
      return json(res, 200, C.rows);
    }
    if (sub === "/rest/v1/cloud_books" && req.method === "DELETE") {
      if (!authed()) return;
      if (C.denyRow) return json(res, 403, { code: "42501", message: `new row violates row-level security policy for table "cloud_books"` });
      const want = decodeURIComponent((query.match(/content_hash=eq\.([^&]+)/) || [])[1] || "");
      const gone = C.rows.filter((r) => r.content_hash === want);
      C.rows = C.rows.filter((r) => r.content_hash !== want);
      const repr = String(req.headers.prefer || "").includes("return=representation");
      return json(res, 200, repr ? gone : []);
    }
    // ── 五类小数据那张表：六道闸的形状照 10-09 夜他真云七臂的读数演（文档 §41.3）──
    //   读＝管理员全量／家人只有自己那一格；删＝同一条口径（甲语义：管理员硬删、本人软删照旧）；
    //   写（insert／update）＝**仍锁 owner**，管理员替谁写、改别人那一格都动不了（固有代价 ③）。
    if (sub === "/rest/v1/cloud_data") {
      if (!authed()) return;
      if (C.dataTableMissing) return json(res, 404, { code: "PGRST205", details: null, hint: null, message: "Could not find the table 'public.cloud_data' in the schema cache" });
      if (C.dataGrantMissing) return json(res, 401, { code: "42501", details: null, hint: "Grant the required privileges to the current role with: GRANT SELECT ON public.cloud_data TO authenticated;", message: "permission denied for table cloud_data" });
      const q1 = (name) => {
        const hit = String(query).split("&").find((p) => p.startsWith(name + "=eq."));
        return hit ? decodeURIComponent(hit.slice(name.length + 4)) : "";
      };
      const isAdmin = C.role === "admin";
      // 管理员今天读不到别人的格＝0 行是**改之前**的形状（§40.1 量到）；这里放开的是读与删两样
      const visible = (r) => isAdmin || r.owner_id === C.caller;
      const match = (r) => visible(r)
        && (!q1("kind") || r.kind === q1("kind"))
        && (!q1("key") || r.key === q1("key"))
        && (!q1("owner_id") || r.owner_id === q1("owner_id"))
        && (!/deleted=is\.false/.test(query) || !r.deleted);
      if (req.method === "GET") return json(res, 200, C.data.filter(match));
      if (req.method === "DELETE") {
        if (C.denyDataDelete) return json(res, 403, { code: "42501", details: null, hint: null, message: 'delete on table "cloud_data" violates row-level security policy for table "cloud_data"' });
        if (C.dataDeleteEmpty) return json(res, 200, String(req.headers.prefer || "").includes("return=representation") ? [] : []);
        const gone = C.data.filter(match);
        C.data = C.data.filter((r) => !match(r));
        return json(res, 200, String(req.headers.prefer || "").includes("return=representation") ? gone : []);
      }
      if (req.method === "PATCH") {
        const body = JSON.parse((await readBody(req)) || "{}");
        // update 策略没开给管理员：别人的那一格改了 0 行（丁3 的真回法：HTTP 200 但空列表）
        const hit = C.data.filter(match);
        if (body && "json" in body) hit.forEach((r) => { r.json = body.json; r.arrived_at = new Date().toISOString(); });
        return json(res, 200, String(req.headers.prefer || "").includes("return=representation") ? hit : []);
      }
      if (req.method === "POST") {
        const sent = JSON.parse((await readBody(req)) || "{}");
        const one = Array.isArray(sent) ? sent[0] : sent;
        // insert 的 WITH CHECK 仍锁 owner：送别人那一格＝403 42501（丁4）
        if (one && one.owner_id && one.owner_id !== C.caller) {
          return json(res, 403, { code: "42501", details: null, hint: null, message: 'new row violates row-level security policy for table "cloud_data"' });
        }
        if (one && !["progress", "notes", "summaries", "maps", "graphs"].includes(one.kind)) {
          return json(res, 400, { code: "23514", details: null, hint: null, message: 'new row for relation "cloud_data" violates check constraint "cloud_data_kind_in"' });
        }
        const full = { updated_at: new Date().toISOString(), deleted: false, ...one, owner_id: C.caller, arrived_at: new Date().toISOString() };
        const at = C.data.findIndex((r) => r.owner_id === C.caller && r.kind === full.kind && r.key === full.key);
        if (at >= 0) C.data[at] = full; else C.data.push(full);
        return json(res, at >= 0 ? 200 : 201, String(req.headers.prefer || "").includes("return=representation") ? [full] : []);
      }
      return json(res, 405, { message: "no cloud_data verb: " + req.method });
    }

    const obj = sub.match(/^\/storage\/v1\/object\/library\/(.+)$/);
    if (obj && req.method === "DELETE") {
      if (!authed()) return;
      if (C.denyObject) return json(res, 403, { statusCode: "403", error: "not_allowed", message: "new row violates row-level security policy" });
      const p = decodeURIComponent(obj[1]);
      if (!C.objects.has(p)) {
        // 真云的回法（文档 §31 复测）：HTTP 400，404 只写在正文里
        return json(res, 400, { statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" });
      }
      C.objects.delete(p);
      return json(res, 200, { Message: "Successfully deleted" });
    }
    return json(res, 404, { message: "no cloud route: " + sub });
  }

  if (!raw.startsWith("/api/admin/")) return json(res, 404, { error: "no route" });
  const api = decodeURIComponent(raw.slice("/api/admin".length));
  const failOnce = () => { if (R.failNextDelete) { R.failNextDelete = false; return true; } return false; };

  if (api === "/stats") return json(res, 200, { userCount: 3, novelCount: R.novels.length, summaryCount: 7, mapCount: 1, graphCount: 1, dbSizeMB: 12.5 });
  if (api === "/novels" && req.method === "GET") return json(res, 200, R.novels);
  // 块 4：只读盘点那一行读的是这一发（真后端那一只由 `server/admin.js` 的 SQL 算，形状照它写）
  if (api === "/novels/stats" && req.method === "GET") {
    return json(res, 200, { total: R.novels.length, noHash: R.novels.filter((n) => !n.contentHash).length });
  }
  if (api === "/users" && req.method === "GET") return json(res, 200, [{ username: "甲", novelCount: 2, lastSeen: Date.now() }]);
  if (api === "/settings" && req.method === "GET") return json(res, 200, { timeout: { perChunkMs: 400, minMs: 60000, maxMs: 900000 } });
  if (api === "/settings/mirror") return json(res, 200, { mirrorHost: "", options: [] });
  if (api === "/backups" && req.method === "GET") return json(res, 200, []);
  if (api === "/backups/config" && req.method === "GET") return json(res, 200, { enabled: false, keep: 7 });

  const rag = api.match(/^\/novels\/([^/]+)\/rag\/(.+)$/);
  if (rag && req.method === "DELETE") {
    R.deletes.push(`rag:${rag[1]}:${rag[2]}`);
    if (failOnce()) return json(res, 500, { error: "boom" });
    const n = R.novels.find((x) => x.id === rag[1]);
    if (n) n.ragIndices = (n.ragIndices || []).filter((ri) => ri.engine !== rag[2]);
    return json(res, 200, { ok: true });
  }
  const one = api.match(/^\/novels\/([^/]+)$/);
  if (one && req.method === "DELETE") {
    R.deletes.push(`novel:${one[1]}`);
    if (failOnce()) return json(res, 500, { error: "boom" });
    R.novels = R.novels.filter((x) => x.id !== one[1]);
    return json(res, 200, { ok: true });
  }
  return json(res, 200, { ok: true });
});

server.listen(PORT, "127.0.0.1", () => console.log(`[serve-admin] http://127.0.0.1:${PORT}/admin`));
