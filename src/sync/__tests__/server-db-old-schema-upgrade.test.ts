/**
 * B8：旧后端库的补列迁移。
 *
 * `database.js` 启动时对 summaries/notes 做了一串 `ALTER TABLE ADD COLUMN`
 * （updated_at / deleted / used_fallback / truncated），再把 updated_at 用 created_at 回填。
 * 现有探针只覆盖 maps 主键与 novels 指纹，这一串"老库升上来还能不能读、还能不能写新列"
 * 没有判据。这里用真 SQLite 文件按旧形状建库，再让产品模块自己打开。
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB_PATH = path.join(os.tmpdir(), `anr-old-server-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_READER_DB_PATH = DB_PATH;

// @ts-expect-error - better-sqlite3 无类型声明（后端原生模块，测试只按运行时用）
const Database = (await import("better-sqlite3")).default;
const raw = new Database(DB_PATH);
raw.exec(`
  CREATE TABLE summaries (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL,
    chapter_id TEXT,
    chapter_title TEXT,
    username TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    tokens_used INTEGER DEFAULT 0,
    created_at INTEGER,
    type TEXT DEFAULT 'chapter'
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL,
    chapter_id TEXT,
    chapter_title TEXT,
    username TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    source TEXT DEFAULT 'user',
    source_label TEXT,
    created_at INTEGER
  );
`);
raw.prepare("INSERT INTO summaries (id, novel_id, chapter_id, chapter_title, username, content, tokens_used, created_at, type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
  .run("old-sum", "old-novel", "old-ch", "第一章", "old-user", "旧摘要", 3, 1000, "chapter");
raw.prepare("INSERT INTO notes (id, novel_id, chapter_id, chapter_title, username, content, source, source_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
  .run("old-note", "old-novel", "old-ch", "第一章", "old-user", "旧笔记", "user", "", 1000);
raw.close();

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");

afterAll(() => {
  db.db.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(DB_PATH + suffix, { force: true });
  }
});

describe("B8｜旧后端库补列迁移", () => {
  it("四枚新列都补上了，旧行还在", () => {
    const summaryCols = new Set(db.db.prepare("PRAGMA table_info(summaries)").all().map((c: { name: string }) => c.name));
    const noteCols = new Set(db.db.prepare("PRAGMA table_info(notes)").all().map((c: { name: string }) => c.name));
    for (const c of ["updated_at", "deleted", "used_fallback", "truncated"]) {
      expect(summaryCols, `summaries 缺列 ${c}`).toContain(c);
    }
    for (const c of ["updated_at", "deleted"]) {
      expect(noteCols, `notes 缺列 ${c}`).toContain(c);
    }

    const summaries = db.getSummaries("old-user", "old-novel");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].content).toBe("旧摘要");
    // updated_at 用 created_at 回填，不是留在 0
    expect(summaries[0].updated_at).toBe(1000);

    const notes = db.getNotes("old-user", "old-novel");
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toBe("旧笔记");
  });

  it("补列之后新写入能用新字段：truncated/used_fallback 落住，墓碑能隐藏旧笔记", () => {
    db.upsertSummary({
      id: "old-sum", novelId: "old-novel", chapterId: "old-ch", chapterTitle: "第一章",
      username: "old-user", content: "新摘要", tokensUsed: 4, createdAt: 1000, updatedAt: 2000,
      type: "chapter", usedFallback: true, truncated: true,
    });
    const s = db.getSummaries("old-user", "old-novel")[0];
    expect(s.content).toBe("新摘要");
    expect(s.used_fallback).toBe(1);
    expect(s.truncated).toBe(1);

    db.upsertNote({
      id: "old-note", novelId: "old-novel", chapterId: "old-ch", chapterTitle: "第一章",
      username: "old-user", content: "", source: "user", sourceLabel: "", createdAt: 1000,
      updatedAt: 2000, deleted: 1,
    });
    expect(db.getNotes("old-user", "old-novel"), "补齐 deleted 列后墓碑才藏得住").toHaveLength(0);
  });
});
