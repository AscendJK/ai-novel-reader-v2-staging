/**
 * 云端凭证的" containment "：删用户、改名这两条收尾链都必须把云那两枚一起带走。
 *
 * `cloud-auth:*` 里装的是能读走那个人全部藏书的会话令牌。它比 AI 厂商 key 更怕残留：
 * key 泄漏花的是别人的额度，令牌泄漏读的是那个人的书单本身。
 * 删用户这一格今天只有 mock 层的判据（`useSyncOrchestration-identity` 只断言"调用过
 * deleteUserData"），真正按名删的那五枚键没人核过——所以这一档直接从库里查剩下的键。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { sharedDB } from "@/db/database";
import { deleteUserData } from "@/db/repositories";

const VICTIM = "cloud-victim";
const BYSTANDER = "cloud-bystander";

async function remainingKeys(): Promise<string[]> {
  return (await sharedDB.settings.toArray()).map((s) => s.key).sort();
}

beforeEach(async () => {
  localStorage.clear();
  await sharedDB.settings.clear();
});

describe("删用户时把云端地址、云端会话与待传账一起带走", () => {
  it("本人那三枚从共享库里消失，别人的一枚都不许动", async () => {
    await sharedDB.settings.put({ key: `cloud-config:${VICTIM}`, value: { baseUrl: "https://cloud.invalid", publishableKey: "pk" } });
    await sharedDB.settings.put({ key: `cloud-auth:${VICTIM}`, value: { accessToken: "a", refreshToken: "r", expiresAt: 1, userSub: "s" } });
    // ㉖-A 那枚新前缀：里面是**书名**与为什么没传上去，跟着人走，删人就得一起没
    await sharedDB.settings.put({ key: `cloud-pending:${VICTIM}`, value: [{ kind: "book", novelId: "n1", contentHash: "h", title: "还没上云的一本", attempts: 1, lastReason: "offline", sizeBytes: 10, fileName: "a.txt", fileFormat: "txt", savedAt: 1 }] });
    await sharedDB.settings.put({ key: `api-providers:${VICTIM}`, value: [] });
    await sharedDB.settings.put({ key: `api-active-provider:${VICTIM}`, value: null });
    await sharedDB.settings.put({ key: `cloud-auth:${BYSTANDER}`, value: { accessToken: "keep", refreshToken: "keep", expiresAt: 1, userSub: "k" } });
    await sharedDB.settings.put({ key: "theme:global", value: "dark" });

    await deleteUserData(VICTIM);

    const left = await remainingKeys();
    expect(left).not.toContain(`cloud-config:${VICTIM}`);
    expect(left).not.toContain(`cloud-auth:${VICTIM}`);
    expect(left).not.toContain(`cloud-pending:${VICTIM}`);
    // 同族那两枚仍旧要一起清（加云的两枚不许把旧的挤出去）
    expect(left).not.toContain(`api-providers:${VICTIM}`);
    expect(left).not.toContain(`api-active-provider:${VICTIM}`);
    // 只有"本人的"该走：旁观者的令牌与一条全局设置必须原样留着
    expect(left).toContain(`cloud-auth:${BYSTANDER}`);
    expect(left).toContain("theme:global");
  });

  it("本人只有云端配置、没有会话时也不抛错（缺哪一枚都不是坏数据）", async () => {
    await sharedDB.settings.put({ key: `cloud-config:${VICTIM}`, value: { baseUrl: "https://cloud.invalid", publishableKey: "pk" } });
    await expect(deleteUserData(VICTIM)).resolves.not.toThrow();
    expect(await remainingKeys()).not.toContain(`cloud-config:${VICTIM}`);
  });
});
