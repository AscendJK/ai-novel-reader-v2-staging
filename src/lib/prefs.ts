/**
 * 「阅读口味」**本机那一份**（主题／字号／行高／朗读参数那一套，12 枚键）。
 *
 * ⚠ **这一套不上云，也不走后端那条腿**（制作人 2026-10-15 拍「乙」＝口味不跟人走）。
 * 之前这一层是"云上一格 `key=global`，整包换、能换回、并发分叉要喊"那一整套（本文件曾配一个
 * `src/cloud/prefs.ts`）——**那一整套连同云端那一格一起撤了**，理由与代价记在
 * `docs/三端同步情形总表.md` §K.6「口味那一层的撤销」：口味只有云这一条腿（后端那条腿压根不收它，
 * 见那张表 B3b），留着它等于为一个低频功能多养一整层（比对、分叉、留手、两颗按钮）。
 *
 * 现在这一只文件只剩两件事：
 * 1. **读／写本机那一格**：`readPref`／`writePref`，界面那几处（`ui-store`／`tts-store`）走它们。
 *    按用户分键（`userKey`）：三个家人共用一台电脑时，各挑各的，互不覆盖。老那一份（不带用户名的键）
 *    **首次读到就地迁一次**，迁不到＝回默认。
 * 2. **删用户那一趟要按名带走哪些键**（`prefsUserKeys`）：名单漏一格的后果与进度键漏掉一样——
 *    下一个用同名登录的人直接继承上一个的字号与朗读参数。
 */

import { safeGet, safeSet } from "./storage";
import { userKey, userKeyFor } from "./user-utils";

/** 朗读那三引擎的参数挤在一只 blob 里，本机当**一格**存 */
export const PREFS_TTS_KEY = "novel-reader-tts-settings";

/**
 * 口味那几枚**按用户名分键**的键名（12 枚）。
 * 用途只剩一处：`deleteUserData` 删这位用户时按名一起清掉（`db/repositories.ts` 第 6 步）。
 * 界面上改这些键走 `writePref`；**没有任何一只手把它送出去**。
 */
export const PREFS_SCOPED_KEYS = [
  "novel-reader-theme",
  "novel-reader-font-size",
  "novel-reader-font-weight",
  "novel-reader-line-height",
  "novel-reader-para-spacing",
  "novel-reader-font-family",
  "novel-reader-reading-mode",
  "novel-reader-auto-switch-page",
  "novel-reader-auto-read-interval",
  "novel-reader-auto-read-speed",
  "novel-reader-graph-char-limit",
  PREFS_TTS_KEY,
  // 第七轮 P3 键账本族：RAG 口味四枚从裸键改按人（与上面十二格同口径——
  // 名单漏一格＝下一个用同名登录的人继承上一个的检索引擎与 TopK）
  "novel-reader-rag-engine",
  "novel-reader-rag-custom-models",
  "novel-reader-rag-cache-mb",
  "novel-reader-topk-config",
  "novel-reader-downloaded-models",
] as const;

/**
 * **给定用户名**那一套口味的全部键名。
 * 老那把（不带用户名）不在名单里：那是**这台设备自己的**，删谁都不该动。
 */
export function prefsUserKeys(username: string): string[] {
  return PREFS_SCOPED_KEYS.map((base) => userKeyFor(base, username));
}

/** 那一格此刻在本机用的是哪把键（没登录时 `userKey` 原样回，也就是老那把） */
export function prefStorageKey(base: string): string {
  return userKey(base);
}

/**
 * 读本机那一格。**懒迁**：按用户那把没有、而老那把（不带用户名）有 ⇒ 抄一份过去再回。
 * 迁在第一次读上，不迁在启动流程里：那样才不用管"store 与 `setCurrentUser` 谁先跑"这一类顺序问题。
 */
export function readPref(base: string): string | null {
  const scoped = prefStorageKey(base);
  const hit = safeGet(scoped);
  if (hit !== null) return hit;
  if (scoped === base) return null;
  const legacy = safeGet(base);
  if (legacy !== null) safeSet(scoped, legacy);
  return legacy;
}

/** 写本机那一格。写完就是写完了——没有"排队推上云"这一层（见文件头那段）。 */
export function writePref(base: string, value: string): void {
  safeSet(prefStorageKey(base), value);
}
