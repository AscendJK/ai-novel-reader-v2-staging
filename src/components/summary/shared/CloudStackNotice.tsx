/**
 * 三期（地图／图谱）那一记"被另一台整叠换掉了"的提示（口径甲，制作人 2026-10-10 深夜「按照甲」）。
 *
 * 甲要的是**换掉这一下不许静默**：云上那叠比本机这叠新 ⇒ 整叠换（那两份是互相咬着的结构，
 * 并成一张会造出两边都不认的半截图），但被换掉那份留在行上的 `superseded` 那一格里，
 * 这一只组件把它读出来、给一键换回的手。
 *
 * 为什么它自己读 IndexedDB 而不接父组件的 `mapData`：那两个父面（`BookTab` 与 `SummaryPanel` 的图谱那一页）
 * 往下传的都只是"画出来的那份数据"，把 `superseded` 一路透传要动三只 props 与它们的判据；
 * 而这一行话压根不参与画图，读的是同一本书的同一行——自己读一次，谁挂都行。
 *
 * 按下去之后的那一句也在这只组件里（`stackRestoreText`）：**换回这一记没成功不许静默**。
 * 少了它，症状是"点了没反应"——而本机那一行其实已经换了、云上那一格还是对面那份，
 * 下一轮取回又把这份换掉。读者需要知道是哪一半成了。
 */
import { useEffect, useState } from "react";
import { getUserDB, type SupersededStack } from "@/db/database";
import { restoreSupersededStack, stackRestoreText, stackSupersededText, type CloudStackKind } from "@/cloud/stack";
import { CLOUD_STACK_LABEL } from "@/cloud/stack";

interface Props {
  novelId: string;
  kind: CloudStackKind;
  /** 换回来之后要让父面重画那一叠（地图与图谱各自的数据在自己那一头，出口由调用方给） */
  onRestored?: () => void;
}

export function CloudStackNotice({ novelId, kind, onRestored }: Props) {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  /** 换回那一发落完之后要把行上那一格重读一遍（这只组件自己读库，所以"该重读了"就是一枚计数） */
  const [rereadTick, setRereadTick] = useState(0);

  // 读库那一只手写在效应**里面**：把它抽成 `useCallback` 再在效应里调，`react-hooks/set-state-in-effect`
  // 判的是"效应里同步 setState"（它不跟着 await 往下追），形状同 `BookTab.tsx:119-144` 地图那一只手。
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      let next = "";
      try {
        if (novelId) {
          const table = kind === "maps" ? getUserDB().maps : getUserDB().graphs;
          const row = (await table.get(novelId)) as { superseded?: SupersededStack } | undefined;
          next = stackSupersededText(kind, row);
        }
      } catch {
        // 读不出自己的库（隐私窗口／被别的标签页锁住）：这一行话不挂，画图的正文照旧
        next = "";
      }
      if (!cancelled) setText(next);
    };
    void load();
    return () => { cancelled = true; };
  }, [novelId, kind, rereadTick]);

  if (!text) return null;

  return (
    <div
      data-testid="cloud-stack-notice"
      className="mt-2 flex flex-wrap items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-600 dark:text-amber-400"
    >
      <span>{text}</span>
      <button
        type="button"
        aria-label={`换回之前的${CLOUD_STACK_LABEL[kind]}`}
        className="underline disabled:opacity-50"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setNote("");
          try {
            const out = await restoreSupersededStack(novelId, kind);
            const said = out.status === "restored" ? stackRestoreText(kind, out) : "";
            // 重读那一格交给上面那只效应（它读的是同一本书的同一行）：`nothing`＝行上那份刚刚又被对面改没了
            // ⇒ 这一整条自己收掉，不编一句话吓人
            setRereadTick((t) => t + 1);
            // 本机那一行已经换了就得让父面重画；云上那半成没成只决定要不要另说一句
            if (out.status === "restored") onRestored?.();
            setNote(said);
          } catch {
            setNote(`${CLOUD_STACK_LABEL[kind]}没换回来：这台机器读不出自己的库`);
          } finally {
            setBusy(false);
          }
        }}
      >
        换回那一份
      </button>
      {note && <span data-testid="cloud-stack-restore-note" className="w-full">{note}</span>}
    </div>
  );
}
