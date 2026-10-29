import { create } from "zustand";
import type { ProviderConfig } from "@/api/types";
import { sharedDB as db } from "@/db/database";
import { showToast } from "@/lib/toast-store";

interface APIState {
  providers: ProviderConfig[];
  activeProviderId: string | null;
  loaded: boolean;
  addProvider: (config: ProviderConfig) => void;
  removeProvider: (id: string) => void;
  updateProvider: (id: string, config: Partial<ProviderConfig>) => void;
  setActiveProvider: (id: string | null) => void;
  getActiveProvider: () => ProviderConfig | undefined;
  loadFromDB: () => Promise<void>;
}

function userKeys() {
  const user = localStorage.getItem("sync-username") || "_anonymous";
  return { providers: `api-providers:${user}`, active: `api-active-provider:${user}` };
}

async function persist(providers: ProviderConfig[], activeId: string | null, removedIds: string[] = []) {
  const k = userKeys();
  // 第七轮 P2：整包写前与库内现值**按 id 并集**。双标签各持一份内存快照且没有任何跨
  // 标签刷新路径（无 storage 事件、data-changed 不含设置）——先开的那页一次整包 put 会
  // 把另一页刚加的 provider（含 key）静默抹掉，而 IndexedDB 是唯一副本，抹了没有第二
  // 来源。并集方向：内存条目按内存算（本页刚编辑的赢），库里多出来的条目保留（那是别的
  // 标签页刚加的）。
  // 第八轮 P1：`removedIds` 是本页**这次写**里明确删掉的 id——并集必须排除它们，否则
  // "本页刚删的"与"别的标签页刚加的"在库里长得一模一样，刚删的（含 key）会被原样写回：
  // 当次界面消失、重载后复活。删除语义只有显式登记才守得住。
  let merged = providers;
  try {
    const stored = (await db.settings.get(k.providers))?.value as ProviderConfig[] | undefined;
    if (Array.isArray(stored)) {
      const known = new Set(providers.map((p) => p.id));
      const others = stored.filter((p) => !known.has(p.id) && !removedIds.includes(p.id));
      if (others.length > 0) merged = [...providers, ...others];
    }
  } catch { /* 读不出现值就按内存整包写（与旧形状一致） */ }
  const write = () => Promise.all([
    db.settings.put({ key: k.providers, value: merged }),
    db.settings.put({ key: k.active, value: activeId }),
  ]);
  try {
    await write();
  } catch (e) {
    console.error("[api-store] persist failed, retrying:", e);
    try {
      await new Promise((r) => setTimeout(r, 100));
      await write();
    } catch (e2) {
      // R6E-3：终态失败必须说出来并回滚——API key 是"落下取不回"的一类数据，
      // 内存态留着＝界面照常显示、刷新后凭空消失。谁发起的 persist 谁收摊。
      console.error("[api-store] persist retry failed:", e2);
      showToast("API 配置没能存进本机（存储写入失败，可能被占满或被占用）——界面已回滚到上一次保存的状态，请重试一次", "warn");
      // 回滚＝按库里的真值重读（persist 不知道调用前的旧值，猜会引入第二处真相）
      await useAPIStore.getState().loadFromDB();
    }
  }
}

export const useAPIStore = create<APIState>((set, get) => ({
  providers: [],
  activeProviderId: null,
  loaded: false,

  loadFromDB: async () => {
    const user = localStorage.getItem("sync-username") || "_anonymous";
    const k = userKeys();
    try {
      const [providersRecord, activeRecord] = await Promise.all([
        db.settings.get(k.providers),
        db.settings.get(k.active),
      ]);
      // 读盘期间换了身份：这批是上一位的配置，丢掉；新身份自己那一趟会填
      if ((localStorage.getItem("sync-username") || "_anonymous") !== user) return;
      const providers = (providersRecord?.value as ProviderConfig[]) || [];
      const activeId = (activeRecord?.value as string | null) ?? null;
      set({ providers, activeProviderId: activeId, loaded: true });
    } catch {
      if ((localStorage.getItem("sync-username") || "_anonymous") !== user) return;
      // 读失败不能保留上一位的钥匙：新身份会拿着别人的 key 发请求
      set({ providers: [], activeProviderId: null, loaded: true });
    }
  },

  addProvider: (config) =>
    set((s) => {
      // Replace in place if same id exists (第七轮 P3：编辑保存后条目跳到列表末尾——
      // 原形状 filter+append 把"原位更新"变成了"删除＋追加"), otherwise append
      const idx = s.providers.findIndex((p) => p.id === config.id);
      if (idx >= 0) {
        const providers = s.providers.map((p) => (p.id === config.id ? config : p));
        const activeId = s.activeProviderId || config.id;
        persist(providers, activeId);
        return { providers, activeProviderId: activeId };
      }
      const providers = [...s.providers, config];
      const activeId = s.activeProviderId || config.id;
      persist(providers, activeId);
      return { providers, activeProviderId: activeId };
    }),

  removeProvider: (id) =>
    set((s) => {
      const providers = s.providers.filter((p) => p.id !== id);
      const activeId = s.activeProviderId === id ? (providers[0]?.id || null) : s.activeProviderId;
      // 第八轮 P1：这次写里明确删了 id，并集必须排除它（不传＝刚删的会被库里旧值并回）
      persist(providers, activeId, [id]);
      return { providers, activeProviderId: activeId };
    }),

  updateProvider: (id, config) =>
    set((s) => {
      const providers = s.providers.map((p) => (p.id === id ? { ...p, ...config } : p));
      persist(providers, s.activeProviderId);
      return { providers };
    }),

  setActiveProvider: (id) => {
    const { providers } = get();
    if (id && !providers.some((p) => p.id === id)) return;
    persist(providers, id);
    set({ activeProviderId: id });
  },

  getActiveProvider: () => {
    const { providers, activeProviderId } = get();
    return providers.find((p) => p.id === activeProviderId);
  },
}));
