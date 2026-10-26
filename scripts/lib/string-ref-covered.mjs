/**
 * 字符串引用型覆盖（名单制，2026-10-26 立，低强度区方案三）：
 * 这些文件不走 import 图（.html/.sql 无模块引用），变异工具（audit-import-graph.mjs）
 * 与地板读数都看不见它们，但它们各自有**读源码型**判据盯着（readFileSync＋断言内容形状）。
 *
 * 名单把"看门的测试是谁"写死：谁删了那只测试，`src/lib/__tests__/string-ref-covered.test.ts`
 * 那道自检臂当场红。往这里加名字要一并写清看门的测试是哪只，否则它会被当成漏网。
 * 这些文件**不并进**"有覆盖"计数（口径同 CLOSED_TIER3：可见、不充数）。
 *
 * 为什么单独一个 lib 模块而不是写在 audit-import-graph.mjs 里：那只脚本 import 即跑
 * 主流程（git ls-files＋图遍历），自检臂拉它会连带整套审计；名单拆出来两边各读各的。
 */
export const STRING_REF_COVERED = new Map([
  ["server/admin.html", [
    "src/cloud/__tests__/admin-page-write-guards.test.ts",
    "src/cloud/__tests__/admin-page-no-credential-storage.test.ts",
    "src/cloud/__tests__/cloud-no-hardcoded-address.test.ts",
    "src/cloud/__tests__/cloud-no-user-facing-delete.test.ts",
  ]],
  ["server/cloud-schema.sql", [
    "src/cloud/__tests__/cloud-schema-idempotent.test.ts",
    "src/cloud/__tests__/cloud-progress.test.ts",
    "src/lib/__tests__/prefs-no-cloud.test.ts",
  ]],
]);
