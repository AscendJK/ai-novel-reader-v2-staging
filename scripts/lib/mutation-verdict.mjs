/**
 * 变异抽检的判定函数（从 `scripts/mutation-sample.mjs` 抽出，好让它自己有用例）。
 *
 * 旧判定是 `exitCode === 0 ? "SURVIVED" : "KILLED"`。`spawnSync` 超时、ENOENT、vitest 崩在收集期
 * 这几种情况下 `status` 是 `null`，于是"这一跑根本没起来"被记成 KILLED——台账里那句"全部 KILLED"
 * 就可能是拿没跑的刀数的（坑 331，与 258/310 同族：自证工具的汇总行自己会错）。
 *
 * 规矩：只有**结构化结果里真有用例红**才算 KILLED；跑不起来／一条都没匹配上／0 失败却非零退出，
 * 一律 INCONCLUSIVE（计入非零，但不许念成杀掉）。
 */
import fs from "node:fs";

/** @param {{status: number|null, signal?: string|null, error?: {code?: string}}} r */
export function readVerdict(r, jsonFile) {
  if (r.error?.code === "ETIMEDOUT" || r.status === null || r.signal) {
    return { outcome: "INCONCLUSIVE", detail: `根本没跑起来：${r.error?.code ?? `signal=${r.signal} status=${r.status}`}` };
  }
  let json;
  try {
    json = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  } catch {
    return { outcome: "INCONCLUSIVE", detail: `读不到 vitest JSON 结果（exit=${r.status}）` };
  }
  const total = json.numTotalTests ?? 0;
  const failed = json.numFailedTests ?? 0;
  if (total === 0) return { outcome: "INCONCLUSIVE", detail: `一条用例都没跑（exit=${r.status}）＝那几判据不存在，不算杀掉` };
  if (failed > 0) return { outcome: "KILLED", detail: `${failed}/${total} 条红` };
  if (r.status !== 0) return { outcome: "INCONCLUSIVE", detail: `0 失败但进程非零退出（exit=${r.status}）＝集合期错误，不算杀掉` };
  return { outcome: "SURVIVED", detail: `全绿（${total} 条），这一刀没人守` };
}
