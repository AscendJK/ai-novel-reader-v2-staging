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

async function persist(providers: ProviderConfig[], activeId: string | null) {
  const k = userKeys();
  const write = () => Promise.all([
    db.settings.put({ key: k.providers, value: providers }),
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
      // Replace if same id exists, otherwise append
      const filtered = s.providers.filter((p) => p.id !== config.id);
      const providers = [...filtered, config];
      const activeId = s.activeProviderId || config.id;
      persist(providers, activeId);
      return { providers, activeProviderId: activeId };
    }),

  removeProvider: (id) =>
    set((s) => {
      const providers = s.providers.filter((p) => p.id !== id);
      const activeId = s.activeProviderId === id ? (providers[0]?.id || null) : s.activeProviderId;
      persist(providers, activeId);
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
