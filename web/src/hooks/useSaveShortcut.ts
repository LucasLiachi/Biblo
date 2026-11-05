import { useEffect, useRef } from "react";

/**
 * Ctrl+S / Cmd+S → `onSave` (revisão `manual`), impedindo o "salvar página" do navegador.
 * Ctrl+Shift+S fica de fora (no Firefox é captura de tela). `e.code` mantém o atalho em layouts e no Mac.
 * Quem já tem um atalho global de salvar (`useKeyboardShortcuts.onSave`) liga só um dos dois (ED-T11).
 */
export function useSaveShortcut(onSave: () => void, enabled = true) {
  const ref = useRef(onSave);
  ref.current = onSave;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyS") {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
