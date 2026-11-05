import { useEffect, useRef } from "react";

/** A tecla de salvar: `e.key` do layout ("s" no QWERTY, AZERTY, Dvorak…); `e.code` só quando o layout não tem letra latina (cirílico, grego). */
export function isSaveKey(e: KeyboardEvent): boolean {
  const key = (e.key ?? "").toLowerCase();
  if (/^[a-z]$/.test(key)) return key === "s";
  return e.code === "KeyS";
}

/**
 * Ctrl+S / Cmd+S → `onSave` (revisão `manual`), impedindo o "salvar página" do navegador.
 * Ctrl+Shift+S fica de fora (no Firefox é captura de tela).
 * Quem já tem um atalho global de salvar (`useKeyboardShortcuts.onSave`) liga só um dos dois (ED-T11).
 */
export function useSaveShortcut(onSave: () => void, enabled = true) {
  const ref = useRef(onSave);
  ref.current = onSave;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && isSaveKey(e)) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
