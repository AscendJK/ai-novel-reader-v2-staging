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
import { PREFS_SCOPED_KEYS, prefsUserKeys } from "@/lib/prefs";
import { RETIRED_BOOKS_KEY } from "@/sync/retired-books";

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

/**
 * 口味是**按用户一把键**（十二格），于是删用户多了一格残留：
 * `deleteUserData` 第 6 步那份名单是**显式的**（改名那一趟按后缀扫，自动跟着走），漏一格的症状是
 * 下一个用同名登录的人直接继承上一个的字号与朗读参数。这一档把它钉上。
 *
 * 2026-10-15 口味不上云 ⇒ 这一族原来还带"本机那把钟＋被换掉那套的留手＋并发那两枚记录"，
 * 那四把随 `cloud/prefs.ts` 一起撤了，名单只剩那十二把键。
 */
describe("删用户时把那个人的口味键一起带走", () => {
  it("十二格全没；旁观者那一份与设备自己那把（不带用户名）一个字不动", async () => {
    const victimKeys = prefsUserKeys(VICTIM);
    // 正向对照：名单压根是空的＝下面那条"全没"是假的（坑账那条"0 命中的刀不算刀"）
    expect(victimKeys.length, "口味那一族今天就这十二把键").toBe(PREFS_SCOPED_KEYS.length);
    expect(victimKeys.length, "名单空了＝下面那条全是空的恒真").toBeGreaterThan(0);
    for (const key of victimKeys) localStorage.setItem(key, "x");
    localStorage.setItem(`novel-reader-theme:${BYSTANDER}`, "dark");
    localStorage.setItem("novel-reader-theme", "light");

    await deleteUserData(VICTIM);

    expect(victimKeys.filter((k) => localStorage.getItem(k) !== null)).toEqual([]);
    expect(localStorage.getItem(`novel-reader-theme:${BYSTANDER}`), "别人的口味跟着没了").toBe("dark");
    expect(localStorage.getItem("novel-reader-theme"), "老那把是这台设备自己的（没登录时用的就是它），删谁都不该动").toBe("light");
    expect(localStorage.getItem("novel-reader-theme"), "设备那把是这台自己的，删谁都不该动").toBe("light");
  });
});

/**
 * R3-12（第三轮对抗式复审，P2）：第 6 步那份名单里**独缺退书待办账**
 * （`novel-reader-pending-leave:<user>`，由 `src/sync/pending-leave.ts` 写入）。
 *
 * 留着它的症状不是"多一行垃圾"：下一个**用同名登录**的人一同步，`flushPendingLeaves`
 * 就会替他这个账号把后端那六张表硬删——上一任没说完的那句话，由下一位替他付账，且全程无人问。
 */
describe("删用户时把退书待办账一起带走（R3-12）", () => {
  it("本人那本账清掉；旁观者那份原样留着（它记的是别人还没说出口的话）", async () => {
    const row = (novelId: string) => JSON.stringify([{ novelId, contentHash: "", leaveSent: false, cloudSent: true }]);
    localStorage.setItem(`novel-reader-pending-leave:${VICTIM}`, row("n1"));
    localStorage.setItem(`novel-reader-pending-leave:${BYSTANDER}`, row("n2"));

    await deleteUserData(VICTIM);

    expect(localStorage.getItem(`novel-reader-pending-leave:${VICTIM}`), "留着＝下一位同名登录者替上一任退书").toBeNull();
    expect(localStorage.getItem(`novel-reader-pending-leave:${BYSTANDER}`), "别人的待办账不许动").not.toBeNull();
  });
});

/**
 * R4-5（第四轮复审）：同一发修法在 `deleteUserData` 那份名单里加的**那枚键**也要有牙。
 *
 * 与 R3-12 同族。这本账记的是"**这台**退过哪几本"（`src/sync/retired-books.ts` 写入），
 * 下一个用同名登录的人一同步就照着它把这几本**跳过**——他明明没退过，而服务器那头
 * 还认为 `joined`，于是那几本在他眼前永远搬不下来，且没有任何一处会告诉他为什么。
 */
describe("删用户时把这台「退过哪几本」的记号一起带走（R4-5）", () => {
  it("本人那份清掉；旁观者那份原样留着（它记的是另一份登录的账）", async () => {
    localStorage.setItem(`${RETIRED_BOOKS_KEY}:${VICTIM}`, JSON.stringify(["n1"]));
    localStorage.setItem(`${RETIRED_BOOKS_KEY}:${BYSTANDER}`, JSON.stringify(["n2"]));

    await deleteUserData(VICTIM);

    expect(localStorage.getItem(`${RETIRED_BOOKS_KEY}:${VICTIM}`), "留着＝下一位同名登录者替他跳过那几本，全程没人告诉他").toBeNull();
    expect(localStorage.getItem(`${RETIRED_BOOKS_KEY}:${BYSTANDER}`), "别人的记号不许动").not.toBeNull();
  });
});
