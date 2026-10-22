/**
 * 云端配置那一条记录的**写入顺序**。
 *
 * 病：`saveCloudConfig` 是整条记录的 read-modify-write。登录那一发带着旧 `cfg`（`enabled:true`）
 * 在飞的时候，用户把开关关掉；两次写入交错，晚落地的登录那发把 `enabled:true` 写回去——
 * 用户明明关了，刷新/重开又变成开着（`CloudSettings.tsx:138-150,224` 那条审计）。
 *
 * 判据直接把"读"与"写"错开：把带 `enabled:true` 的那次落盘拖慢，让关开关那发先写、它后写。
 * 修法＝按**调用顺序**串行化（后发起的那个赢），不是按谁先落盘。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { sharedDB } from "@/db/database";
import { loadCloudConfig, saveCloudConfig } from "../auth";

const KEY = "cloud-config:_anonymous";

beforeEach(async () => {
  localStorage.clear();
  await sharedDB.settings.clear();
  await sharedDB.settings.put({ key: KEY, value: { baseUrl: "", publishableKey: "", enabled: true } });
});

describe("saveCloudConfig：并发写入按调用顺序排队", () => {
  it("登录那发（带旧 enabled:true）先发、关开关那发后发 ⇒ 落地必须是「关」", async () => {
    const realPut = sharedDB.settings.put.bind(sharedDB.settings);
    // 只拖慢"写 enabled:true"的那一发：模拟登录那发读到的还是旧快照、落盘却晚到
    const spy = vi.spyOn(sharedDB.settings, "put").mockImplementation((async (row: { key: string; value: { enabled?: boolean } }) => {
      if (row.value?.enabled === true) await new Promise((r) => setTimeout(r, 50));
      return realPut(row as never);
    }) as never);

    try {
      const loginSave = saveCloudConfig({ baseUrl: "https://x.example", publishableKey: "pk", enabled: true });
      const toggleOff = saveCloudConfig({ enabled: false });
      await Promise.all([loginSave, toggleOff]);
    } finally {
      spy.mockRestore();
    }

    expect(
      (await loadCloudConfig()).enabled,
      "用户中途关掉的开关被登录那发写回 true 了：刷新/重开又变成开着",
    ).toBe(false);
  });

  it("正常顺序也照常：先关后开的两发都落地，最后是「开」", async () => {
    await saveCloudConfig({ enabled: false });
    await saveCloudConfig({ enabled: true });
    expect((await loadCloudConfig()).enabled).toBe(true);
  });
});
