/**
 * 云端管理块（件一：admin-only）。
 *
 * 判定＝**读自己会话 JWT 的 `app_metadata.role`**（`sessionIsAdmin`）——与云那侧行级安全认的是
 * 同一句话，**不发任何请求**。普通用户路径零额外流量（e2e「每发请求都有账」的契约靠这个保住）；
 * 判出 admin 之后才发盘点那一发（`fetchAdminInventory`），把全量行拿上屏。
 * 判定与盘点的顺序不能反：反了就是把 admin 探测挤进普通用户的请求账里。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ShieldCheck } from "lucide-react";
import { adminDeleteCloudBook, CLOUD_ERROR_TEXT, fetchAdminInventory, sessionIsAdmin, type CloudListRow } from "@/cloud/client";
import type { CloudConfig } from "@/cloud/client";
import { getLiveSession, loadCloudSession } from "@/cloud/auth";

/** 真 sub 是 uuid；管理页只展示前 8 位短指纹（PII 本来就拿不到，`auth.users` RLS 不放行） */
function shortOwner(ownerId: string | null | undefined): string {
  return (ownerId ?? "?").slice(0, 8);
}

export function CloudAdminSection({ cloudCfg, enabled }: { cloudCfg: CloudConfig | null; enabled: boolean }) {
  const [isAdmin, setIsAdmin] = useState(false);
  const [probed, setProbed] = useState(false);
  const [books, setBooks] = useState<CloudListRow[]>([]);
  const [dataByOwner, setDataByOwner] = useState<{ ownerId: string; rows: number }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    (async () => {
      if (!cloudCfg) return;
      try {
        // 第一道闸与盘点都用 `loadCloudSession`（纯本机读，**不发续期**）：挂载路径挤进一发 refresh
        // 会把"登录马上要续期"那条链（e2e BC6）的单次有效刷新令牌提前吃掉，用户一登录就被登出。
        // 盘点真到了"会话过期"那一刻会红成 not_signed_in，那半句有控制台与删除出口的报错管。
        const session = await loadCloudSession();
        if (cancelled) return;
        if (!session) { setProbed(true); return; }
        if (!sessionIsAdmin(session)) { setProbed(true); return; }
        setIsAdmin(true);
        const inv = await fetchAdminInventory(cloudCfg, session);
        if (cancelled) return;
        setBooks(inv.bookRows);
        setDataByOwner(inv.dataByOwner);
        setError(null);
      } catch (e) {
        // 盘点失败对普通用户是零成本的：安静地不显示管理块，只在控制台留一句
        console.warn("[cloud-admin] 盘点失败（管理块不显示）:", e);
      } finally {
        if (!cancelled) setProbed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [cloudCfg, enabled]);

  if (!enabled || !probed || !isAdmin) return null;

  const del = async (row: CloudListRow) => {
    if (!cloudCfg) return;
    if (!window.confirm(`删除云端共享书《${row.title}》：原文与目录行都会删掉，所有取回过它的用户不受影响（他们书架上还有本机那份）。确定？`)) return;
    setDeleting(row.content_hash);
    setError(null);
    setNotice(null);
    try {
      const live = await getLiveSession(cloudCfg);
      if (!live.ok) { setError(CLOUD_ERROR_TEXT[live.kind]); return; }
      const { objectDeleted, rowDeleted, vectorsDeleted } = await adminDeleteCloudBook(cloudCfg, live.session, row);
      if (rowDeleted === 0) {
        setError("没删动：云端没有接受这次删除（行数 0）。多半是这个账号不是管理员，或云端权限还没配置管理员分支。");
      } else if (!objectDeleted) {
        setNotice(`《${row.title}》目录行已删，但桶里那份原文删除失败（它成了孤儿，可以在云控制台手动清）。`);
      } else if (vectorsDeleted === -1) {
        setNotice(`已删除《${row.title}》（原文＋目录行）。向量那一段没量到结果，稍后可在管理块重看。`);
      } else {
        setNotice(`已删除《${row.title}》（原文＋目录行＋向量 ${vectorsDeleted} 块）。`);
      }
      if (rowDeleted > 0) setBooks((prev) => prev.filter((b) => b.content_hash !== row.content_hash));
    } catch (e) {
      setError(CLOUD_ERROR_TEXT[e instanceof Error && "kind" in e ? (e as { kind: keyof typeof CLOUD_ERROR_TEXT }).kind : "server"]);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <Card data-testid="cloud-admin">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-amber-500" />
          云端管理（管理员）
        </CardTitle>
        <CardDescription>
          这一云项目上所有用户共享的书与各账号的数据。删除共享书＝把原文与目录从共享书库中移除；各用户的笔记/摘要/图谱只有那个人自己看得见。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="text-sm" data-testid="admin-inventory">
          <p className="font-medium">用户数据统计（按账号）</p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {dataByOwner.map((o) => (
              <li key={o.ownerId} data-testid="owner-row">账号 <code>{shortOwner(o.ownerId)}</code>：{o.rows} 条记录</li>
            ))}
            {dataByOwner.length === 0 && <li>还没有任何用户数据。</li>}
          </ul>
        </div>

        <div className="text-sm" data-testid="admin-books">
          <p className="font-medium">共享书库（{books.length} 本）</p>
          <ul className="mt-1 space-y-1">
            {books.map((b) => (
              <li key={b.content_hash} className="flex items-center justify-between gap-2" data-testid="admin-book-row">
                <span className="min-w-0 truncate text-xs">
                  《{b.title}》 · <code>{shortOwner(b.owner_id)}</code> · {b.file_format ?? "txt"}
                </span>
                <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" disabled={deleting === b.content_hash} data-testid="admin-delete-book" onClick={() => void del(b)}>
                  {deleting === b.content_hash ? "删除中…" : "删除"}
                </Button>
              </li>
            ))}
            {books.length === 0 && <li className="text-xs text-muted-foreground">书库里还没有书。</li>}
          </ul>
        </div>

        {notice && <p className="text-xs text-muted-foreground" data-testid="admin-notice">{notice}</p>}
        {error && <p className="text-xs text-destructive" data-testid="admin-error">{error}</p>}
      </CardContent>
    </Card>
  );
}
