import { BookMarked, Command, Moon, PanelLeft, PanelRight, RefreshCw, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { IndexStatus, SaveState } from "../types";
import { BrandMark } from "./BrandMark";
import { LIBRARY_TOOLS, NOTE_TOOLS, TOOL_TITLES, type KnowledgeTool } from "./KnowledgeTools";
import { SyncIndicator } from "./SyncIndicator";

interface AppHeaderProps {
  index: IndexStatus | null;
  saveState: SaveState | null;
  isLibraryPanelOpen: boolean;
  isChatOpen: boolean;
  theme: "dark" | "light";
  onToggleLibraries: () => void;
  onToggleChat: () => void;
  onToggleTheme: () => void;
  onOpenCommandPalette: () => void;
  onRebuildIndex: () => void;
  /** Abre uma tela do conhecimento (menu "Conhecimento"). */
  onOpenTool: (tool: KnowledgeTool) => void;
  /** Há uma nota do banco aberta (liga histórico, backlinks, propriedades e renomear). */
  hasNote: boolean;
  /** Há uma biblioteca de trabalho (liga entregas, grafo, tags, anexos, saúde e nova nota). */
  hasLibrary: boolean;
}

const MENU: ReadonlyArray<{ heading: string; tools: readonly KnowledgeTool[]; keys?: Partial<Record<KnowledgeTool, string>> }> = [
  { heading: "Nota aberta", tools: NOTE_TOOLS, keys: { rename: "F2" } },
  { heading: "Biblioteca", tools: LIBRARY_TOOLS.filter((t) => t !== "quick-switcher-second"), keys: { "quick-switcher": "Control+O" } },
];

/** Menu "Conhecimento": as telas dos tickets T03–T10. Itens sem nota/biblioteca ficam `aria-disabled`. */
function KnowledgeMenu({ hasNote, hasLibrary, onOpenTool }: Pick<AppHeaderProps, "hasNote" | "hasLibrary" | "onOpenTool">) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        type="button"
        className={`btn btn-ghost ${open ? "active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <BookMarked size={14} aria-hidden="true" /> Conhecimento
      </button>
      {open && (
        <div role="menu" aria-label="Conhecimento" className="context-menu" style={{ position: "absolute", top: "100%", right: 0, minWidth: 240 }}>
          {MENU.map((group) => (
            <div key={group.heading} role="group" aria-label={group.heading}>
              <div className="menu-heading" aria-hidden="true" style={{ padding: "4px 12px", fontSize: "var(--text-xs)", color: "var(--muted-foreground)" }}>
                {group.heading}
              </div>
              {group.tools.map((tool) => {
                const disabled = NOTE_TOOLS.includes(tool) ? !hasNote : !hasLibrary;
                return (
                  <button
                    key={tool}
                    type="button"
                    role="menuitem"
                    aria-disabled={disabled || undefined}
                    style={disabled ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
                    aria-keyshortcuts={group.keys?.[tool]}
                    title={disabled ? (NOTE_TOOLS.includes(tool) ? "Abra uma nota do banco primeiro" : "Crie ou abra uma biblioteca primeiro") : undefined}
                    onClick={() => {
                      if (disabled) return;
                      setOpen(false);
                      onOpenTool(tool);
                    }}
                  >
                    {TOOL_TITLES[tool]}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function AppHeader(props: AppHeaderProps) {
  return (
    <header className="app-header">
      <div className="header-actions">
        <span className="app-brand">
          <BrandMark />
          Biblo
        </span>
      </div>

      <div className="header-center">
        <button type="button" className="btn btn-secondary" onClick={props.onOpenCommandPalette}>
          <Command size={14} aria-hidden="true" />
          Buscar nas bibliotecas
          <span className="kbd">Ctrl P</span>
        </button>
      </div>

      <div className="header-actions">
        <KnowledgeMenu hasNote={props.hasNote} hasLibrary={props.hasLibrary} onOpenTool={props.onOpenTool} />
        <SyncIndicator index={props.index} saveState={props.saveState} />
        <button type="button" className="btn btn-ghost btn-icon" onClick={props.onRebuildIndex} title="Reconstruir índice a partir do disco" aria-label="Reconstruir índice">
          <RefreshCw size={16} />
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-icon ${props.isLibraryPanelOpen ? "active" : ""}`}
          onClick={props.onToggleLibraries}
          aria-pressed={props.isLibraryPanelOpen}
          title="Painel de bibliotecas (Ctrl+Shift+B)"
          aria-label="Alternar painel de bibliotecas"
        >
          <PanelLeft size={16} />
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-icon ${props.isChatOpen ? "active" : ""}`}
          onClick={props.onToggleChat}
          aria-pressed={props.isChatOpen}
          title="Pergunte para o Biblo (Ctrl+Shift+L)"
          aria-label="Alternar Pergunte para o Biblo"
        >
          <PanelRight size={16} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={props.onToggleTheme}
          title={props.theme === "dark" ? "Tema claro" : "Tema escuro"}
          aria-label="Alternar tema"
        >
          {props.theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>
    </header>
  );
}
