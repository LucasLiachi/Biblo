import { useEffect, useRef } from "react";

import { isSaveKey } from "./useSaveShortcut";

export interface Shortcuts {
  onCloseTab: () => void;
  onToggleLibraries: () => void;
  onToggleChat: () => void;
  onFocusMode: () => void;
  /** Ctrl+P (como no Obsidian). Ctrl+K fica com o editor: inserir link. */
  onCommandPalette: () => void;
  /** Ctrl+O. */
  onQuickSwitcher: () => void;
  /** F2. */
  onRename: () => void;
  onSave: () => void;
}

/**
 * Atalhos globais. Evitamos os reservados do navegador, que a página não consegue interceptar:
 * Ctrl+W e Ctrl+Shift+W fecham aba/janela, Ctrl+Shift+J/I abrem o DevTools.
 * Ctrl+B, Ctrl+I e Ctrl+K ficam com o editor (negrito, itálico, link). e.code mantém os atalhos no Mac, onde Option altera e.key.
 */
export function useKeyboardShortcuts(shortcuts: Shortcuts) {
  const ref = useRef(shortcuts);
  ref.current = shortcuts;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      if (e.altKey && !mod && !e.shiftKey && e.code === "KeyW") run(ref.current.onCloseTab);
      else if (mod && e.shiftKey && !e.altKey && e.code === "KeyB") run(ref.current.onToggleLibraries);
      else if (mod && e.shiftKey && !e.altKey && e.code === "KeyL") run(ref.current.onToggleChat);
      else if (mod && e.shiftKey && !e.altKey && e.code === "KeyF") run(ref.current.onFocusMode);
      else if (mod && !e.shiftKey && !e.altKey && e.code === "KeyP") run(ref.current.onCommandPalette);
      else if (mod && !e.shiftKey && !e.altKey && e.code === "KeyO") run(ref.current.onQuickSwitcher);
      else if (!mod && !e.shiftKey && !e.altKey && e.key === "F2") run(ref.current.onRename);
      else if (mod && !e.shiftKey && !e.altKey && isSaveKey(e)) run(ref.current.onSave);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
