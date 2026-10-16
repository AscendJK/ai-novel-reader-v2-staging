/**
 * 「架上有、服务器上没有」那几本——**本机的一份读数**（H7，2026-10-15 夜）。
 *
 * 检测在同步那一趟里做（那趟才拿得到服务器名单，`useSyncOrchestration.ts`），界面在书架上
 * （`BookSelect`）——两处不是一个组件，所以落本机（按用户分格，与 `retired-books`／`unsent` 同形）：
 * 书架上那行「有 N 本书服务器上没有（你选了先不补）」读它，那颗「补上去」按完就把它清掉。
 *
 * **它不是判据，只是展示用的读数**："该不该问用户"那一步的判据是 `seen-on-server` 那枚记号
 * ＋这一趟的服务器名单；这份读数丢了最多让那行字不显示（下一次同步会重算）。
 */

import { userKey } from "@/lib/user-utils";

export const MISSING_ON_SERVER_KEY = "novel-reader-missing-on-server";

export function loadMissingOnServer(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(userKey(MISSING_ON_SERVER_KEY)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
}

export function setMissingOnServer(ids: readonly string[]): void {
  try {
    if (ids.length === 0) localStorage.removeItem(userKey(MISSING_ON_SERVER_KEY));
    else localStorage.setItem(userKey(MISSING_ON_SERVER_KEY), JSON.stringify([...ids]));
  } catch {
    console.warn("[sync] 记不下「服务器上没有的那几本」（localStorage 写入失败）");
  }
}

export function clearMissingOnServer(): void {
  setMissingOnServer([]);
}
