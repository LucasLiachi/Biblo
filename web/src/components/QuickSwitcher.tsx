import { FileText, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { createApiV1, type ApiV1, type Id, type NoteSummary } from "../api/v1";

export interface QuickSwitcherProps {
  libraryId?: Id;
  api?: ApiV1;
  onSelectNote: (note: NoteSummary) => void;
  onClose: () => void;
}

export function QuickSwitcher({ libraryId, api: apiProp, onSelectNote, onClose }: QuickSwitcherProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [query, setQuery] = useState("");
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    api.notes
      .list({ library_id: libraryId, q: query.trim() || undefined, limit: 20 }, { signal: ctrl.signal })
      .then((page) => {
        setError(null);
        setNotes(page.items);
        setSelected(0);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || (err as Error)?.name === "AbortError") return;
        setNotes([]);
        setError(err instanceof Error && err.message ? err.message : "Não foi possível buscar as notas.");
      });
    return () => ctrl.abort();
  }, [api, libraryId, query]);

  const choose = (note: NoteSummary | undefined) => {
    if (!note) return;
    onSelectNote(note);
    onClose();
  };

  return (
    <div className="overlay command" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="command-palette" role="dialog" aria-modal="true" aria-label="Quick Switcher">
        <div className="command-input-wrapper">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            className="command-input"
            placeholder="Ir para nota por título ou slug (Ctrl+O)…"
            aria-label="Buscar nota por título"
            aria-controls="quick-switcher-results"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelected((s) => Math.min(s + 1, Math.max(0, notes.length - 1)));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((s) => Math.max(s - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(notes[selected]);
              }
            }}
          />
          <span className="kbd">Esc</span>
        </div>

        {error && (
          <div role="alert" className="field-error" style={{ padding: "var(--space-2) var(--space-3)" }}>
            Falha na busca: {error}
          </div>
        )}
        <ul id="quick-switcher-results" className="command-results" role="listbox" aria-label="Notas encontradas">
          {notes.map((n, i) => (
            <li
              key={n.id}
              role="option"
              aria-selected={i === selected}
              className={`command-item ${i === selected ? "selected" : ""}`}
              onMouseEnter={() => setSelected(i)}
              onClick={() => choose(n)}
            >
              <span className="tree-item-label">
                <FileText size={14} aria-hidden="true" />
                <span>{n.title}</span>
              </span>
              <span className="command-hint">{n.folder_path || n.slug}</span>
            </li>
          ))}
          {notes.length === 0 && !error && <li className="command-group">Nenhuma nota encontrada.</li>}
        </ul>
      </div>
    </div>
  );
}
