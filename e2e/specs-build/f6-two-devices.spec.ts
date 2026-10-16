import { test, expect } from "@playwright/test";
import {
  BOOK, CH_PATH, HASH, TITLE,
  cloudFingerprint, cloudWrites, connectCloud, localBook, makeServer, openDevice, pulledKinds, seedCloudCells,
} from "../fixtures/two-devices";
import { createFakeCloud } from "../../src/cloud/fake-cloud";

/**
 * F6（`docs/三端同步情形总表.md` §F 第 6 行）：**两台（同一个后端账号 ＋ 同一朵云）同时首次搬同一本**。
 * 这一档与 dev 那一档（`specs/b5-two-devices.spec.ts`）共用同一套台架（`fixtures/two-devices.ts`），
 * **只差在两处**：
 *
 * 1. **跑的是构建产物**（`dist/`，由 `e2e/serve-dist.mjs` 伺服）——那里**没有 `StrictMode`**，
 *    挂载副作用只跑一遍 ⇒ 才谈得上这一档要量的那句 **"每台的正文恰好一发"**。
 *    dev 那一档带着双挂载，量到的是 1～2 发，所以它只说「有界」；**那一格一直没在产物上量过**
 *    （2026-10-16 之前 §P 里那句"没量它"就是这个）。
 * 2. 因此下面的正文那一发按 **=== 1** 判，而不是 `<= 2`；其余三条（零写、五格各一回、共享那份没动）
 *    与 dev 档逐字相同。
 *
 * ⚠ 这一档的页面**会自己刷新**（SW 接管那一下，`scripts/coi-sw.js`）：刷在新的那一趟里等于
 * **又来一趟开机**，正文那一发会变成 2。所以起跑前先等"接管到位且不再刷"，
 * 而不是抢在自刷新之前读一个数（那一读要么红在工具自己手里、要么正好量到半途那一趟）。
 */

/** 与 dev 档同一个写法：产物不新就直接红，别拿旧 dist 量出假绿（同 H 组 beforeEach 那条） */
test.beforeEach(async ({ baseURL }) => {
  test.setTimeout(180_000);
  const stale = await (await fetch(new URL("__e2e-dist-stale", baseURL ?? "").href)).text();
  if (stale !== "fresh") {
    throw new Error(`dist/ 比源码旧（${stale}）：先 npm run build，或把手工挂着的 e2e/serve-dist.mjs 停掉再跑`);
  }
});

/** 这一页现在被 SW 接管到什么程度：接管了没有、跨源隔离了没有、自刷新了几次 */
function swStateInPage(): { ctrl: boolean; coi: boolean; reloads: number } {
  return {
    ctrl: !!navigator.serviceWorker.controller,
    coi: window.crossOriginIsolated,
    reloads: Number(sessionStorage.getItem("coi-reload-count") ?? "0"),
  };
}

/**
 * 等这台"接管到位 + 不再自刷新"。
 *
 * 两件事都要等：`ctrl && coi` 说明 SW 那段注入真跑过了（`coi-sw.js`）；**刷新次数连着三次读完一样**
 * 说明那一下自刷新是真过去了。只等前者不等后者，就会把"马上就要刷"的那一页当成稳态——
 * 而刷新一来，**设置屏那几步会被冲掉**（实测：云端登录按下去，页面自己导航，登录态当场丢，
 * 红在 `已登录这台浏览器的云端账号` 那句上），被测的那趟开机也重新开始、读到的数不作数。
 */
async function waitSwSettled(page: import("@playwright/test").Page): Promise<void> {
  let last = -1;
  let same = 0;
  await expect
    .poll(async () => {
      const s = await page.evaluate(swStateInPage).catch(() => null);
      if (!s || !s.ctrl || !s.coi) { last = -1; same = 0; return false; }
      same = s.reloads === last ? same + 1 : 0;
      last = s.reloads;
      return same >= 3;
    }, { timeout: 40_000, message: "SW 接管之后要自己静下来（连着三读都不再自刷新）才有稳态可量" })
    .toBe(true);
}

test("F6（产物档）：两台同时首次搬同一本 ⇒ 每台的正文**恰好一发**、两处零写、共享那份一个字没动", async ({ browser }) => {
  const cloud = createFakeCloud({ books: [BOOK] });
  seedCloudCells(cloud);
  const server = makeServer();
  const a = await openDevice(browser, server.table, cloud);
  const b = await openDevice(browser, server.table, cloud);

  try {
    // **先静下来再配云**：SW 接管那一下会自己刷新页面，而设置屏那几步（开关／地址／钥匙／登录）
    // 刷一次就全没了（实测红在"已登录这台浏览器的云端账号"那句上）。两处都等：配云前一次、
    // 配完再一次——后者是确认这一路没再刷（读数的前提）。
    await Promise.all([waitSwSettled(a.page), waitSwSettled(b.page)]);
    await connectCloud(a);
    await connectCloud(b);
    await Promise.all([waitSwSettled(a.page), waitSwSettled(b.page)]);

    const before = cloudFingerprint(cloud);
    // 这一刻，这个账号上多了一本（别的设备导的）：两台都已经配好云了，"同时首次搬"从这里起跑
    server.state.hasBook = true;

    await Promise.all([a.page.reload(), b.page.reload()]);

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

    // 落定之后再等一会儿：**打转**（同一趟被跑两遍）在这一档里也会露成 2 发
    await new Promise((r) => setTimeout(r, 3_000));
    // 这一档没有 StrictMode 双挂载 ⇒ **恰好一发**（多一发就是同一趟跑了两次；
    // dev 档量到 2 是台架形状，不是产品行为——两档的差别就在这一句上）
    expect(a.backend.count("GET", CH_PATH), `甲这一台应当是恰好一发（${await 诊断(a)}）`).toBe(1);
    expect(b.backend.count("GET", CH_PATH), `乙这一台应当是恰好一发（${await 诊断(b)}）`).toBe(1);

    // 五格：每台各拉一次（这是"开机那一趟"，与「读取云端书库」那颗按钮无关）
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      await expect
        .poll(() => pulledKinds(d.cloud), { message: `${名}开机那一趟要把云上五格各取一回` })
        .toEqual(["graphs", "maps", "notes", "progress", "summaries"]);
    }

    // 两台都零写：搬下来是一回事，往回去推是另一回事
    for (const [名, d] of [["甲", a], ["乙", b]] as const) {
      expect(d.backend.count("POST", "/api/novels"), `${名}把刚搬下来的书又推回后端＝多此一举的写`).toBe(0);
      expect(d.backend.count("PATCH", "/api/novels/**"), `${名}不该改后端任何一行`).toBe(0);
      expect(cloudWrites(d.cloud).map((h) => `${h.method} ${h.path}`), `${名}对云端一个字节都不许写`).toEqual([]);
    }

    // 共享的那一份：两台的动作合起来也没改动云上任何一格
    expect(cloudFingerprint(cloud), "两台搬同一本之后，云上那几行与桶里那只对象应当逐字对得上").toBe(before);
  } finally {
    await a.ctx.close();
    await b.ctx.close();
  }
});

/** 红了要能一眼看出是"多发"还是"根本没发"：把三个计数连成一句（同 dev 档那条诊断） */
async function 诊断(d: import("../fixtures/two-devices").Device): Promise<string> {
  return `列表 ${d.backend.count("GET", "/api/novels")} 发／正文 ${d.backend.count("GET", CH_PATH)} 发／云读 ${d.cloud.restHits().length} 发`;
}
