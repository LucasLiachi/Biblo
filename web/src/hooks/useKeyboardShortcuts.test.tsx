import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useKeyboardShortcuts, type Shortcuts } from "./useKeyboardShortcuts";

function Harness({ shortcuts }: { shortcuts: Shortcuts }) {
  useKeyboardShortcuts(shortcuts);
  return null;
}

const make = () => ({
  onCloseTab: vi.fn(),
  onToggleLibraries: vi.fn(),
  onToggleChat: vi.fn(),
  onFocusMode: vi.fn(),
  onCommandPalette: vi.fn(),
  onQuickSwitcher: vi.fn(),
  onRename: vi.fn(),
  onSave: vi.fn(),
});

afterEach(cleanup);

describe("useKeyboardShortcuts (atalhos do Obsidian, D1)", () => {
  it("Ctrl+P abre a paleta; Ctrl+O, o quick switcher; F2, renomear", () => {
    const s = make();
    render(<Harness shortcuts={s} />);
    fireEvent.keyDown(window, { key: "p", code: "KeyP", ctrlKey: true });
    fireEvent.keyDown(window, { key: "o", code: "KeyO", ctrlKey: true });
    fireEvent.keyDown(window, { key: "F2", code: "F2" });
    expect(s.onCommandPalette).toHaveBeenCalledTimes(1);
    expect(s.onQuickSwitcher).toHaveBeenCalledTimes(1);
    expect(s.onRename).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+K não é atalho global (fica com o editor, para inserir link)", () => {
    const s = make();
    render(<Harness shortcuts={s} />);
    const notPrevented = fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    expect(notPrevented).toBe(true);
    expect(s.onCommandPalette).not.toHaveBeenCalled();
  });

  it("Ctrl+S chama onSave uma vez e Ctrl+Shift+P não dispara a paleta", () => {
    const s = make();
    render(<Harness shortcuts={s} />);
    fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });
    fireEvent.keyDown(window, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
    expect(s.onSave).toHaveBeenCalledTimes(1);
    expect(s.onCommandPalette).not.toHaveBeenCalled();
  });
});
