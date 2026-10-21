#!/bin/bash
# 整份 server/cloud-schema.sql 的幂等回归（Linux/WSL；需要 postgresql + pgvector）。
#
# 2026-10-21 真云撞过 42710：向量五表只 drop 了 select，insert/update/delete 没 drop，
# 第二次跑整份脚本必红。这个台架把 Supabase 侧的 auth/storage/roles/publication 做成最小
# stub，把整份脚本连续跑两遍，再核策略数、函数、向量维度、Realtime 挂载与合并 RPC。
#
# 用法（WSL）：
#   sudo apt-get install -y postgresql-16-pgvector   # 只装一次
#   bash scripts/probe-cloud-schema-idempotent.sh
# 环境：PGBIN（默认 /usr/lib/postgresql/16/bin）、ANR_SCHEMA_PORT（默认 55434）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PORT="${ANR_SCHEMA_PORT:-55434}"
DATA="${TMPDIR:-/tmp}/anr-schema-pg"
SOCK=/tmp
PSQL="$PGBIN/psql -p $PORT -h $SOCK -v ON_ERROR_STOP=1"

if [ "$(id -u)" -eq 0 ]; then
  AS_PG="su postgres -c"
  mkdir -p "$DATA"
  chown postgres:postgres "$DATA"
else
  AS_PG="bash -c"
fi

cleanup() {
  $AS_PG "$PGBIN/pg_ctl -D $DATA stop -m fast" >/dev/null 2>&1 || true
  rm -rf "$DATA"
}
trap cleanup EXIT

if [ -f "$DATA/postmaster.pid" ]; then
  $AS_PG "$PGBIN/pg_ctl -D $DATA stop -m fast" >/dev/null 2>&1 || true
fi
rm -rf "$DATA"
if [ "$(id -u)" -eq 0 ]; then
  mkdir -p "$DATA"; chown postgres:postgres "$DATA"
fi

$AS_PG "$PGBIN/initdb -D $DATA -A trust --no-locale -E UTF8" >/tmp/anr-schema-initdb.log 2>&1
$AS_PG "$PGBIN/pg_ctl -D $DATA -o '-p $PORT -k $SOCK' -l /tmp/anr-schema-pg.log -w start" >/dev/null

cat > /tmp/anr-schema-stub.sql <<'SQL'
create role authenticated nologin;
create role anon nologin;
create role supabase_realtime_admin nologin;
create schema auth;
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
grant usage on schema auth to authenticated, anon;
grant execute on function auth.jwt() to authenticated, anon;
grant execute on function auth.uid() to authenticated, anon;
create schema storage;
create table storage.buckets (
  id text primary key, name text not null, public boolean not null default false, file_size_limit bigint
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text
);
alter table storage.objects enable row level security;
create publication supabase_realtime;
SQL

$AS_PG "$PSQL -d postgres -f /tmp/anr-schema-stub.sql" >/tmp/anr-schema-stub.log 2>&1
# 第一遍 + 第二遍：第二遍必须在已有策略/触发器/发布成员上仍然成功
$AS_PG "$PSQL -d postgres -f $ROOT/server/cloud-schema.sql" >/tmp/anr-schema-run1.log 2>&1
$AS_PG "$PSQL -d postgres -f $ROOT/server/cloud-schema.sql" >/tmp/anr-schema-run2.log 2>&1

cat > /tmp/anr-schema-verify.sql <<'SQL'
\pset tuples_only on
select 'policies=' || count(*) from pg_policies
 where schemaname in ('public','storage')
   and (tablename in ('cloud_books','cloud_data','objects') or tablename like 'cloud_rag_vectors_%')
   and policyname like 'anr\_%';
select 'tables=' || count(*) from information_schema.tables
 where table_schema='public'
   and (table_name in ('cloud_books','cloud_data') or table_name like 'cloud_rag_vectors_%');
select 'functions=' || count(*) from pg_proc
 where proname in ('merge_cell_json','merge_cloud_cell','put_cloud_cell_if_newer','match_rag_chunks','cloud_data_stamp');
select 'rpc_invoker=' || bool_and(not prosecdef)::text from pg_proc
 where proname in ('merge_cell_json','merge_cloud_cell','match_rag_chunks','put_cloud_cell_if_newer');
select 'dims=' || string_agg(a.atttypmod || ':' || c.relname, ',' order by c.relname)
  from pg_attribute a join pg_class c on a.attrelid = c.oid
 where c.relkind = 'r' and c.relname like 'cloud_rag_vectors_%' and a.attname = 'embedding';
select 'realtime=' || count(*) from pg_publication_tables
 where pubname='supabase_realtime' and tablename='cloud_data';
select 'bucket=' || count(*) from storage.buckets where id='library';

set role authenticated;
set request.jwt.claims = '{"sub":"schema-probe"}';
do $$
declare
  r jsonb;
  row_stamp timestamptz;
  now_ms bigint := floor(extract(epoch from now()) * 1000)::bigint;
  -- 30 天那把必须是 bigint 字面量：`30 * 86400000` 在 int4 里会溢出（integer out of range，2026-10-21 台架真撞上）
  future_ms bigint := floor(extract(epoch from now()) * 1000)::bigint + 30 * 86400000::bigint;
begin
  -- ① 首写：a＋一条墓碑 d
  r := public.merge_cloud_cell(
    'notes','probe-schema',
    '{"v":1,"items":[{"id":"a","updatedAt":10,"text":"A0"},{"id":"d","updatedAt":10,"deleted":true}]}'::jsonb,
    now());
  if jsonb_array_length(r->'items') <> 2 then
    raise exception 'first merge returned % items', jsonb_array_length(r->'items');
  end if;

  -- ② 真合并：b 必须并进来；a 的旧戳不许盖掉新的；d 的新戳把墓碑复活
  r := public.merge_cloud_cell(
    'notes','probe-schema',
    '{"v":1,"items":[{"id":"b","updatedAt":20,"text":"B"},{"id":"a","updatedAt":5,"text":"A-old"},{"id":"d","updatedAt":20,"text":"D-revived"}]}'::jsonb,
    now());
  if jsonb_array_length(r->'items') <> 3 then
    raise exception 'union merge returned % items', jsonb_array_length(r->'items');
  end if;
  if not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='a' and e->>'text'='A0') then
    raise exception 'older item overwrote newer one';
  end if;
  if not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='b' and e->>'text'='B') then
    raise exception 'new item was not unioned in';
  end if;
  if not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='d' and e->>'text'='D-revived') then
    raise exception 'newer item did not replace tombstone';
  end if;
  if exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='d' and e ? 'deleted') then
    raise exception 'resurrected item still carries deleted';
  end if;

  -- ③ 平局：同 id 同戳，已有那条赢（服务端规则，不许让到达顺序掷硬币）
  r := public.merge_cloud_cell(
    'notes','probe-schema',
    '{"v":1,"items":[{"id":"a","updatedAt":10,"text":"A-tie"}]}'::jsonb,
    now());
  if not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='a' and e->>'text'='A0') then
    raise exception 'tie did not keep existing item';
  end if;

  -- ④ 条目那把 >24h 的未来戳不可信 ⇒ 落库前钳成到达时刻（2026-10-21 制作人拍「甲」）：
  --    不钳的那一格谁也改不动（每台都比不过 2099），取回又按到达时刻把本机盖掉＝静默丢数据
  r := public.merge_cloud_cell(
    'notes','probe-clamp',
    jsonb_build_object('v',1,'items', jsonb_build_array(
      jsonb_build_object('id','x','updatedAt',future_ms,'text','对面钟快了')), 'deleted', false),
    now());
  if exists (select 1 from jsonb_array_elements(r->'items') e where (e->>'updatedAt')::bigint > now_ms + 86400000) then
    raise exception 'future item stamp was not clamped';
  end if;
  -- 钳完之后同一 id 的正常编辑必须赢（这才是"那一格恢复健康"）
  r := public.merge_cloud_cell(
    'notes','probe-clamp',
    jsonb_build_object('v',1,'items', jsonb_build_array(
      jsonb_build_object('id','x','updatedAt',now_ms + 1000,'text','本机这条')), 'deleted', false),
    now());
  if not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'id'='x' and e->>'text'='本机这条') then
    raise exception 'normal write lost to a clamped future stamp';
  end if;

  -- ⑤ 行上那把 >24h 的未来戳同样钳掉：否则 ㉛ 会一直把这行当"钟不可信"，每次取回都用到达时刻判赢
  r := public.merge_cloud_cell(
    'notes','probe-clamp-row',
    jsonb_build_object('v',1,'items', jsonb_build_array(
      jsonb_build_object('id','y','updatedAt',future_ms,'text','未来行')), 'deleted', false),
    '2099-01-01T00:00:00Z'::timestamptz);
  select c.updated_at into row_stamp from public.cloud_data c
    where c.kind = 'notes' and c.key = 'probe-clamp-row';
  if row_stamp > now() + interval '24 hours' then
    raise exception 'future row stamp was not clamped（读回 %）', row_stamp;
  end if;
end $$;
reset role;
select 'rpc_merge=ok';

-- §5c：进度/整叠 CAS（迟到旧写、平局、未来钟、墓碑复活）
set role authenticated;
set request.jwt.claims = '{"sub":"schema-probe"}';
do $$
declare
  r jsonb;
  t1 timestamptz := now() - interval '1 hour';
  t0 timestamptz := now() - interval '2 hours';
  tf timestamptz := now() + interval '60 seconds';
begin
  -- ① 先写新章 2
  r := public.put_cloud_cell_if_newer('progress','probe-cas-progress','{"chapterIndex":2}'::jsonb, t1, false);
  if not (r->>'won')::boolean then raise exception 'first CAS did not win'; end if;
  -- ② 旧章 1 晚到：不许赢，读回仍是 2
  r := public.put_cloud_cell_if_newer('progress','probe-cas-progress','{"chapterIndex":1}'::jsonb, t0, false);
  if (r->>'won')::boolean then raise exception 'late old progress won'; end if;
  if (r->'json'->>'chapterIndex')::int <> 2 then raise exception 'late old progress overwrote cloud'; end if;
  -- ③ 同戳平局：已有行赢
  r := public.put_cloud_cell_if_newer('progress','probe-cas-progress','{"chapterIndex":5}'::jsonb, t1, false);
  if (r->>'won')::boolean then raise exception 'tie did not keep existing'; end if;
  if (r->'json'->>'chapterIndex')::int <> 2 then raise exception 'tie changed cloud'; end if;
  -- ④ 2099 未来钟：钳到 now，不许把 2099 落库；随后 t+60s 的正常写能赢
  r := public.put_cloud_cell_if_newer('progress','probe-cas-progress','{"chapterIndex":3}'::jsonb, '2099-01-01T00:00:00Z'::timestamptz, false);
  if not (r->>'won')::boolean then raise exception 'future clamp did not win'; end if;
  if (r->>'updated_at')::timestamptz > now() + interval '24 hours' then raise exception 'future stamp was not clamped'; end if;
  r := public.put_cloud_cell_if_newer('progress','probe-cas-progress','{"chapterIndex":4}'::jsonb, tf, false);
  if not (r->>'won')::boolean then raise exception 'normal write after clamp did not win'; end if;

  -- ⑤ 整叠：墓碑写入 → 新时刻复活（deleted 必须显式清掉）
  r := public.put_cloud_cell_if_newer('maps','probe-cas-stack',
    '{"v":1,"data":{"places":[]},"updatedAt":1000,"deleted":1000}'::jsonb, t1, true);
  if not (r->>'won')::boolean or not (r->>'deleted')::boolean then raise exception 'stack tombstone did not win'; end if;
  r := public.put_cloud_cell_if_newer('maps','probe-cas-stack',
    '{"v":1,"data":{"places":[{"name":"复活"}]},"updatedAt":2000}'::jsonb, tf, false);
  if not (r->>'won')::boolean then raise exception 'stack resurrection did not win'; end if;
  if (r->>'deleted')::boolean then raise exception 'stack resurrection kept deleted=true'; end if;
  r := public.put_cloud_cell_if_newer('maps','probe-cas-stack',
    '{"v":1,"data":{"places":[{"name":"旧"}]},"updatedAt":1500}'::jsonb, t1, false);
  if (r->>'won')::boolean then raise exception 'late old stack won'; end if;
end $$;
reset role;
select 'cas=ok';

set role anon;
set request.jwt.claims = '{}';
do $$
begin
  begin
    perform public.merge_cloud_cell('notes','probe-anon','{"v":1,"items":[]}'::jsonb, now());
    raise exception 'anon merge call unexpectedly succeeded';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.put_cloud_cell_if_newer('progress','probe-anon','{"chapterIndex":0}'::jsonb, now(), false);
    raise exception 'anon CAS call unexpectedly succeeded';
  exception when insufficient_privilege then
    null;
  end;
end $$;
reset role;
select 'anon=rejected';
SQL
OUT=$($AS_PG "$PSQL -d postgres -tA -f /tmp/anr-schema-verify.sql")
echo "$OUT"
grep -q '^policies=32$' <<<"$OUT" || { echo "SCHEMA_FAIL policies (expected 32)"; exit 1; }
grep -q '^tables=7$' <<<"$OUT" || { echo "SCHEMA_FAIL tables (expected 7)"; exit 1; }
grep -q '^functions=5$' <<<"$OUT" || { echo "SCHEMA_FAIL functions (expected 5)"; exit 1; }
grep -q '^rpc_invoker=true$' <<<"$OUT" || { echo "SCHEMA_FAIL security invoker"; exit 1; }
grep -q '^dims=.*512:cloud_rag_vectors_bge' <<<"$OUT" || { echo "SCHEMA_FAIL bge dim"; exit 1; }
grep -q '^dims=.*384:cloud_rag_vectors_gte' <<<"$OUT" || { echo "SCHEMA_FAIL gte dim"; exit 1; }
grep -q '^realtime=1$' <<<"$OUT" || { echo "SCHEMA_FAIL realtime"; exit 1; }
grep -q '^bucket=1$' <<<"$OUT" || { echo "SCHEMA_FAIL bucket"; exit 1; }
grep -q '^rpc_merge=ok$' <<<"$OUT" || { echo "SCHEMA_FAIL rpc merge semantics"; exit 1; }
grep -q '^cas=ok$' <<<"$OUT" || { echo "SCHEMA_FAIL compare-and-set semantics"; exit 1; }
grep -q '^anon=rejected$' <<<"$OUT" || { echo "SCHEMA_FAIL anon was able to call merge"; exit 1; }
echo "SCHEMA_TWICE_OK"
