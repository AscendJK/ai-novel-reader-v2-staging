/**
 * server 文件 → 该跑哪只探针。空数组 = 没有已证的探针看着它。
 *
 * 两只脚本共用，别再抄第二份：
 *  - `audit-discrimination.mjs`：改了这些文件时该跑哪几只探针（还原法量判别力）；
 *  - `audit-import-graph.mjs`（覆盖地板）：静态 import 图**跨不过"探针另起进程跑后端、
 *    再发真 HTTP"这条边界**，所以映射过的文件在这里也算"有人看着"，标 `探针映射:` 前缀
 *    与真 import 分开。
 *
 * 判据与 verification-matrix §6 同源；新增探针时要一起改。
 *
 * 底下 `routes/index.js` / `routes/novels.js` / `routes/version.js` / `middleware/index.js`
 * 四只是 2026-09-23 补的，各自手工变异发跑过 `probe:boot`（一次一处，跑完立刻 `git restore`）：
 *  - 去掉 version 处理器 → "服务器启动并响应 /api/version" 红（探针对"起没起来"的判断本身就
 *    打在这个端点上，CORS 三态也走它）；
 *  - novels 列表回 500 → 26/27；
 *  - 两只 re-export 桶少一个名字 → 服务端 import 直接 SyntaxError，起不来。
 * `middleware/index.js` 顺带量到一件事：五个再导出里只有 `rateLimit` 有人从这个桶拿
 * （`routes/sync.js:19`），其余四个名字大家都直接 import `middleware/auth.js`。
 */
export const PROBE_FOR = {
  "server/index.js": ["probe:boot", "probe:proxy"],
  "server/admin.js": ["probe:boot"],
  "server/sync-handler.js": ["probe:maps", "probe:sync"],
  "server/routes/index.js": ["probe:boot"],
  // `probe:boot` 只对 `/api/novels` 列表发过一发"200 就通过"，路由真正管着的判定它碰不到。
  // 2026-09-23 那两条手工臂（列表回 500）随探针重写没了，10-13 重算地板时这一格报
  // **★ 无保护**。注意 `probe:reupload` **不在这儿**：它直接 import `database.js` 调
  // `insertNovel`，跨不过路由这一层（把上传处理器整段删掉它照样全绿）——它挂在 database.js 那格。
  // 10-13 新增 `probe:novels-http`：真 HTTP 打这 7 个端点，31 条判据（authNovel 挂在哪几处、
  // 客户端 id 认不认、指纹经不经 sanitize 与 fill-once、详情只回标题、join/leave 按人记账）；
  // 刀账见该脚本头上的 N1..N8。
  "server/routes/novels.js": ["probe:boot", "probe:novels-http"],
  "server/routes/version.js": ["probe:boot"],
  "server/middleware/index.js": ["probe:boot"],
  // 2026-09-26：`probe:boot` 现在**直接 import** 这一只并在进程内驱动假 req/res（27 条判据，
  // 台账在 probe-server-boot.mjs 那段注释里），所以它已经不只是"映射可达"，是有直接判据了。
  // 下面 rateLimit.js 同理：18 条进程内判据（假 req/res + 可控钟），13 刀台账在同一段注释里；
  // 其中"清扫真的删掉了过期条目"那一格**判不到**（闭包私有，删与不删对客户端不可区分），
  // 那一格留给仓库外长跑，别把这里读成"清扫逻辑全被看着"。
  "server/middleware/auth.js": ["probe:boot"],
  "server/middleware/rateLimit.js": ["probe:boot"],
  "server/routes/sync.js": ["probe:sync"],
  "server/routes/proxy.js": ["probe:proxy"],
  // `probe:model`（2026-10-13 补进映射）：它打的就是这一只里的 `/api/rag/model-proxy`
  // （回源下载那一条腿：空闲 30 秒闸、全局 10 分钟硬顶、客户端断开要掐掉那一发）。
  // 这一支是 #354 乙 那一批新建的探针，当时**没有**回头改这张表——所以"服务端判别力地板"
  // 有一格是空的（改坏了 `rag.js` 的回源腿，表上找不到该跑哪只探针）。第二轮审查 R2 之后补上。
  "server/routes/rag.js": ["probe:rag", "probe:model"],
  "server/rag-builder.js": ["probe:rag"],
  // `probe:hash`（同一次补的）：它**直接 import** `database.js` 起一只旧库、让那排
  // `try { ALTER } catch {}` 去升级，再读回三件事实（列有了／旧行还在／fill-once）。
  "server/database.js": ["probe:backup", "probe:maps", "probe:reupload", "probe:hash", "probe:sync-index"],
  // `content-hash.mjs` 是**假地板**：`probe:hash` 用 `pathToFileURL` + 动态 `import()` 在子进程里
  // 直接调它（6 种形状，含大写 64 位、`"abc"`、`+ "g"` 这些必须落 NULL 的），静态 import 图跟不过去；
  // 10-13 新增的 `probe:novels-http` 又从路由那一侧量了同一格（C2：`"NOT-A-HASH"` 必须落 NULL）。
  "server/lib/content-hash.mjs": ["probe:hash", "probe:novels-http"],
  "server/lib/engine-config.js": [],
  // 建索引时要真嵌入模型（23MB 权重），repo 三档都跑不到它的 happy path：探针只发坏输入，
  // 全在入 worker 之前就被路由拒了。但**真逻辑不在这儿**——分块/归一化/维度那些在
  // `server/lib/rag-worker-core.mjs`，它有单测 `src/rag/__tests__/rag-worker-core.test.ts`
  // 盯着（所以它不在地板里）。剩下这 38 行外壳（下载 → pipe → postMessage）真看着它的是
  // 仓库外第五档：R-C1 真拉权重并把索引建成、维度对上，R-C2 进度按服务端 current/total 推，
  // R-C3 检索第一条就命中目标章。别把这里的 [] 读成"完全没人管"。
  "server/rag-worker.mjs": [],
  // probe:tts-gen-timer 钉的是 tts-worker.py 的 gen 计时（R6G-03 写 stdin 起跳）
  "server/tts-worker.py": ["probe:tts-timer"],
};
