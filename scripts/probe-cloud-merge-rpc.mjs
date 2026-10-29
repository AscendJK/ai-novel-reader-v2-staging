#!/usr/bin/env node
/**
 * 真云 merge_cloud_cell 探针（手动跑；需要真账号，**不进 CI**）。
 *
 * 覆盖 2026-10-21 ④ 收口时手写过的几臂，并固化成可复跑脚本：
 *  1. 同一账号两次独立登录（两会话）并发写同一格 ⇒ 两发 200、最终读回两条都在；
 *  2. 匿名（只带 apikey）⇒ 401/403；
 *  3. 坏形状 v=2 ⇒ 4xx 且带 22023，云上那一格不被改坏；
 *  4. 同 id 墓碑更新 ⇒ 最终条目带 deleted；同 payload 重试 ⇒ 条目不重复；
 *  5. 第二身份（cloud_email2，如果有）同 key 写自己那行 ⇒ 看不到第一身份那格；
 *  6. 全程只碰临时锚 `probe-merge-rpc-<ms>`，最后自己删干净并复列 0 行。
 *
 * 2026-10-21 §5c 的 CAS 那一族（`put_cloud_cell_if_newer`）同场验：
 *  7. progress：新戳赢、迟到旧写被拒且**不许改坏云上那一格**；
 *  8. maps 整栈：新戳赢、迟到旧写被拒、**平局保留已有行**（这三形是产品口径，客户端串行给不了）；
 *  9. 设备戳跑到未来 24 小时以上 ⇒ 按到达时刻钳一次（钳过之后"再一小时"那一发仍要能赢）；
 * 10. 形状闸：`notes` 走 CAS、`chapterIndex` 是字符串、栈的 `v` 不是 1，三形都要 4xx 带 22023；
 * 11. 匿名（只带 apikey）打 CAS ⇒ 不许 200（函数对 anon 没有 execute）。
 * 12. 合并腿（§5b `merge_cloud_cell`）也钳条目/行上的 >24h 未来戳（2026-10-21 制作人拍「甲」）：
 *     先写一枚未来 30 天的条目 ⇒ 读回那把戳必须已被钳到到达时刻；随后同一 id 的正常编辑必须赢。
 *     **旧云（没重跑建库脚本）会在这一臂红**（`CLAMP_NOT_APPLIED`），那是设计上的硬失败：
 *     不钳的话那一格被一枚走到未来的设备钟毒死，谁也改不动，取回还会把本机编辑盖掉。
 *
 * 凭据来源：`ANR_CLOUD_URL` / `ANR_CLOUD_KEY` / `ANR_CLOUD_EMAIL` / `ANR_CLOUD_PASSWORD`
 * （以及可选的 `ANR_CLOUD_EMAIL2` / `ANR_CLOUD_PASSWORD2`）；没给就读取
 * `ANR_CLOUD_KEY_FILE`（默认 `~/.anr-key-supabase.txt`，前三行裸值 URL/key、后面 k=v）。
 * 脚本**不打印** URL、key、邮箱、密码、token；失败只打印状态码与脱敏后的原因。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEY_FILE = process.env.ANR_CLOUD_KEY_FILE || path.join(os.homedir(), ".anr-key-supabase.txt");
const TIMEOUT_MS = 20_000;

function loadConfig() {
  const env = process.env;
  if (env.ANR_CLOUD_URL && env.ANR_CLOUD_KEY && env.ANR_CLOUD_EMAIL && env.ANR_CLOUD_PASSWORD) {
    return {
      url: env.ANR_CLOUD_URL,
      key: env.ANR_CLOUD_KEY,
      email: env.ANR_CLOUD_EMAIL,
      password: env.ANR_CLOUD_PASSWORD,
      email2: env.ANR_CLOUD_EMAIL2,
      password2: env.ANR_CLOUD_PASSWORD2,
    };
  }
  if (!fs.existsSync(KEY_FILE)) return null;
  const lines = fs.readFileSync(KEY_FILE, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const raw = lines.filter((l) => !l.includes("="));
  const kv = Object.fromEntries(
    lines.filter((l) => l.includes("=")).map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
  );
  return {
    url: kv.cloud_url || raw[0],
    key: kv.cloud_key || raw[1],
    email: kv.cloud_email,
    password: kv.cloud_password,
    email2: kv.cloud_email2,
    password2: kv.cloud_password2,
  };
}

const fail = (message) => {
  throw new Error(message);
};
const idList = (items) => (items ?? []).map((i) => i.id).sort().join(",");

const cfg = loadConfig();
if (!cfg?.url || !cfg.key || !cfg.email || !cfg.password) {
  console.log("CONFIG_MISSING（需要 ANR_CLOUD_* 或 key 文件）");
  process.exit(1);
}
const BASE = String(cfg.url).replace(/\/+$/, "");

async function request(pathname, { token, method = "GET", body, headers = {} } = {}) {
  const h = { apikey: cfg.key, ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* 原文 */ }
  return { status: res.status, body: parsed };
}

async function signIn(email, password, label) {
  const r = await request("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: { email, password },
    headers: { "Content-Type": "application/json" },
  });
  if (r.status !== 200 || !r.body?.access_token || !r.body?.user?.id) {
    fail(`${label}_SIGNIN_${r.status}`);
  }
  return { token: r.body.access_token, sub: r.body.user.id };
}

async function listOwn(token, ownerId, anchor) {
  return readKind(token, ownerId, "notes", anchor);
}

async function readKind(token, ownerId, kind, anchor) {
  const q = `select=json,updated_at&kind=eq.${kind}&key=eq.${encodeURIComponent(anchor)}&owner_id=eq.${encodeURIComponent(ownerId)}`;
  const r = await request(`/rest/v1/cloud_data?${q}`, { token });
  if (r.status !== 200 || !Array.isArray(r.body)) fail(`READ_${kind}_${r.status}`);
  return r.body;
}

const CLEAN_KINDS = ["notes", "progress", "maps"];

async function cleanupKind(token, ownerId, kind, anchor) {
  const q = `kind=eq.${kind}&key=eq.${encodeURIComponent(anchor)}&owner_id=eq.${encodeURIComponent(ownerId)}`;
  const del = await request(`/rest/v1/cloud_data?${q}`, {
    method: "DELETE",
    token,
    headers: { Prefer: "return=representation" },
  });
  const left = await readKind(token, ownerId, kind, anchor);
  return { delOk: del.status >= 200 && del.status < 300, left: left.length };
}

const anchor = `probe-merge-rpc-${Date.now()}`;
/** 钳未来戳那一臂单独一格：清账要连它一起删（坑 328：删除与复列必须同集合） */
const clampKey = `${anchor}-clamp`;
const now = Date.now();
const item = (id, ms, extra = {}) => ({
  id, chapterIndex: null, chapterTitle: "", content: `probe ${id}`, createdAt: ms, updatedAt: ms, ...extra,
});
const rpcBody = (items) => ({
  p_kind: "notes",
  p_key: anchor,
  p_json: { v: 1, items },
  p_updated_at: new Date(now + 1000).toISOString(),
});
const sessions = [];

try {
  const a = await signIn(cfg.email, cfg.password, "A");
  const a2 = await signIn(cfg.email, cfg.password, "A2");
  sessions.push(a, a2);
  console.log("SIGNIN=ok second_session=ok");

  const [r1, r2] = await Promise.all([
    request("/rest/v1/rpc/merge_cloud_cell", { method: "POST", token: a.token, body: rpcBody([item("rpc-a", now)]) }),
    request("/rest/v1/rpc/merge_cloud_cell", { method: "POST", token: a2.token, body: rpcBody([item("rpc-b", now + 1)]) }),
  ]);
  if (r1.status !== 200 || r2.status !== 200) {
    // 缺函数＝404 PGRST202；给一句可行动的，不把整段错误糊上来
    const missing = [r1, r2].some((x) => x.status === 404 && JSON.stringify(x.body).includes("PGRST202"));
    fail(missing ? "RPC_MISSING（先重跑最新建库脚本）" : `RPC_${r1.status}/${r2.status}`);
  }
  console.log(`RPC=200/200 RPC1=${idList(r1.body?.items) || "-"} RPC2=${idList(r2.body?.items) || "-"}`);

  const rows = await listOwn(a.token, a.sub, anchor);
  const ids = idList(rows[0]?.json?.items);
  if (ids !== "rpc-a,rpc-b") fail(`FINAL_READ_${ids || "EMPTY"}`);
  console.log(`FINAL_READ=200 ITEMS=${ids}`);

  const anon = await request("/rest/v1/rpc/merge_cloud_cell", {
    method: "POST",
    body: rpcBody([item("anon", now)]),
  });
  if (anon.status === 200) fail("ANON_EXECUTED");
  console.log(`ANON=${anon.status}`);

  const bad = await request("/rest/v1/rpc/merge_cloud_cell", {
    method: "POST",
    token: a.token,
    body: { ...rpcBody([]), p_json: { v: 2, items: [] } },
  });
  const badText = JSON.stringify(bad.body);
  if (bad.status < 400 || !badText.includes("22023")) fail(`BAD_SHAPE_${bad.status}`);
  console.log(`BAD_SHAPE=${bad.status} CODE=22023`);

  const casBody = (chapterIndex, at) => ({
    p_kind: "progress",
    p_key: anchor,
    p_json: { chapterIndex },
    p_updated_at: new Date(at).toISOString(),
    p_deleted: false,
  });
  const casNew = await request("/rest/v1/rpc/put_cloud_cell_if_newer", {
    method: "POST", token: a.token, body: casBody(2, now - 2000),
  });
  if (casNew.status === 404 && JSON.stringify(casNew.body).includes("PGRST202")) {
    fail("CAS_RPC_MISSING（先重跑最新建库脚本）");
  }
  if (casNew.status !== 200 || casNew.body?.won !== true) fail(`CAS_NEW_${casNew.status}`);
  const casOld = await request("/rest/v1/rpc/put_cloud_cell_if_newer", {
    method: "POST", token: a.token, body: casBody(1, now - 5000),
  });
  if (casOld.status !== 200 || casOld.body?.won !== false) fail(`CAS_OLD_${casOld.status}`);
  if ((casOld.body?.json?.chapterIndex ?? -1) !== 2) fail("CAS_OLD_OVERWROTE");
  console.log("CAS=ok new_won_old_rejected");

  const CAS = "/rest/v1/rpc/put_cloud_cell_if_newer";
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const stackBody = (data, at) => ({
    p_kind: "maps",
    p_key: anchor,
    p_json: { v: 1, data, updatedAt: at },
    p_updated_at: new Date(at).toISOString(),
    p_deleted: false,
  });

  const stackNew = await request(CAS, { method: "POST", token: a.token, body: stackBody({ nodes: ["first"] }, now - 2000) });
  if (stackNew.status !== 200 || stackNew.body?.won !== true) fail(`CAS_STACK_NEW_${stackNew.status}`);
  const stackLate = await request(CAS, { method: "POST", token: a.token, body: stackBody({ nodes: ["late"] }, now - 9000) });
  if (stackLate.status !== 200 || stackLate.body?.won !== false) fail(`CAS_STACK_LATE_${stackLate.status}`);
  if (JSON.stringify(stackLate.body?.json?.data) !== JSON.stringify({ nodes: ["first"] })) fail("CAS_STACK_LATE_OVERWROTE");
  const stackTie = await request(CAS, { method: "POST", token: a.token, body: stackBody({ nodes: ["tie"] }, now - 2000) });
  if (stackTie.status !== 200 || stackTie.body?.won !== false) fail(`CAS_STACK_TIE_${stackTie.status}`);
  if (JSON.stringify(stackTie.body?.json?.data) !== JSON.stringify({ nodes: ["first"] })) fail("CAS_STACK_TIE_OVERWROTE");
  const stackRow = (await readKind(a.token, a.sub, "maps", anchor))[0];
  if (JSON.stringify(stackRow?.json?.data) !== JSON.stringify({ nodes: ["first"] })) fail("CAS_STACK_FINAL_READ");
  console.log("CAS_STACK=ok new_won_late_rejected_tie_kept");

  const far = await request(CAS, { method: "POST", token: a.token, body: casBody(7, now + 30 * DAY) });
  if (far.status !== 200 || far.body?.won !== true) fail(`CAS_FUTURE_${far.status}`);
  // 第八轮 P2：NaN 收口——缺字段时 Date.parse(undefined)=NaN、`>` 恒 false，臂静默绿
  //（d79072a 的提交说明声称改了这里但实际只改了 probe-longtext）。取「!(<=)」：NaN 也算失败。
  if (!(Date.parse(String(far.body?.updated_at)) <= now + 2 * DAY)) fail(`CAS_FUTURE_NOT_CLAMPED stored=${far.body?.updated_at}`);
  const afterClamp = await request(CAS, { method: "POST", token: a.token, body: casBody(8, now + HOUR) });
  if (afterClamp.status !== 200 || afterClamp.body?.won !== true) fail(`CAS_AFTER_CLAMP_${afterClamp.status}`);
  console.log(`CAS_CLAMP=ok stored=${far.body?.updated_at} then_+1h_won`);

  const shapeArms = [
    ["NOTES_VIA_CAS", { p_kind: "notes", p_key: anchor, p_json: { v: 1, items: [] }, p_updated_at: new Date(now).toISOString() }],
    ["PROGRESS_STRING", { ...casBody(1, now), p_json: { chapterIndex: "1" } }],
    ["STACK_V2", { ...stackBody({ nodes: [] }, now), p_json: { v: 2, data: {}, updatedAt: now } }],
  ];
  for (const [label, body] of shapeArms) {
    const r = await request(CAS, { method: "POST", token: a.token, body });
    if (r.status < 400 || !JSON.stringify(r.body).includes("22023")) fail(`SHAPE_${label}_${r.status}`);
  }
  console.log("CAS_SHAPE=3_rejected");

  const anonCas = await request(CAS, { method: "POST", body: casBody(1, now) });
  if (anonCas.status === 200) fail("CAS_ANON_EXECUTED");
  console.log(`CAS_ANON=${anonCas.status}`);

  // 12. 合并腿（§5b）也钳 >24h 的未来戳——放在 CAS 那一族之后，这样旧云仍能拿到上面那些读数，
  //     只在最后这一臂硬失败（制作人拍「甲」：§5b 与 §5c 用同一把尺）
  const DAY_MS = 86_400_000;
  const clampWrite = await request("/rest/v1/rpc/merge_cloud_cell", {
    method: "POST",
    token: a.token,
    body: { ...rpcBody([item("clamp-x", now + 30 * DAY_MS)]), p_key: clampKey },
  });
  if (clampWrite.status !== 200) fail(`CLAMP_WRITE_${clampWrite.status}`);
  const stampedItem = (clampWrite.body?.items ?? []).find((i) => i.id === "clamp-x");
  if (!stampedItem || !(Number(stampedItem.updatedAt) <= now + DAY_MS)) {
    fail(`CLAMP_NOT_APPLIED updatedAt=${stampedItem?.updatedAt ?? "缺条目"}`);
  }
  // 钳完之后同一 id 的正常编辑必须赢——这才是"那一格恢复健康"
  const clampAgain = await request("/rest/v1/rpc/merge_cloud_cell", {
    method: "POST",
    token: a.token,
    body: { ...rpcBody([{ ...item("clamp-x", now + 5 * 60_000), content: "本机这条" }]), p_key: clampKey },
  });
  const clampWinner = (clampAgain.body?.items ?? []).find((i) => i.id === "clamp-x");
  if (clampAgain.status !== 200 || clampWinner?.content !== "本机这条") {
    fail(`CLAMP_NORMAL_WRITE_LOST status=${clampAgain.status} content=${clampWinner?.content ?? "缺条目"}`);
  }
  console.log(`CLAMP=ok dropped_future=${now + 30 * DAY_MS} kept_stamp=${clampWinner?.updatedAt}`);

  const tomb = item("rpc-a", now + 5000, { deleted: now + 5000, content: "probe gone" });
  const tr = await request("/rest/v1/rpc/merge_cloud_cell", { method: "POST", token: a.token, body: rpcBody([tomb]) });
  if (tr.status !== 200) fail(`TOMBSTONE_${tr.status}`);
  const afterTomb = await listOwn(a.token, a.sub, anchor);
  const aItem = (afterTomb[0]?.json?.items ?? []).find((i) => i.id === "rpc-a");
  if (typeof aItem?.deleted !== "number") fail("TOMBSTONE_NOT_APPLIED");
  console.log(`TOMBSTONE=ok deleted=${aItem.deleted}`);

  const retry = await request("/rest/v1/rpc/merge_cloud_cell", { method: "POST", token: a.token, body: rpcBody([tomb]) });
  const afterRetry = await listOwn(a.token, a.sub, anchor);
  const retryItems = afterRetry[0]?.json?.items ?? [];
  if (retry.status !== 200 || retryItems.length !== 2) fail(`RETRY_${retry.status}_COUNT_${retryItems.length}`);
  console.log(`RETRY=ok ITEMS=${retryItems.length}`);

  if (cfg.email2 && cfg.password2) {
    const b = await signIn(cfg.email2, cfg.password2, "B");
    sessions.push(b);
    const br = await request("/rest/v1/rpc/merge_cloud_cell", {
      method: "POST", token: b.token, body: rpcBody([item("rpc-x", now + 2)]),
    });
    if (br.status !== 200) fail(`B_RPC_${br.status}`);
    const bRows = await listOwn(b.token, b.sub, anchor);
    const bIds = idList(bRows[0]?.json?.items);
    if (bIds !== "rpc-x") fail(`B_READ_${bIds || "EMPTY"}`);
    const seesA = await request(
      `/rest/v1/cloud_data?select=key&kind=eq.notes&key=eq.${encodeURIComponent(anchor)}&owner_id=eq.${encodeURIComponent(a.sub)}`,
      { token: b.token },
    );
    if (seesA.status !== 200 || (Array.isArray(seesA.body) && seesA.body.length !== 0)) {
      fail(`RLS_CROSS_USER_${seesA.status}_${Array.isArray(seesA.body) ? seesA.body.length : "?"}`);
    }
    console.log("B=ok B_ITEMS=rpc-x B_SEES_A=0");
  } else {
    console.log("B_SKIPPED（key 文件没有 cloud_email2/cloud_password2）");
  }

  console.log("PROBE_OK");
} catch (e) {
  console.log(`PROBE_FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  const bad = [];
  const CLEAN_KEYS = [anchor, clampKey];
  for (const s of sessions) {
    for (const kind of CLEAN_KINDS) {
      for (const key of CLEAN_KEYS) {
        const tag = `${kind}/${key === clampKey ? "clamp" : "main"}`;
        try {
          const r = await cleanupKind(s.token, s.sub, kind, key);
          if (!r.delOk) bad.push(`${tag}:delete`);
          else if (r.left !== 0) bad.push(`${tag}:left=${r.left}`);
        } catch {
          bad.push(`${tag}:error`);
        }
      }
    }
  }
  console.log(bad.length === 0
    ? `CLEANUP=ok SESSIONS=${sessions.length} KINDS=${CLEAN_KINDS.length} KEYS=${CLEAN_KEYS.length}`
    : `CLEANUP=FAIL ${bad.join(" ")}`);
  if (bad.length > 0) process.exitCode = 1;
}
