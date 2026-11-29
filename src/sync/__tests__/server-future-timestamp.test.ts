/**
 * P1-1（第九轮）：服务端上行 LWW 的未来戳兜底。
 *
 * 病灶：收包侧 fromFarFuture 拒 >24h 的戳（apply-server-data-clock.test.ts 守着），
 * 但 server/sync-handler.js 的 normalize* 只 toNum、database.js 的 upsert WHERE
 * @updatedAt >= updated_at 照收任意未来戳 ⇒ 钟快设备推上去的 NOW+2d 永久毒化
 * 服务端 LWW，正常钟设备后续编辑既写不进（WHERE 拒）也拿不回（客户端兜底拒），
 * 两端静默分叉。制作人 2026-11-29 拍「钳位到到达时刻」。
 *
 * 四臂：
 *  ① 未来戳 push 不丢数据：行落库，updatedAt 被钳到 now 附近；
 *  ② 正常钟后续的编辑能覆盖钳位后的行（LWW 不再被未来戳锁死）；
 *  ③ 24h 以内的戳不被动（A10 口径：钟快不到一天那台算新）；
 *  ④ 钳位不改 skipped 计数（坏载荷语义不受影响）。
 */
import { describe, it, expect } from "vitest";

// 先钉 DB 路径再动态 import（与 sync-handler.test.ts 同口径，绝不碰真库）
(globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env!.NOVEL_READER_DB_PATH = ":memory:";
// @ts-expect-error - 后端 JS 模块无类型声明
const handler = await import("../../../server/sync-handler.js");
// @ts-expect-error - 同上
const db = await import("../../../server/database.js");

const DAY = 24 * 60 * 60 * 1000;
const now = () => Date.now();
function seedNovel(id: string) {
  db.insertNovel({
    id, title: "测试书", author: null, fileName: "t.txt", fileFormat: "txt",
    totalChars: 100, chapterCount: 1, createdAt: now(), updatedAt: now(),
  });
}
type Row = { content: string; updatedAt: number };
function findNote(username: string, id: string): Row | undefined {
  const all = db.gatherSyncData(username, 0).notes as Row[] | undefined;
  return all?.find((n) => (n as unknown as { id: string }).id === id);
}

describe("P1-1｜服务端上行 LWW 未来戳钳位", () => {
  it("① 钟快两天那台推上来的行照收，但 updatedAt 钳到到达时刻（不丢数据）", () => {
    const username = `ff-1-${now()}`;
    const novelId = `ff-n1-${now()}`;
    seedNovel(novelId);
    const future = now() + 2 * DAY;

    const before = now();
    const res = handler.mergeAndSave(username, {
      notes: [{ id: "note-ff", novelId, content: "钟快那台写的", updatedAt: future, createdAt: 1 }],
    }, 0);
    const after = now();

    expect(res.skipped.badPayload, "钳位不是拒收，不算坏载荷").toBe(0);
    const row = findNote(username, "note-ff");
    expect(row?.content).toBe("钟快那台写的");
    expect(row!.updatedAt, "未来戳必须被钳到服务端到达时刻附近").toBeGreaterThanOrEqual(before - 1000);
    expect(row!.updatedAt, "未来戳必须被钳到服务端到达时刻附近").toBeLessThanOrEqual(after + 1000);
  });

  it("② 正常钟设备随后编辑同一行能写进去（旧形状会被未来戳 WHERE 静默拒）", () => {
    const username = `ff-2-${now()}`;
    const novelId = `ff-n2-${now()}`;
    seedNovel(novelId);
    handler.mergeAndSave(username, {
      notes: [{ id: "note-race", novelId, content: "钟快那台", updatedAt: now() + 2 * DAY, createdAt: 1 }],
    }, 0);

    const normal = now();
    handler.mergeAndSave(username, {
      notes: [{ id: "note-race", novelId, content: "正常钟设备刚写的", updatedAt: normal, createdAt: 1 }],
    }, 0);

    expect(findNote(username, "note-race")?.content, "正常钟的编辑写不进＝本格要修的永久分叉").toBe("正常钟设备刚写的");
  });

  it("③ 24h 以内的戳照原样落库（A10：钟快不到一天那台算新）", () => {
    const username = `ff-3-${now()}`;
    const novelId = `ff-n3-${now()}`;
    seedNovel(novelId);
    const within = now() + 12 * 60 * 60 * 1000;

    handler.mergeAndSave(username, {
      notes: [{ id: "note-within", novelId, content: "钟快 12 小时", updatedAt: within, createdAt: 1 }],
    }, 0);

    expect(findNote(username, "note-within")?.updatedAt).toBe(within);
  });

  it("④ summaries/maps/graphs 走同一把钳，不被未来戳锁死（四张表同口径）", () => {
    const username = `ff-4-${now()}`;
    const novelId = `ff-n4-${now()}`;
    seedNovel(novelId);
    const future = now() + 3 * DAY;

    handler.mergeAndSave(username, {
      summaries: [{ id: "s-ff", novelId, content: "未来摘要", updatedAt: future, createdAt: 1, type: "chapter" }],
      maps: [{ id: "m-ff", novelId, data: { nodes: [] }, updatedAt: future, createdAt: 1 }],
      graphs: [{ id: "g-ff", novelId, data: { nodes: [] }, updatedAt: future, createdAt: 1 }],
    }, 0);

    const data = db.gatherSyncData(username, 0);
    const stamped = [data.summaries?.[0], data.maps?.[0], data.graphs?.[0]] as { updatedAt: number }[];
    const at = now();
    for (const row of stamped) {
      expect(row.updatedAt).toBeLessThanOrEqual(at + 1000);
      expect(row.updatedAt).toBeGreaterThanOrEqual(at - 5 * 1000);
    }
  });
});
