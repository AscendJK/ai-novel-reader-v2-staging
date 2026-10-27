import { test, expect } from "@playwright/test";
import { createFakeCloud } from "../../src/cloud/fake-cloud";
import {
  BOOK, CH_PATH, HASH, TITLE,
  cloudFingerprint, cloudWrites, connectCloud, localBook, makeServer, openDevice, pulledKinds, seedCloudCells,
} from "../fixtures/two-devices";

/**
 * F6（`docs/三端同步情形总表.md` §F 第 6 行）：**两台（同一个后端账号 ＋ 同一朵云）同时首次搬同一本**。
 *
 * §F 里其余几格各有一条判据，只有这一格要的是"两台**同时**动手"——它验的不是"再搬一次书"，
 * 而是**两台的搬书动作不会互相踩**：
 *  ① 每台各搬一次正文（`GET /api/novels/:id/chapters`）：谁也不替谁搬；**dev 档**因为
 *    `StrictMode` 双挂载量到的是 1～2 发 ⇒ 这一条只说「有界 ＋ 零写 ＋ 共享那份没动」；
 *    **"恰好一次"在 `specs-build/f6-two-devices.spec.ts` 那条产物档上量**（同一套台架、只差一个 project）。
 *  ② 两台都**没有往回去推**（`POST /api/novels` 0 发）："搬下来"不是"改一遍再传上去"；
 *  ③ 共享的那一份**一个字没动**：云上目录／那五格／桶里那只对象，两台动手前后的读数逐一对得上。
 *
 * 台架（两台＝两个 `browser.newContext()`、共享后端桩与假云、读本机库那只手）在同目录的
 * `../fixtures/two-devices.ts` 里——两档共用一份，免得改了一边另一边还绿。
 */

test("F6 两台同时首次搬同一本：各搬一次、两处零写、共享的那一份一个字没动", async ({ browser }) => {
  // 两台各自要跑"配云 + 两趟开机"，30 秒的全局预算不够（那不是判据该红的地方）
  test.setTimeout(120_000);

  const cloud = createFakeCloud({ books: [BOOK] });
  seedCloudCells(cloud);
  const server = makeServer();
  const a = await openDevice(browser, server.table, cloud);
  const b = await openDevice(browser, server.table, cloud);

  try {
    await connectCloud(a);
    await connectCloud(b);

    const before = cloudFingerprint(cloud);
    // 这一刻，这个账号上多了一本（别的设备导的）：两台都已经配好云了，"同时首次搬"从这里起跑
    server.state.hasBook = true;

    await Promise.all([a.page.reload(), b.page.reload()]);

    // 搬迁真发生了：每台都下了正文。
    //
    // ⚠ **"各下一次"在这一档里是 1～2 次，不是恰好 1**：dev 台架跑的是带 `StrictMode` 的开发构建
    // （`src/main.tsx:60`），挂载副作用会被跑两遍，而 `startSync` 里那个 `setTimeout` 在
    // `prepareSync` 的幂等闸**外面**（`useSyncOrchestration.ts:643-650`）⇒ 两趟开机**并发**跑、
    // 各自都还没看到本机那一行 ⇒ 各下一发（同一枚字节、同一个 novelId，写的是同一行，幂等）。
    // 生产产物不带这道双挂载（`npm run build` 出来的那份只跑一遍）。所以这一档**不声称"恰好一次"**，
    // 它声称的是下面这两条可判、且与档无关的事：**有界**（不是打转）＋**两台都没有往回去写**。
    await expect
      .poll(() => a.backend.count("GET", CH_PATH), { message: "甲得真把正文搬下来" })
      .toBeGreaterThan(0);
    await expect
      .poll(() => b.backend.count("GET", CH_PATH), { message: "乙也得真搬一次" })
      .toBeGreaterThan(0);

    // 两台各自真把它落进了本机库（那五格排在这一圈之后，所以它落地＝这一趟走完了）
    await expect.poll(() => localBook(a.page, TITLE), { message: "甲的本机库要真有这本" })
      .toEqual({ hash: HASH, chapters: 3 });
    await expect.poll(() => localBook(b.page, TITLE), { message: "乙的本机库也要真有这本" })
      .toEqual({ hash: HASH, chapters: 3 });

    const 甲搬 = a.backend.count("GET", CH_PATH);
    const 乙搬 = b.backend.count("GET", CH_PATH);
    const 诊断 = () =>
      `甲：列表 ${a.backend.count("GET", "/api/novels")} 发／正文 ${甲搬} 发／云读 ${a.cloud.restHits().length} 发；` +
      `乙：列表 ${b.backend.count("GET", "/api/novels")} 发／正文 ${乙搬} 发／云读 ${b.cloud.restHits().length} 发`;
    // 第七轮 P2：静默观察窗不再用固定 2.5s 硬等——「没打转」是个稳定态，等**两台都
    // 稳定**（计数不再增长）即可，上限给足；满载慢机上第三发正文若在 2.5s 后才落地，
    // 固定窗的两条断言会同时读错
    await expect
      .poll(
        () => [a.backend.count("GET", CH_PATH), b.backend.count("GET", CH_PATH)] as const,
        { timeout: 15_000, message: `等两台正文搬运稳定（${诊断()}）` },
      )
      .toEqual([甲搬, 乙搬]);
    expect(a.backend.count("GET", CH_PATH), `搬完还接着搬＝在打转（${诊断()}）`).toBe(甲搬);
    expect(b.backend.count("GET", CH_PATH), `搬完还接着搬＝在打转（${诊断()}）`).toBe(乙搬);
    expect(甲搬, `一台一顿猛下（${诊断()}）`).toBeLessThanOrEqual(2);
    expect(乙搬, `一台一顿猛下（${诊断()}）`).toBeLessThanOrEqual(2);

    // 五格：每台各拉一次（这是"开机那一趟"，与「读取云端书库」那颗按钮无关）
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      await expect
        .poll(() => pulledKinds(d.cloud), { message: `${名}开机那一趟要把云上五格各取一回` })
        .toEqual(["graphs", "maps", "notes", "progress", "summaries"]);
    }

    // ①②两台都零写：搬下来是一回事，往回去推是另一回事
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      expect(d.backend.count("POST", "/api/novels"), `${名}把刚搬下来的书又推回后端＝多此一举的写`).toBe(0);
      expect(d.backend.count("PATCH", "/api/novels/**"), `${名}不该改后端任何一行`).toBe(0);
      expect(cloudWrites(d.cloud).map((h) => `${h.method} ${h.path}`), `${名}对云端一个字节都不许写`).toEqual([]);
    }

    // ③共享的那一份：两台的动作合起来也没改动云上任何一格
    expect(cloudFingerprint(cloud), "两台搬同一本之后，云上那几行与桶里那只对象应当逐字对得上").toBe(before);
  } finally {
    await a.ctx.close();
    await b.ctx.close();
  }
});
