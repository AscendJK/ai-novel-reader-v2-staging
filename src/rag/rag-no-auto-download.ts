/**
 * 「用户清过，别再自动下回来」的按书记名（第八轮 P2 收尾）。
 *
 * 病：书架自动下载腿只看「服务端 ready＋本机没有＋没在下载＋没被淘汰过」——用户在
 * 设置里清空 RAG 缓存（省空间／清疑似坏索引），几秒内腿就把整份索引原样下回来，
 * 显式操作被静默撤销。修法＝用户显式动作是最高优先级信号：清空那一刻给**当时有缓存
 * 的那些书**记一枚持久标记，自动下载腿跳过带标记的书。
 *
 * 解禁（都是"显式要这本的新索引"的用户动作，不走自动腿）：
 *   - 书架上发起构建（handleBuild）——构建完本就该把成品取回来；
 *   - 重传/重导（useFileParser 上传成功）——用户把书又交了一遍。
 * 不做"重建即自动解禁"：ServerBuildStatus 不带服务端时间戳，软信号不可靠；
 * 上面两条确定性解禁足够覆盖真实路径。
 *
 * 刻意**不挂在 clearCache 本体里**：它还是删书退仓/重导换编码的维护原语，
 * 那两条路上"清完让腿重新拿"才是对的，记了名反而坏事。
 *
 * 存储按登录名分格（userKey，与 cloud/marks.ts 同口径）：甲清过的账不许管到乙头上。
 * localStorage 写不进（隐私模式配额）就退回旧行为（自动下载照旧）——记不上只是
 * 少一层抑制，不是数据错误。
 */
import { userKey } from "@/lib/user-utils";
import { useRAGStore } from "@/stores/rag-store";

const MARK_KEY = "novel-reader-rag-nodl-v1";

type Marks = Record<string, number>; // novelId → 清除时刻（留时刻给将来的"按时间解禁"留门）

function read(): Marks {
  try {
    const raw = localStorage.getItem(userKey(MARK_KEY));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Marks) : {};
  } catch {
    return {};
  }
}

function write(m: Marks): void {
  try {
    localStorage.setItem(userKey(MARK_KEY), JSON.stringify(m));
  } catch {
    /* 记不上就退回旧行为 */
  }
}

/** 清空入口在清库**之前**收集"当时有缓存的书"（内存键集 ∪ IDB 行），清完记名 */
export async function collectCachedNovelIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const key of useRAGStore.getState().cachedKeys) {
    // 键形 `${novelId}-${engine}`，而 novelId 是 UUID（含 4 个 -）、默认引擎
    // `Xenova/bge-small-zh-v1.5` 也含 3 个 -——lastIndexOf("-") 抓的是 v1.5 前那只，
    // 剥出的是截断串。按引擎后缀逐前缀比对才是真的 novelId（第九轮 P3-1）。
    const engine = useRAGStore.getState().engine;
    const suffix = typeof engine === "string" && engine ? `-${engine}` : "";
    if (suffix && key.endsWith(suffix)) {
      ids.add(key.slice(0, -suffix.length));
    } else {
      // 引擎不认识（多引擎缓存/旧数据）时退到最后一个 -：至少不比现状差
      const at = key.lastIndexOf("-");
      if (at > 0) ids.add(key.slice(0, at));
    }
  }
  try {
    const { sharedDB } = await import("@/db/database");
    for (const row of await sharedDB.ragCache.toArray()) {
      if (row?.novelId) ids.add(String(row.novelId));
    }
  } catch {
    /* IDB 读不动就按内存清单记 */
  }
  return [...ids];
}

export function markNoAutoDownload(novelIds: string[]): void {
  const m = read();
  const at = Date.now();
  let touched = false;
  for (const id of novelIds) {
    if (id && !(id in m)) {
      m[id] = at;
      touched = true;
    }
  }
  if (touched) write(m);
}

export function isNoAutoDownload(novelId: string): boolean {
  return Boolean(novelId) && novelId in read();
}

export function clearNoAutoDownload(novelId: string): void {
  const m = read();
  if (!(novelId in m)) return;
  delete m[novelId];
  write(m);
}
