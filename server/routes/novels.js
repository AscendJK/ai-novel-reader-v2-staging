/**
 * 小说相关路由
 */

import { Router } from "express";
import crypto from "node:crypto";
import * as db from "../database.js";
import { authNovel, optionalAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { sanitizeContentHash } from "../lib/content-hash.mjs";

const router = Router();

// GET /api/novels — 书库清单；带 token 时附上**这个人**的 joined 位（身份只认 token，不认 query）
router.get("/", optionalAuth, (req, res) => {
  try {
    // **身份只认 token，不认 query**（2026-10-15 审查 ②）：以前 `?username=某人` 不登录就能读到
    // 那个人书架在不在架上（真打读数：bob 拿自己的令牌问 alice 的名字，读回 alice 的 joined=true）。
    // 没登录 ⇒ 只给书库清单，一行 joined 位都不带（谁在架上属于那个人自己的事）。
    const username = req.username;
    res.json(username ? db.listNovelsWithUserStatus(username) : db.listNovels());
  } catch (e) {
    console.error("[novels] list error:", e);
    res.status(500).json({ error: "查询失败" });
  }
});

// GET /api/novels/:id — novel meta + chapter list (titles only, no content)
router.get("/:id", (req, res) => {
  try {
    const novel = db.getNovel(req.params.id);
    if (!novel) return res.status(404).json({ error: "小说未找到" });
    const chapters = db.getChapterList(req.params.id);
    res.json({ novel, chapters });
  } catch (e) {
    console.error("[novels] get error:", e);
    res.status(500).json({ error: "查询失败" });
  }
});

// GET /api/novels/:id/chapters — all chapters with content (for auto-join)
router.get("/:id/chapters", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    // 未知 id 要 404：`getAllChapters` 对不存在的书回空数组，客户端会把「查无此书」
    // 读成「这本书 0 章」，然后拿一本 0 章的书进书架（2026-10-15 审查 E10）
    if (!db.getNovel(req.params.id)) return res.status(404).json({ error: "小说未找到" });
    const chapters = db.getAllChapters(req.params.id);
    res.json(chapters);
  } catch (e) {
    console.error("[novels] get chapters error:", e);
    res.status(500).json({ error: "获取章节失败" });
  }
});

// GET /api/novels/:id/chapters/:index — single chapter content
router.get("/:id/chapters/:index", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const ch = db.getChapter(req.params.id, parseInt(req.params.index, 10));
    if (!ch) return res.status(404).json({ error: "章节未找到" });
    res.json(ch);
  } catch (e) {
    console.error("[novels] get chapter error:", e);
    res.status(500).json({ error: "获取章节失败" });
  }
});

// POST /api/novels — upload/import a novel (parsed JSON from frontend)
// 限流（2026-10-15 审查 E12）：这条路是唯一能吃下 50MB 正文的写端点，以前一个闸都没有。
// 上限取 120/分＝"防跑飞"，不是安全闸——局域网自用模型下客户端可信，而"新设备自动搬整架"
// 会连续 POST（一本一发），闸门定太紧会把那条腿掐掉。
router.post("/", rateLimit(120), (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const { novel, chapters } = req.body;
    if (!novel || !chapters) return res.status(400).json({ error: "novel and chapters required" });

    // Use client-provided ID if present (for sync consistency), otherwise generate server-side
    // Note: 采纳客户端 id ⇒ 同一 id 的重传是"更新"（元数据以后到那次为准、章节全量替换），
    // 这正是"孤儿补传"那条腿需要的形状；局域网内客户端可信。
    const novelId = novel.id || crypto.randomUUID();
    // 字节指纹只有客户端算得出（后端收到的是解析后的正文，不是那份字节）；这一格要下发给别人当身份用，
    // 所以形状不对就落 NULL，别把半截字符串存成一本"看起来有身份"的书。**但要说出来**：
    // 它落不上＝这本在云端永远挂不住那一格，静默丢弃是最难查的一种（2026-10-15 审查 E9）
    const cleanHash = sanitizeContentHash(novel.contentHash);
    const hashDropped = !!novel.contentHash && !cleanHash;

    // novel 那一行与它的章节同一事务落（2026-10-15 审查 E1）：分开调会留下"书在、0 章"的半截行
    db.upsertNovelWithChapters({
      id: novelId,
      title: novel.title,
      author: novel.author || null,
      fileName: novel.fileName || "",
      fileFormat: novel.fileFormat || "txt",
      totalChars: novel.totalChars || 0,
      chapterCount: novel.chapterCount || chapters.length,
      contentHash: cleanHash,
      createdAt: novel.createdAt || Date.now(),
      updatedAt: Date.now(),
    }, chapters.map((ch, i) => ({
      ...ch,
      novelId,
      // 章 id **一律服务端按本书生成**，不采纳客户端带来的那一个（2026-10-15 审查）：
      // 采纳等于"谁都能拿别人那本的章 id 把自己的章 REPLACE 过去、把那本的一章抢走"
      // （真打读数：bob 冒用 alice 那本的章 id 上传 ⇒ alice 那本 2 章变 1 章）。
      // 客户端自己的 id 本来就是同一个形状（`parsers/utils.ts` 的 `${novelId}-ch${i}`）⇒ 正常路径一字不变。
      id: `${novelId}-ch${i}`,
    })));
    console.log(`[novel] uploaded: "${novel.title}" (${chapters.length} chapters, ${novel.totalChars || 0} chars) → ${novelId.slice(0, 8)}`);
    res.json(hashDropped ? { ok: true, novelId, hashDropped: true } : { ok: true, novelId });
  } catch (e) {
    console.error("[novel] upload failed:", e);
    res.status(500).json({ error: "上传失败" });
  }
});

// PATCH /api/novels/:id/hash — 给老书补上那一格字节指纹（第五轮「补指纹升级」块 2）
// 老书（指纹功能上线之前导的）在本机与后端两处都没有 `content_hash`，而它是**别的设备**按内容
// 认出这本的唯一凭据；客户端指认原文件之后只补得动自己那一行，这一发是后端那一半。
// 闸＝authNovel（登录即可，与 E5-A 的既定模型一致：这一层没有"这本书是你的"这个概念）；
// 形状＝`sanitizeContentHash`（只认 64 位小写十六进制，脏形状 400 且库里一个字不动）；
// 口径＝**fill-once**（`database.js` 的 `setNovelContentHash`），`changed:false` ＝原来已经有一枚、没改写。
router.patch("/:id/hash", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const hash = sanitizeContentHash(req.body?.contentHash);
    if (!hash) return res.status(400).json({ error: "contentHash 必须是 64 位小写十六进制（sha256）" });
    // 未知 id 要 404（与 `/chapters` 同一口径）：不然 `changed:false` 会把"这本压根不在库里"
    // 与"这本已经有一枚指纹了"混成同一句回执，客户端就只能说一句含糊的话
    if (!db.getNovel(req.params.id)) return res.status(404).json({ error: "小说未找到" });
    const changed = db.setNovelContentHash(req.params.id, hash);
    console.log(`[novel] hash ${changed ? "补上" : "已有（没改写）"}: ${req.params.id.slice(0, 8)}`);
    res.json({ ok: true, changed });
  } catch (e) {
    console.error("[novel] patch hash failed:", e);
    res.status(500).json({ error: "补指纹失败" });
  }
});

// POST /api/novels/:id/join — user adds novel to their bookshelf
// 第八轮 P1：账号级 leave 留了墓碑（user_novels.left_at）。同步的自动恢复腿（不带
// rejoin）撞上墓碑回 410——那是"另一台本机还有副本就把 A 的删除撤销掉"的那扇门；
// 只有导入/书库手动加入这两条**用户亲手**的腿带 `rejoin:true` 才摘墓碑。
router.post("/:id/join", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    const novel = db.getNovel(req.params.id);
    if (!novel) return res.status(404).json({ error: "小说未找到" });
    const result = db.joinNovel(req._username, req.params.id, req.body?.rejoin === true);
    if (result.blocked) {
      return res.status(410).json({ error: "left_tombstone", detail: "这本已在这个账号上退掉；重新导入或从书库手动加入才会回来" });
    }
    console.log(`[novel] ${req._username} joined${result.rejoined ? "(rejoin)" : ""}: "${novel.title}" (${req.params.id.slice(0, 8)})`);
    res.json({ ok: true });
  } catch (e) {
    console.error("[novel] join failed:", e);
    res.status(500).json({ error: "加入书架失败" });
  }
});

// POST /api/novels/:id/leave — user removes novel from bookshelf (keeps novel on server)
router.post("/:id/leave", (req, res) => {
  if (!authNovel(req, res)) return;
  try {
    db.leaveNovel(req._username, req.params.id);
    res.json({ ok: true });
  } catch (e) {
    console.error("[novel] leave failed:", e);
    res.status(500).json({ error: "操作失败" });
  }
});

export default router;
