/**
 * Lixeira (spec FEAT_BIBLO_LIXEIRA): lista as notas arquivadas da biblioteca e restaura várias de uma vez.
 * Usa só as rotas que já existem: `GET /notes?status=arquivada` e `POST /notes/{id}/unarchive` (uma por nota, em
 * série, para dar o resultado de cada uma). Nada é apagado: arquivar continua sendo o "excluir" do Biblo (K4).
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ApiV1, Library, NoteSummary } from "../../api/v1";

export interface TrashViewProps {
  api: ApiV1;
  initialLibraryId?: string;
  onOpenNote?: (noteId: string) => void;
  /** Alguma nota voltou para a árvore. */
  onRestored?: () => void;
}

const PAGE_SIZE = 1000;

function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function message(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Falha ao restaurar.";
}

export function TrashView({ api, initialLibraryId = "", onOpenNote, onRestored }: TrashViewProps) {
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [libraryId, setLibraryId] = useState(initialLibraryId);
  const [items, setItems] = useState<NoteSummary[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [summary, setSummary] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (libId: string) => {
      setLoading(true);
      setError(null);
      try {
        const libs = await api.libraries.list();
        setLibraries(libs);
        const active = libId || libs[0]?.id || "";
        if (active !== libId) setLibraryId(active);
        const all: NoteSummary[] = [];
        for (;;) {
          const page = await api.notes.list({ library_id: active || undefined, status: "arquivada", limit: PAGE_SIZE, offset: all.length });
          all.push(...page.items);
          if (page.items.length === 0 || all.length >= page.total) break;
        }
        all.sort((a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? "") || a.title.localeCompare(b.title));
        setItems(all);
        setSelected(new Set());
        setFailures({});
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro ao abrir a lixeira.");
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    setSummary(null);
    void load(libraryId);
  }, [load, libraryId]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((n) => [n.title, n.slug, n.folder_path].some((v) => v.toLowerCase().includes(q)));
  }, [items, query]);

  const allVisibleSelected = visible.length > 0 && visible.every((n) => selected.has(n.id));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const n of visible) {
        if (allVisibleSelected) next.delete(n.id);
        else next.add(n.id);
      }
      return next;
    });

  const restore = async () => {
    const chosen = items.filter((n) => selected.has(n.id));
    if (chosen.length === 0) return;
    setBusy(true);
    setSummary(null);
    const failed: Record<string, string> = {};
    const restored = new Set<string>();
    for (const n of chosen) {
      try {
        await api.notes.unarchive(n.id, n.current_revision);
        restored.add(n.id);
      } catch (err) {
        failed[n.id] = message(err);
      }
    }
    setItems((prev) => prev.filter((n) => !restored.has(n.id)));
    setSelected(new Set(Object.keys(failed)));
    setFailures(failed);
    const nFail = Object.keys(failed).length;
    setSummary(
      `${restored.size} ${restored.size === 1 ? "nota restaurada" : "notas restauradas"}` +
        (nFail ? `, ${nFail} ${nFail === 1 ? "falhou" : "falharam"}.` : "."),
    );
    setBusy(false);
    if (restored.size > 0) onRestored?.();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px", minWidth: "min(640px, 100%)" }}>
      <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>
        Notas excluídas ficam arquivadas, com o histórico. Restaurar devolve a nota à mesma pasta.
      </p>
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
        <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
          Biblioteca
          <select value={libraryId} onChange={(e) => setLibraryId(e.target.value)} aria-label="Biblioteca">
            {libraries.map((lib) => (
              <option key={lib.id} value={lib.id}>
                {lib.name}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          placeholder="Filtrar por título, slug ou pasta"
          aria-label="Filtrar a lixeira"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ flex: 1, minWidth: "180px" }}
        />
      </div>

      {error && (
        <div role="alert" className="field-error">
          {error}
        </div>
      )}
      {summary && <div role="status">{summary}</div>}

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>Carregando a lixeira…</p>
      ) : items.length === 0 ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>A lixeira está vazia.</p>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
              <input type="checkbox" checked={allVisibleSelected} onChange={toggleAll} disabled={busy || visible.length === 0} />
              Selecionar todas ({visible.length})
            </label>
            <button type="button" className="btn btn-primary" disabled={busy || selected.size === 0} onClick={() => void restore()}>
              {busy ? "Restaurando…" : `Restaurar ${selected.size || ""}`.trim()}
            </button>
          </div>
          <ul aria-label="Notas arquivadas" style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px", maxHeight: "50vh", overflowY: "auto" }}>
            {visible.map((n) => (
              <li
                key={n.id}
                style={{ display: "flex", alignItems: "center", gap: "8px", padding: "6px 8px", borderRadius: "6px", border: "1px solid var(--border-subtle, var(--border-color))" }}
              >
                <input type="checkbox" aria-label={`Selecionar ${n.title}`} checked={selected.has(n.id)} onChange={() => toggle(n.id)} disabled={busy} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: "0.88rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.title}</div>
                  <div style={{ fontSize: "0.76rem", color: "var(--text-muted)" }}>
                    {n.folder_path || "/"}
                    {n.archived_at ? ` · arquivada em ${when(n.archived_at)}` : ""}
                  </div>
                  {failures[n.id] && (
                    <div role="alert" className="field-error" style={{ fontSize: "0.76rem" }}>
                      {failures[n.id]}
                    </div>
                  )}
                </div>
                <button type="button" className="btn btn-ghost" aria-label={`Abrir ${n.title}`} onClick={() => onOpenNote?.(n.id)}>
                  Abrir
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
