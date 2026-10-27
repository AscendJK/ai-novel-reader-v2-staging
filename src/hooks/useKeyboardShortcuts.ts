import { useEffect, useRef } from "react";

export interface ShortcutBinding {
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
  action: () => void;
  description: string;
  when?: () => boolean;
}

export function useKeyboardShortcuts(bindings: ShortcutBinding[]) {
  const bindingsRef = useRef(bindings);
  // 每次渲染后更新 ref，保持 handler 引用稳定
  useEffect(() => { bindingsRef.current = bindings; }, [bindings]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if ((e.target as HTMLElement | null)?.isContentEditable) return; // 与 useAutoRead/useContinuousScroll 的同类守卫对齐
      for (const b of bindingsRef.current) {
        // metaKey 也进比较：macOS 的 Cmd 系快捷键（⌘←/⌘→/⌘空格）不带 ctrl，
        // 不比的话会被这里当"无修饰键"抢走 preventDefault（第七轮 P3）
        if (e.key === b.key && !!e.ctrlKey === !!b.ctrl && !!e.shiftKey === !!b.shift && !!e.altKey === !!b.alt && !!e.metaKey === !!b.meta) {
          if (b.when && !b.when()) continue;
          e.preventDefault();
          b.action();
          return;
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []); // 空依赖数组，handler 引用始终稳定
}
