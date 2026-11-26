import {
  Activity,
  Columns2,
  Edit3,
  FilePlus2,
  FileText,
  History,
  Inbox,
  LibraryBig,
  Moon,
  Network,
  Paperclip,
  PenTool,
  Search,
  Trash2,
  Workflow,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";

import { apiV1 } from "../api/v1/instance";
import type { NoteSearchHit } from "../api/v1";
import type { LibraryEntry } from "../types";

export interface CommandPaletteProps {
  entries: LibraryEntry[];
  onClose: () => void;
  onOpenPath: (path: string, line?: number) => void;
  /** Abre uma nota pelo id (resultado da busca no conteúdo). */
  onOpenNote?: (id: string) => void;
  onNewNote: () => void;
  /** Ausente: o banco só guarda notas Markdown. */
  onNewDiagram?: () => void;
  onNewLibrary: () => void;
  onToggleTheme: () => void;
  onQuickSwitcher?: () => void;
  onRenameNote?: () => void;
  onToggleSplit?: () => void;
  onOpenHistory?: () => void;
  onOpenDeliveries?: () => void;
  onOpenGlobalGraph?: () => void;
  onOpenHealth?: () => void;
  onOpenAttachments?: () => void;
  onOpenTrash?: () => void;
}

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  snippet?: string;
  icon: JSX.Element;
  run: () => void;
}

export function CommandPalette({
  entries,
  onClose,
  onOpenPath,
  onOpenNote,
  onNewNote,
  onNewDiagram,
  onNewLibrary,
  onToggleTheme,
  onQuickSwitcher,
  onRenameNote,
  onToggleSplit,
  onOpenHistory,
  onOpenDeliveries,
  onOpenGlobalGraph,
  onOpenHealth,
  onOpenAttachments,
  onOpenTrash,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [hits, setHits] = useState<NoteSearchHit[]>([]);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Busca híbrida no conteúdo (debounce de 250 ms).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) {
      setHits([]);
      setSearchNote(null);
      return;
    }
    const timer = setTimeout(() => {
      apiV1.search
        .query({ q, limit: 8, mode: "hybrid" })
        .then((res) => {
          setHits(res.items);
          setSearchNote(res.mode === "hybrid" ? "busca por texto e significado" : "busca textual");
        })
        .catch((err) => {
          setHits([]);
          setSearchNote(err instanceof Error ? err.message : "busca indisponível");
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  const items = useMemo<Item[]>(() => {
    const q = query.trim().toLowerCase();
    const close = (fn?: () => void) => () => {
      onClose();
      fn?.();
    };
    const files: Item[] = entries
      .filter((e) => e.type === "file" && e.kind !== "asset" && (!q || e.path.toLowerCase().includes(q)))
      .slice(0, 8)
      .map((e) => ({
        id: `file:${e.path}`,
        group: "Arquivos",
        label: e.name,
        hint: e.path,
        icon: e.kind === "diagram" ? <PenTool size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />,
        run: close(() => onOpenPath(e.path)),
      }));
    const content: Item[] = hits.map((h) => ({
      id: `hit:${h.id}`,
      group: "No conteúdo",
      label: h.title,
      snippet: h.snippet,
      icon: <Search size={14} aria-hidden="true" />,
      run: close(() => onOpenNote?.(h.id)),
    }));
    type Cmd = Item & { handler?: () => void };
    const commands: Item[] = ([
      { id: "cmd:note", group: "Comandos", label: "Nova nota", icon: <FilePlus2 size={14} aria-hidden="true" />, handler: onNewNote, run: close(onNewNote) },
      { id: "cmd:quick-switcher", group: "Comandos", label: "Quick Switcher (Ir para nota)", hint: "Ctrl+O", icon: <Search size={14} aria-hidden="true" />, handler: onQuickSwitcher, run: close(onQuickSwitcher) },
      { id: "cmd:rename", group: "Comandos", label: "Renomear ou mover nota atual", hint: "F2", icon: <Edit3 size={14} aria-hidden="true" />, handler: onRenameNote, run: close(onRenameNote) },
      { id: "cmd:split", group: "Comandos", label: "Alternar divisão lado a lado", icon: <Columns2 size={14} aria-hidden="true" />, handler: onToggleSplit, run: close(onToggleSplit) },
      { id: "cmd:history", group: "Comandos", label: "Histórico de revisões da nota", icon: <History size={14} aria-hidden="true" />, handler: onOpenHistory, run: close(onOpenHistory) },
      { id: "cmd:deliveries", group: "Comandos", label: "Entregas do Vegapunk", icon: <Inbox size={14} aria-hidden="true" />, handler: onOpenDeliveries, run: close(onOpenDeliveries) },
      { id: "cmd:global-graph", group: "Comandos", label: "Grafo global do conhecimento", icon: <Network size={14} aria-hidden="true" />, handler: onOpenGlobalGraph, run: close(onOpenGlobalGraph) },
      { id: "cmd:health", group: "Comandos", label: "Saúde do conhecimento", icon: <Activity size={14} aria-hidden="true" />, handler: onOpenHealth, run: close(onOpenHealth) },
      { id: "cmd:attachments", group: "Comandos", label: "Biblioteca de anexos", icon: <Paperclip size={14} aria-hidden="true" />, handler: onOpenAttachments, run: close(onOpenAttachments) },
      { id: "cmd:trash", group: "Comandos", label: "Lixeira (notas arquivadas)", icon: <Trash2 size={14} aria-hidden="true" />, handler: onOpenTrash, run: close(onOpenTrash) },
      ...(onNewDiagram ? [{ id: "cmd:diagram", group: "Comandos", label: "Novo diagrama", icon: <Workflow size={14} aria-hidden="true" />, handler: onNewDiagram, run: close(onNewDiagram) }] : []),
      { id: "cmd:library", group: "Comandos", label: "Nova biblioteca", icon: <LibraryBig size={14} aria-hidden="true" />, handler: onNewLibrary, run: close(onNewLibrary) },
      { id: "cmd:theme", group: "Comandos", label: "Alternar tema claro/escuro", icon: <Moon size={14} aria-hidden="true" />, handler: onToggleTheme, run: close(onToggleTheme) },
    ] as Cmd[])
      .filter((c) => c.handler && (!q || c.label.toLowerCase().includes(q)))
      .map(({ handler: _h, ...c }) => c);
    return [...files, ...content, ...commands];
  }, [
    entries,
    hits,
    query,
    onClose,
    onOpenPath,
    onOpenNote,
    onNewNote,
    onNewDiagram,
    onNewLibrary,
    onToggleTheme,
    onQuickSwitcher,
    onRenameNote,
    onToggleSplit,
    onOpenHistory,
    onOpenDeliveries,
    onOpenGlobalGraph,
    onOpenHealth,
    onOpenAttachments,
    onOpenTrash,
  ]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  return (
    <div className="overlay command" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="command-palette" role="dialog" aria-modal="true" aria-label="Busca e comandos">
        <div className="command-input-wrapper">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            className="command-input"
            placeholder="Buscar arquivos, conteúdo ou comandos…"
            aria-label="Buscar"
            aria-controls="command-results"
            aria-activedescendant={items[selected]?.id}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") (e.preventDefault(), setSelected((s) => Math.min(s + 1, items.length - 1)));
              else if (e.key === "ArrowUp") (e.preventDefault(), setSelected((s) => Math.max(s - 1, 0)));
              else if (e.key === "Enter") items[selected]?.run();
            }}
          />
          <span className="kbd">Esc</span>
        </div>
        <ul id="command-results" className="command-results" role="listbox">
          {items.map((item, i) => (
            <li key={item.id} id={item.id} role="option" aria-selected={i === selected}>
              {(i === 0 || items[i - 1].group !== item.group) && (
                <div className="command-group">
                  {item.group}
                  {item.group === "No conteúdo" && searchNote ? ` · ${searchNote}` : ""}
                </div>
              )}
              <div className={`command-item ${i === selected ? "selected" : ""}`} onMouseEnter={() => setSelected(i)} onClick={item.run}>
                <span className="tree-item-label">
                  {item.icon}
                  <span>
                    {item.label}
                    {item.snippet && <span className="command-snippet">{item.snippet}</span>}
                  </span>
                </span>
                {item.hint && <span className="command-hint">{item.hint}</span>}
              </div>
            </li>
          ))}
          {items.length === 0 && <li className="command-group">Nada encontrado{searchNote ? ` · ${searchNote}` : ""}.</li>}
        </ul>
      </div>
    </div>
  );
}
