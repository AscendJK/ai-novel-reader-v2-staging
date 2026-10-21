/**
 * `server/cloud-schema.sql` 的幂等性回归（2026-10-21 真云撞出来的）。
 *
 * 症状：整份脚本第二次跑，向量五张表那一族只 drop 了 select，
 * `create policy "anr_vectors_bge_insert"` 直接撞 42710 already exists，
 * 整段回滚——新加的合并函数也跟着没装上。
 * 这里不执行 SQL（CI 没有 pgvector），只守“四类策略都必须先 drop”这条形状；
 * 真正的语法/RLS/并发由本地 PostgreSQL 台架与真云验收覆盖。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SQL = fs.readFileSync(path.resolve(process.cwd(), "server/cloud-schema.sql"), "utf-8");
const OPS = ["select", "insert", "update", "delete"] as const;

describe("cloud-schema 幂等：每条 create policy 前都有同名 drop", () => {
  it("向量五表（DO 块）：四类策略各有一条 drop policy if exists", () => {
    for (const op of OPS) {
      expect(SQL, `向量表少了 ${op} 的 drop；第二次跑会撞 42710`).toContain(
        `drop policy if exists "anr_vectors_%1$s_${op}"`,
      );
    }
  });

  it("书目录／小数据／存储桶三族：四类策略也都有 drop", () => {
    for (const family of ["anr_books", "anr_data", "anr_library"]) {
      for (const op of OPS) {
        expect(SQL, `${family} 少了 ${op} 的 drop`).toContain(
          `drop policy if exists "${family}_${op}"`,
        );
      }
    }
  });

  it("§5b 的合并函数与授权在脚本里（真正的语义由台架验）", () => {
    expect(SQL).toContain("create or replace function public.merge_cell_json");
    expect(SQL).toContain("create or replace function public.merge_cloud_cell");
    expect(SQL).toContain(
      "revoke all on function public.merge_cloud_cell(text, text, jsonb, timestamptz) from public, anon",
    );
    expect(SQL).toContain(
      "grant execute on function public.merge_cloud_cell(text, text, jsonb, timestamptz) to authenticated",
    );
  });
});
