import { afterEach, describe, expect, it, vi } from "vitest";

import { useSaveShortcut } from "./useSaveShortcut";
import { cleanup, keydown, renderHook } from "./useSave.testkit";

afterEach(() => cleanup());

describe("useSaveShortcut", () => {
  it("Ctrl+S e Cmd+S chamam o salvar e impedem o 'salvar página' do navegador", () => {
    const onSave = vi.fn();
    renderHook(() => useSaveShortcut(onSave), { initialProps: undefined });
    const e = new KeyboardEvent("keydown", { code: "KeyS", key: "s", ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    keydown(window, { code: "KeyS", key: "s", metaKey: true });
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("usa a tecla 's' do layout (Dvorak) e cai para o code em layouts sem 's' (cirílico)", () => {
    const onSave = vi.fn();
    renderHook(() => useSaveShortcut(onSave), { initialProps: undefined });
    keydown(window, { key: "s", code: "Semicolon", ctrlKey: true }); // Dvorak: 's' fica na tecla física ';'
    expect(onSave).toHaveBeenCalledTimes(1);
    keydown(window, { key: "o", code: "KeyS", ctrlKey: true }); // Dvorak: a tecla física S é 'o' (Ctrl+O)
    expect(onSave).toHaveBeenCalledTimes(1);
    keydown(window, { key: "ы", code: "KeyS", ctrlKey: true }); // cirílico: sem letra latina, vale o code
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("ignora Ctrl+Shift+S, Alt e quando desligado", () => {
    const onSave = vi.fn();
    const { rerender } = renderHook((enabled: boolean) => useSaveShortcut(onSave, enabled), { initialProps: true });
    keydown(window, { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true });
    keydown(window, { code: "KeyS", ctrlKey: true, altKey: true });
    keydown(window, { code: "KeyS" });
    rerender(false);
    keydown(window, { code: "KeyS", ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();
  });
});
