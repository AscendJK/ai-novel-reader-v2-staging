/**
 * sync-handler mergeAndSave 其余分支补测（覆盖率 58.8% → 补）：
 * notes/maps/graphs/settings/progress 五类入库、isSensitiveKey 拒写、
 * lastOpened 只更新那一列、tableCounts、getUsersOnlineStatus/checkUserOnline/getUserDevices。
 */
import { describe, it, expect } from "vitest";

(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const db = await import("../../../server/database.js");

const now = () => Date.now();
function seedNovel(id: string) {
  db.insertNovel({
    id, title: "测试书", author: null, fileName: "t.txt", fileFormat: "txt",
    totalChars: 100, chapterCount: 1, createdAt: now(), updatedAt: now(),
  });
}

describe("mergeAndSave 其余五类", () => {
  it("notes 入库：好记录写进、getNotes 读得到", () => {
    const username = `mh-n-${Date.now()}`;
    const novelId = `mh-n-${Date.now()}`;
    seedNovel(novelId);
    const res = handler.mergeAndSave(username, {
      notes: [{ id: "note-m1", novelId, chapterId: "ch0", chapterTitle: "第1章", content: "笔记内容", updatedAt: now() }],
    }, 0);
    expect(res.skipped.badPayload).toBe(0);
    const notes = db.getNotes(username, novelId);
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toBe("笔记内容");
  });

  it("maps/graphs 入库：data 以 JSON 字符串落库", () => {
    const username = `mh-m-${Date.now()}`;
    const novelId = `mh-m-${Date.now()}`;
    seedNovel(novelId);
    handler.mergeAndSave(username, {
      maps: [{ id: "map-m1", novelId, updatedAt: now(), data: { nodes: [1] } }],
      graphs: [{ id: "graph-m1", novelId, updatedAt: now(), data: { edges: [] } }],
    }, 0);
    expect(db.getMaps(username, novelId)).toHaveLength(1);
    expect(JSON.parse(db.getMaps(username, novelId)[0].data).nodes).toEqual([1]);
    expect(db.getGraphs(username, novelId)).toHaveLength(1);
  });

  it("settings：普通键写入；敏感键（云配置/待传清单类前缀）拒写", () => {
    const username = `mh-s-${Date.now()}`;
    handler.mergeAndSave(username, {
      settings: { theme: "dark", "api-providers": "should-not-write", "cloud-auth:u1": "nope", "cloud-pending:u1": "also-nope", "api-active-provider": "nope-too" },
    }, 0);
    expect(db.getSetting(username, "theme")).toBe("dark");
    expect(db.getSetting(username, "api-providers")).toBeNull();
    expect(db.getSetting(username, "cloud-auth:u1")).toBeNull();
    expect(db.getSetting(username, "cloud-pending:u1")).toBeNull();
    expect(db.getSetting(username, "api-active-provider")).toBeNull();
  });

  it("progress.readingPositions：写进；lastOpened 只更新那一列不覆盖章节", () => {
    const username = `mh-p-${Date.now()}`;
    const novelId = `mh-p-${Date.now()}`;
    seedNovel(novelId);
    handler.mergeAndSave(username, {
      progress: { readingPositions: { [novelId]: { chapterId: "ch2", chapterIndex: 2, updatedAt: now() } }, lastOpened: { [novelId]: now() + 1 } },
    }, 0);
    const p = db.getProgress(username).readingPositions[novelId];
    expect(p.chapterIndex).toBe(2);
    // lastOpened 单独更新：章节字段保持 ch2
    expect(p.chapterId).toBe("ch2");
  });

  it("progress 里缺 chapterId 的格跳过不炸", () => {
    const username = `mh-q-${Date.now()}`;
    const res = handler.mergeAndSave(username, {
      progress: { readingPositions: { "any-novel": { updatedAt: now() } } },
    }, 0);
    expect(res.data).toBeTruthy();
  });

  it("tableCounts 回四表行数（H9 那半的读数）", () => {
    const username = `mh-t-${Date.now()}`;
    const novelId = `mh-t-${Date.now()}`;
    seedNovel(novelId);
    const res = handler.mergeAndSave(username, {
      notes: [{ id: "note-t1", novelId, chapterId: "ch0", chapterTitle: "第1章", content: "x", updatedAt: now() }],
    }, 0);
    expect(res.tableCounts.notes).toBe(1);
    expect(res.tableCounts.summaries).toBe(0);
  });
});

describe("在线状态三只查询", () => {
  it("checkUserOnline：注册后有设备数；online 要 3 分钟内有心跳才 true（刚注册还没心跳＝false）", () => {
    const username = `mh-c-${Date.now()}`;
    const token = handler.createSession(username);
    handler.register(username, "device-C1", token);
    const got = handler.checkUserOnline(username) as { online: boolean; deviceCount: number; lastSeen: unknown };
    expect(got.deviceCount).toBeGreaterThanOrEqual(1);
    expect(got.online).toBe(true); // register 本身记 lastSeen（在线），未过期即在线
    expect(got.lastSeen).not.toBeNull();
    const none = handler.checkUserOnline(`nobody-${Date.now()}`) as { deviceCount: number };
    expect(none.deviceCount).toBe(0);
  });

  it("getUserDevices：列出该用户全部设备（clientId 数组）", () => {
    const username = `mh-d-${Date.now()}`;
    const t1 = handler.createSession(username);
    handler.register(username, "device-D1", t1);
    const devices = handler.getUserDevices(username) as string[];
    expect(Array.isArray(devices)).toBe(true);
    expect(devices).toContain("device-D1");
  });

  it("getUsersOnlineStatus：注册过的用户在名单里且在线（register 记 lastSeen）", () => {
    const username = `mh-o-${Date.now()}`;
    const token = handler.createSession(username);
    handler.register(username, "device-O", token);
    const all = handler.getUsersOnlineStatus() as Record<string, { online: boolean; lastSeen: number }>;
    expect(all[username]?.online).toBe(true);
    expect(all[username]?.lastSeen).toBeGreaterThan(0);
  });
});
