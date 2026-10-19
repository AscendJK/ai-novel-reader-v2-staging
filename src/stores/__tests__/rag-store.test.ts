/**
 * rag-store（覆盖率 59.3% → 补全）：Set 增删幂等、下载账、topK 分档与兜底、
 * 持久化写入（localStorage 键被 saveDownloadedModels/saveTopKConfig 落）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { useRAGStore } from "../rag-store";

beforeEach(() => {
  localStorage.clear();
  useRAGStore.setState({
    cachedKeys: new Set(), lruKeys: new Set(), indexLoadingKeys: new Set(),
    downloadedModels: new Set(), currentDownload: null, downloadProgress: "",
  });
});

describe("cachedKeys / lruKeys / indexLoadingKeys（Set 幂等）", () => {
  it("add 同 key 两次只留一枚；remove 不存在的 key 不炸", () => {
    const st = useRAGStore.getState();
    st.addCachedKey("k1");
    st.addCachedKey("k1");
    expect(useRAGStore.getState().cachedKeys.size).toBe(1);
    expect(() => useRAGStore.getState().removeCachedKey("nope")).not.toThrow();
    expect(() => useRAGStore.getState().removeLruKey("nope")).not.toThrow();
    expect(() => useRAGStore.getState().removeIndexLoadingKey("nope")).not.toThrow();
  });

  it("hasCachedKey 的真值表", () => {
    expect(useRAGStore.getState().hasCachedKey("k")).toBe(false);
    useRAGStore.getState().addCachedKey("k");
    expect(useRAGStore.getState().hasCachedKey("k")).toBe(true);
  });

  it("lru/indexLoading 同套幂等语义", () => {
    const st = useRAGStore.getState();
    st.addLruKey("l1"); st.addLruKey("l1"); st.removeLruKey("l1");
    expect(useRAGStore.getState().lruKeys.size).toBe(0);
    st.addIndexLoadingKey("i1"); st.addIndexLoadingKey("i1");
    expect(useRAGStore.getState().indexLoadingKeys.size).toBe(1);
    st.removeIndexLoadingKey("i1");
    expect(useRAGStore.getState().indexLoadingKeys.size).toBe(0);
  });
});

describe("下载账", () => {
  it("add → isModelDownloaded true；remove → false；add 同两次不重复", () => {
    const st = useRAGStore.getState();
    expect(st.isModelDownloaded("Xenova/bge-small-zh-v1.5")).toBe(false);
    st.addDownloadedModel("Xenova/bge-small-zh-v1.5");
    st.addDownloadedModel("Xenova/bge-small-zh-v1.5");
    expect(useRAGStore.getState().downloadedModels.size).toBe(1);
    expect(st.isModelDownloaded("Xenova/bge-small-zh-v1.5")).toBe(true);
    st.removeDownloadedModel("Xenova/bge-small-zh-v1.5");
    expect(st.isModelDownloaded("Xenova/bge-small-zh-v1.5")).toBe(false);
  });

  it("下载进度：setCurrentDownload / setDownloadProgress 各落各的", () => {
    const st = useRAGStore.getState();
    st.setCurrentDownload("model-a");
    st.setDownloadProgress("30%");
    expect(useRAGStore.getState().currentDownload).toBe("model-a");
    expect(useRAGStore.getState().downloadProgress).toBe("30%");
    st.setCurrentDownload(null);
    expect(useRAGStore.getState().currentDownload).toBeNull();
  });
});

describe("topK 分档", () => {
  it("getTopK：落在档内取档值，超出全部档取 default", () => {
    useRAGStore.setState({
      topKDefault: 8,
      topKTiers: [
        { maxChunks: 100, topK: 3 },
        { maxChunks: 1000, topK: 6 },
      ],
    });
    expect(useRAGStore.getState().getTopK(50)).toBe(3);
    expect(useRAGStore.getState().getTopK(100)).toBe(3);
    expect(useRAGStore.getState().getTopK(999)).toBe(6);
    expect(useRAGStore.getState().getTopK(5000)).toBe(8);
  });

  it("setTopKDefault 夹取：负数→1、超大→200、小数取整", () => {
    useRAGStore.getState().setTopKDefault(-5);
    expect(useRAGStore.getState().topKDefault).toBe(1);
    useRAGStore.getState().setTopKDefault(9999);
    expect(useRAGStore.getState().topKDefault).toBe(200);
    useRAGStore.getState().setTopKDefault(7.6);
    expect(useRAGStore.getState().topKDefault).toBe(8);
  });

  it("resetTopKConfig 回默认", () => {
    useRAGStore.getState().setTopKDefault(120);
    useRAGStore.getState().resetTopKConfig();
    expect(useRAGStore.getState().topKDefault).not.toBe(120);
  });
});
