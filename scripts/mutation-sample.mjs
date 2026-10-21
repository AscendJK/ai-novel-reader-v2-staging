#!/usr/bin/env node
/**
 * 变异抽检（mutation sampling）：验证判据**真能红**，而不只是覆盖率数字好看。
 *
 * 做法：对一批核心文件各下一把"小刀"（改一个边界符号／摘一条守卫／从清单里删一枚键），
 * 只跑针对性的测试文件；测试**必须红**（KILLED）。绿＝SURVIVED＝那条行为其实没人守。
 *
 * 纪律（坑账 248/255/291）：
 * - 每把刀先确认原文命中**恰好一次**，否则记 NOT_APPLIED（刀没打在目标上，这一跑作废）。
 * - 行尾无关：按内容匹配，不按行号。
 * - 无论成败，finally 里把原字节写回；最后统一核 sha 与开跑前一致。
 *
 * 用法：node scripts/mutation-sample.mjs   （结果打印；不改仓库里的其他东西）
 * 退出码：0＝全部 KILLED；1＝有 SURVIVED／NOT_APPLIED／INCONCLUSIVE。
 * `INCONCLUSIVE`＝那一跑没跑出结构化结果（超时、起不来、一条用例都没匹配上），**不算杀掉**，
 * 也不许在台账里被念成"KILLED"。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { readVerdict } from "./lib/mutation-verdict.mjs";

const root = path.resolve(import.meta.dirname, "..");
const VITEST = path.join(root, "node_modules", "vitest", "vitest.mjs");

/** @type {{id:string, file:string, desc:string, find:string, replace:string, tests:string[]}[]} */
const MUTATIONS = [
  {
    id: "M1 指纹 fill-once",
    file: "server/database.js",
    desc: "COALESCE(库里那枚, 新来的) 改成直接写新来的（重传可改写指纹）",
    find: "content_hash = COALESCE(novels.content_hash, @contentHash),",
    replace: "content_hash = @contentHash,",
    tests: ["src/sync/__tests__/server-database-crud.test.ts"],
  },
  {
    id: "M2 0 字节闸",
    file: "src/cloud/client.ts",
    desc: "取云正文的 `blob.size === 0` 判失败改成永不判（空书能进导入链）",
    find: "if (blob.size === 0) throw new CloudError",
    replace: "if (false) throw new CloudError",
    tests: ["src/cloud/__tests__/cloud-client-auth.test.ts"],
  },
  {
    id: "M3 取消误判",
    file: "src/agents/utils.ts",
    desc: "isAbortError 的 `signal?.aborted` 早退摘掉",
    find: "  if (signal?.aborted) return true;\n",
    replace: "",
    tests: ["src/agents/__tests__/utils-pure.test.ts"],
  },
  {
    id: "M4 删用户漏账键",
    file: "src/db/repositories.ts",
    desc: "deleteUserData 的账键清单删掉 TTS 断点那枚",
    find: "    `novel-reader-tts-position:${username}`, // TTS 朗读断点（按用户隔离）\n",
    replace: "",
    tests: ["src/db/__tests__/delete-user-data.test.ts"],
  },
  {
    id: "M5 限流边界",
    file: "server/middleware/rateLimit.js",
    desc: "`count > max` 改成 `count >= max`（第 N 发就被拒）",
    find: "if (entry.count > maxPerMinute) {",
    replace: "if (entry.count >= maxPerMinute) {",
    tests: ["src/sync/__tests__/server-rate-limit.test.ts"],
  },
  {
    id: "M6 合并在飞补跑",
    file: "src/cloud/realtime.ts",
    desc: "合并在飞时的 mergePending 补跑摘掉（回到丢门铃的老行为）",
    find: "  if (mergeInFlight) {\n    mergePending = true;\n    return;\n  }",
    replace: "  if (mergeInFlight) {\n    return;\n  }",
    tests: ["src/cloud/__tests__/realtime.test.ts"],
  },
  {
    id: "M7 登录不回滚",
    file: "src/sync/sync-client.ts",
    desc: "rollbackUsernameOnReject 整只改成空操作（被拒名字留给心跳重注册）",
    find: "  private rollbackUsernameOnReject(prevUsername: string | null, attempted: string) {",
    replace: "  private rollbackUsernameOnReject(prevUsername: string | null, attempted: string) {\n    if (true) { void prevUsername; void attempted; return; }",
    tests: ["src/sync/__tests__/sync-client-conflict.test.ts"],
  },
  {
    id: "M8 章节范围过滤",
    file: "src/rag/index.ts",
    desc: "范围检索的 inRange 恒真（只检索第 N–M 章会静默返回全书）",
    find: "  const inRange = (ci?: number) =>\n    !rangeCapable || (typeof ci === \"number\" && ci >= fromChapter && ci <= toChapter);",
    replace: "  const inRange = (_ci?: number) => true;",
    tests: ["src/rag/__tests__/index-main.test.ts"],
  },
  {
    id: "M9 TTS 停止摘回调",
    file: "src/tts/tts-manager.ts",
    desc: "stop() 不再摘 utterance 回调（Firefox cancel 补发 onend 会被当成自然播完）",
    find: "    if (this.utterance) {\n      this.utterance.onstart = null;\n      this.utterance.onend = null;\n      this.utterance.onerror = null;\n      this.utterance.onboundary = null;\n    }",
    replace: "    if (this.utterance) {\n      /* 变异：不摘回调 */\n    }",
    tests: ["src/tts/__tests__/web-speech-engine.test.ts"],
  },
  {
    id: "M11 SVG 转义",
    file: "src/components/map/renderMap.ts",
    desc: "escapeXml 退化成 String（模型输出的地名直接插进 SVG）",
    find: "  return String(value).replace(/[&<>\"']/g, (ch) => XML_ESCAPES[ch]);",
    replace: "  return String(value);",
    tests: ["src/components/map/__tests__/render-map-svg.test.ts"],
  },
  {
    id: "M12 跨页同步补推闸",
    file: "src/components/layout/AppLayout.tsx",
    desc: "onSyncComplete 不再判「已登录且非离线」——离线时也往外推",
    find: "      broadcast.onSyncComplete(() => {\n        if (syncClient.isLoggedIn && !offlineMode) {\n          syncClient.pushNow();\n        }\n      }),",
    replace: "      broadcast.onSyncComplete(() => {\n        syncClient.pushNow();\n      }),",
    tests: ["src/components/layout/__tests__/AppLayout-shell.test.tsx"],
  },
  // M10（broadcast 的 `source === tabId` 自我回声闸）已试过并撤下：BroadcastChannel
  // 规范本就不把消息投回发送频道，那行是防御性的、**不可观测**——摘掉后所有判据照绿，
  // 属"等价变异"，不是判据缺口。别为不可观测的守卫硬凑判据。
];

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 行尾无关（坑 255/291：仓库里 CRLF 与 LF 混着，按内容匹配才不落空） */
const toRegex = (s) => new RegExp(escapeRe(s).replace(/\n/g, "\\r?\\n"), "g");
const results = [];

for (const m of MUTATIONS) {
  const abs = path.join(root, m.file);
  const original = fs.readFileSync(abs);
  const text = original.toString("utf8");
  const re = toRegex(m.find);
  const hits = (text.match(re) ?? []).length;
  if (hits !== 1) {
    results.push({ ...m, outcome: "NOT_APPLIED", detail: `原文命中 ${hits} 次（须恰好 1 次）` });
    continue;
  }
  const mutated = text.replace(re, () => m.replace);
  if (mutated === text) {
    results.push({ ...m, outcome: "NOT_APPLIED", detail: "替换后内容未变化" });
    continue;
  }
  const before = sha(original);
  const jsonFile = path.join(os.tmpdir(), `anr-mutation-${process.pid}-${Date.now()}.json`);
  let verdict;
  try {
    fs.writeFileSync(abs, mutated, "utf8");
    const r = spawnSync(process.execPath, [VITEST, "run", "--reporter=json", `--outputFile=${jsonFile}`, ...m.tests], {
      cwd: root,
      encoding: "utf8",
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: "1" },
    });
    verdict = readVerdict(r, jsonFile);
  } finally {
    fs.writeFileSync(abs, original);
    fs.rmSync(jsonFile, { force: true });
  }
  const after = sha(fs.readFileSync(abs));
  if (before !== after) {
    results.push({ ...m, outcome: "RESTORE_FAILED", detail: "还原后 sha 不一致——立刻停止并人工核对" });
    break;
  }
  results.push({ ...m, ...verdict });
}

console.log("\n== 变异抽检结果 ==");
let bad = 0;
for (const r of results) {
  if (r.outcome !== "KILLED") bad += 1;
  console.log(`${r.outcome.padEnd(13)} ${r.id}  —  ${r.file}`);
  console.log(`              ${r.desc}`);
  if (r.detail) console.log(`              ${r.detail}`);
}
console.log(`\n合计 ${results.length} 把刀：KILLED ${results.filter((r) => r.outcome === "KILLED").length}，其余 ${bad}`);
process.exit(bad === 0 ? 0 : 1);
