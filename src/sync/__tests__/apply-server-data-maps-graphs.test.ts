/**
 * 服务器下行的**地图/图谱**两格（`applyServerData` 里那两段事务）。
 *
 * 摘要/笔记的 LWW、未来钟、缺行照收都已有判据，但地图/图谱这两张表在单测里
 * 一段事务都没执行过（函数命中 0）。它们的形状与笔记不同：一张表只有一行、
 * 整叠换，而且冲突合并要保留本机独有字段（`{...existing, ...m}`）。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { applyServerData } from "../sync-bridge";
import { getUserDB, setCurrentUser } from "@/db/database";

const USER = "maps-graphs-user";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

const mapRow = (updatedAt: number, places: string[], extra: Record<string, unknown> = {}) => ({
  id: "n1", novelId: "n1",
  data: { places: places.map((name) => ({ id: name, name })) },
  createdAt: 1, updatedAt, ...extra,
});
const graphRow = (updatedAt: number, nodes: string[], extra: Record<string, unknown> = {}) => ({
  id: "n1", novelId: "n1",
  data: { nodes: nodes.map((id) => ({ id, group: "其他", description: id })), edges: [] },
  createdAt: 1, updatedAt, ...extra,
});

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
  setCurrentUser(USER);
  const db = getUserDB();
  await Promise.all([db.maps, db.graphs, db.novels, db.notes, db.summaries].map((t) => t.clear()));
});

describe("applyServerData：地图", () => {
  it("远端更新 ⇒ 整叠换掉，但本机独有字段要留着", async () => {
    await getUserDB().maps.put(mapRow(NOW - 1000, ["本机旧图"], { localOnly: "别弄丢" }) as never);

    await applyServerData({ maps: [mapRow(NOW, ["服务器新图"])] } as never);

    const row = (await getUserDB().maps.get("n1")) as {
      data?: { places?: { name: string }[] }; localOnly?: string;
    };
    expect(row.data?.places?.[0]?.name).toBe("服务器新图");
    expect(row.localOnly, "整行替换会把本机独有字段一起抹掉——那等于丢数据").toBe("别弄丢");
  });

  it("远端更旧 ⇒ 本机那份留着（LWW）", async () => {
    await getUserDB().maps.put(mapRow(NOW, ["本机刚改的"]) as never);

    await applyServerData({ maps: [mapRow(NOW - DAY, ["服务器两小时前"])] } as never);

    const row = (await getUserDB().maps.get("n1")) as { data?: { places?: { name: string }[] } };
    expect(row.data?.places?.[0]?.name).toBe("本机刚改的");
  });

  it("远端戳跑到未来超过一天 ⇒ 不采信；本机没有这一行时照收", async () => {
    await getUserDB().maps.put(mapRow(NOW, ["本机"]) as never);
    await applyServerData({ maps: [mapRow(NOW + 2 * DAY, ["钟快那台写的"])] } as never);
    const kept = (await getUserDB().maps.get("n1")) as { data?: { places?: { name: string }[] } };
    expect(kept.data?.places?.[0]?.name).toBe("本机");

    await getUserDB().maps.clear();
    await applyServerData({ maps: [mapRow(NOW + 2 * DAY, ["只有对面有的"])] } as never);
    const accepted = (await getUserDB().maps.get("n1")) as { data?: { places?: { name: string }[] } };
    expect(accepted.data?.places?.[0]?.name, "缺行照收是兜底不是丢弃").toBe("只有对面有的");
  });
});

describe("applyServerData：图谱", () => {
  it("远端更新 ⇒ 整叠换掉并保留本机独有字段", async () => {
    await getUserDB().graphs.put(graphRow(NOW - 1000, ["旧人物"], { localOnly: "别弄丢" }) as never);

    await applyServerData({ graphs: [graphRow(NOW, ["新人物"])] } as never);

    const row = (await getUserDB().graphs.get("n1")) as {
      data?: { nodes?: { id: string }[] }; localOnly?: string;
    };
    expect(row.data?.nodes?.[0]?.id).toBe("新人物");
    expect(row.localOnly).toBe("别弄丢");
  });

  it("远端更旧 ⇒ 本机那份留着", async () => {
    await getUserDB().graphs.put(graphRow(NOW, ["本机刚改的"]) as never);

    await applyServerData({ graphs: [graphRow(NOW - DAY, ["服务器旧图"])] } as never);

    const row = (await getUserDB().graphs.get("n1")) as { data?: { nodes?: { id: string }[] } };
    expect(row.data?.nodes?.[0]?.id).toBe("本机刚改的");
  });

  it("远端未来钟不采信；本地缺失照收", async () => {
    await getUserDB().graphs.put(graphRow(NOW, ["本机"]) as never);
    await applyServerData({ graphs: [graphRow(NOW + 2 * DAY, ["钟快那台"])] } as never);
    const kept = (await getUserDB().graphs.get("n1")) as { data?: { nodes?: { id: string }[] } };
    expect(kept.data?.nodes?.[0]?.id).toBe("本机");

    await getUserDB().graphs.clear();
    await applyServerData({ graphs: [graphRow(NOW + 2 * DAY, ["只有对面有的"])] } as never);
    const accepted = (await getUserDB().graphs.get("n1")) as { data?: { nodes?: { id: string }[] } };
    expect(accepted.data?.nodes?.[0]?.id).toBe("只有对面有的");
  });
});
