import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiV1, Library, Note, NoteSummary, OutgoingLink, TaxonomyArea } from "../../api/v1";
import { ConfirmDialog, type ConfirmRequest } from "../Dialog";

export interface HealthViewProps {
  api: ApiV1;
  initialLibraryId?: string;
  onOpenNote?: (noteId: string) => void;
}

export interface BrokenLinkItem {
  sourceNote: Note;
  target: string;
}

export interface DuplicatePair {
  a: Note;
  b: Note;
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

const PAGE_SIZE = 200;
const DETAIL_CONCURRENCY = 16;

/** Executa `fn` sobre os itens com no máximo `limit` chamadas simultâneas. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function HealthView({ api, initialLibraryId = "", onOpenNote }: HealthViewProps) {
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [libraryId, setLibraryId] = useState<string>(initialLibraryId);
  const [taxonomy, setTaxonomy] = useState<TaxonomyArea[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Resultado do parser do servidor: links de saída de cada nota (resolvidos ou não).
  const [outgoing, setOutgoing] = useState<Record<string, OutgoingLink[]>>({});
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const loadData = useCallback(
    async (targetLibId: string) => {
      setLoading(true);
      setError(null);
      try {
        const [libs, tax] = await Promise.all([api.libraries.list(), api.taxonomy.get()]);
        setLibraries(libs);
        setTaxonomy(tax.areas);

        const activeLibId = targetLibId || libs[0]?.id || "";
        if (!targetLibId && activeLibId) {
          setLibraryId(activeLibId);
        }

        // Pagina até cobrir o total: o diagnóstico vale para a biblioteca inteira.
        const summaries: NoteSummary[] = [];
        for (;;) {
          const page = await api.notes.list({
            library_id: activeLibId || undefined,
            status: "ativa",
            limit: PAGE_SIZE,
            offset: summaries.length,
          });
          summaries.push(...page.items);
          if (page.items.length === 0 || summaries.length >= page.total) break;
        }
        const fullNotes = await mapLimited(summaries, DETAIL_CONCURRENCY, (s) => api.notes.get(s.id));
        const active = fullNotes.filter((n) => n.status === "ativa");
        const links = await mapLimited(active, DETAIL_CONCURRENCY, (n) => api.links.outgoing(n.id));
        const byNote: Record<string, OutgoingLink[]> = {};
        active.forEach((n, i) => {
          byNote[n.id] = links[i].outgoing;
        });
        setOutgoing(byNote);
        setNotes(active);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro ao verificar saúde do conhecimento.");
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void loadData(libraryId);
  }, [loadData, libraryId]);

  const diagnostics = useMemo(() => {
    const activeNotes = notes.filter((n) => !libraryId || n.library_id === libraryId);

    // 1. Links resolvidos pelo servidor (mesmo parser e mesma regra de biblioteca da API)
    const activeIds = new Set(activeNotes.map((n) => n.id));
    const connectedIds = new Set<string>();
    const brokenLinks: BrokenLinkItem[] = [];

    for (const note of activeNotes) {
      for (const link of outgoing[note.id] ?? []) {
        if (!link.target_note_id) {
          brokenLinks.push({ sourceNote: note, target: link.target_key });
        } else if (link.target_note_id !== note.id) {
          connectedIds.add(note.id);
          if (activeIds.has(link.target_note_id)) connectedIds.add(link.target_note_id);
        }
      }
    }

    const orphans = activeNotes.filter((n) => !connectedIds.has(n.id));

    // 2. Possíveis duplicatas: agrupa por área + subárea + tags (O(n)); cada grupo emite pares com a 1ª nota
    const groups = new Map<string, Note[]>();
    for (const n of activeNotes) {
      if (!n.area || !n.subarea || n.tags.length === 0) continue;
      const key = JSON.stringify([n.library_id, n.area, n.subarea, [...new Set(n.tags)].sort()]);
      const g = groups.get(key);
      if (g) g.push(n);
      else groups.set(key, [n]);
    }
    const duplicates: DuplicatePair[] = [];
    for (const g of groups.values()) for (let i = 1; i < g.length; i++) duplicates.push({ a: g[0], b: g[i] });

    // 3. Fora da taxonomia
    const outOfTaxonomy = activeNotes.filter((n) => {
      if (!n.area || !n.subarea) return true;
      const areaDef = taxonomy.find((a) => a.code === n.area);
      if (!areaDef) return true;
      return !areaDef.subareas.some((s) => s.code === n.subarea);
    });

    // 4. Sem fonte
    const missingSources = activeNotes.filter((n) => {
      const fontes = n.frontmatter?.fontes;
      return !Array.isArray(fontes) || fontes.length === 0;
    });

    // 5. Muito longas (> 800 palavras, CONTRATO § 4)
    const longNotes = activeNotes.filter((n) => countWords(n.body) > 800);

    return {
      orphans,
      brokenLinks,
      duplicates,
      outOfTaxonomy,
      missingSources,
      longNotes,
    };
  }, [notes, outgoing, libraryId, taxonomy]);

  const handleArchiveNote = (note: Note) => {
    setConfirm({
      title: "Arquivar nota",
      message: `Arquivar "${note.title}"? Ela sai da biblioteca ativa e pode ser desarquivada depois.`,
      confirmLabel: "Arquivar",
      danger: true,
      onConfirm: async () => {
        await api.notes.archive(note.id, note.current_revision);
        setNotes((prev) => prev.filter((n) => n.id !== note.id));
      },
    });
  };

  return (
    <section
      aria-label="Saúde do conhecimento"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "16px",
        padding: "16px",
        background: "var(--surface-panel, var(--bg-secondary))",
        color: "var(--text-primary)",
        borderRadius: "8px",
        border: "1px solid var(--border-subtle, var(--border-color))",
      }}
    >
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: "1.1rem" }}>Saúde do Conhecimento</h2>
          <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
            Diagnóstico estrutural de notas, links e conformidade com o contrato
          </span>
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
          <span>Biblioteca:</span>
          <select
            aria-label="Biblioteca analisada"
            value={libraryId}
            onChange={(e) => setLibraryId(e.target.value)}
            style={{
              padding: "4px 8px",
              borderRadius: "4px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
              color: "var(--text-primary)",
            }}
          >
            {libraries.map((lib) => (
              <option key={lib.id} value={lib.id}>
                {lib.name}
              </option>
            ))}
          </select>
        </label>
      </header>

      {error && (
        <div role="alert" style={{ color: "var(--status-danger, var(--text-danger))" }}>
          {error}
        </div>
      )}

      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>Analisando saúde da biblioteca...</p>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }}>
          {/* 1. Notas órfãs */}
          <section
            aria-label="Notas órfãs"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Notas órfãs ({diagnostics.orphans.length})
            </h3>
            {diagnostics.orphans.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Nenhuma nota órfã.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.orphans.map((n) => (
                  <li key={n.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "0.85rem" }}>{n.title}</span>
                    <div style={{ display: "flex", gap: "4px" }}>
                      <button
                        type="button"
                        aria-label={`Abrir ${n.title}`}
                        onClick={() => onOpenNote?.(n.id)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Abrir
                      </button>
                      <button
                        type="button"
                        aria-label={`Arquivar ${n.title}`}
                        onClick={() => handleArchiveNote(n)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Arquivar
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 2. Links quebrados */}
          <section
            aria-label="Links quebrados"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Links quebrados ({diagnostics.brokenLinks.length})
            </h3>
            {diagnostics.brokenLinks.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Nenhum link quebrado.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.brokenLinks.map((item, idx) => (
                  <li key={`${item.sourceNote.id}-${item.target}-${idx}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "0.84rem" }}>
                      <strong>{item.sourceNote.title}</strong> → <code>[[{item.target}]]</code>
                    </span>
                    <button
                      type="button"
                      aria-label={`Abrir ${item.sourceNote.title}`}
                      onClick={() => onOpenNote?.(item.sourceNote.id)}
                      style={{ fontSize: "0.78rem", cursor: "pointer" }}
                    >
                      Corrigir
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 3. Possíveis duplicatas */}
          <section
            aria-label="Possíveis duplicatas"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Possíveis duplicatas ({diagnostics.duplicates.length})
            </h3>
            {diagnostics.duplicates.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Nenhuma duplicata suspeita.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.duplicates.map(({ a, b }) => (
                  <li key={`${a.id}-${b.id}`} style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <span style={{ fontSize: "0.84rem" }}>
                      {a.title} ↔ {b.title}
                    </span>
                    <div style={{ display: "flex", gap: "6px" }}>
                      <button
                        type="button"
                        aria-label={`Abrir ${a.title}`}
                        onClick={() => onOpenNote?.(a.id)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Abrir 1ª
                      </button>
                      <button
                        type="button"
                        aria-label={`Abrir ${b.title}`}
                        onClick={() => onOpenNote?.(b.id)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Abrir 2ª
                      </button>
                      <button
                        type="button"
                        aria-label={`Arquivar ${b.title}`}
                        onClick={() => handleArchiveNote(b)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Arquivar duplicata
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 4. Fora da taxonomia */}
          <section
            aria-label="Fora da taxonomia"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Fora da taxonomia ({diagnostics.outOfTaxonomy.length})
            </h3>
            {diagnostics.outOfTaxonomy.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Todas as notas seguem a taxonomia.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.outOfTaxonomy.map((n) => (
                  <li key={n.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "0.84rem" }}>
                      <strong>{n.title}</strong> ({n.area ?? "sem área"}/{n.subarea ?? "sem subárea"})
                    </span>
                    <div style={{ display: "flex", gap: "4px" }}>
                      <button
                        type="button"
                        aria-label={`Abrir ${n.title}`}
                        onClick={() => onOpenNote?.(n.id)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Abrir
                      </button>
                      <button
                        type="button"
                        aria-label={`Arquivar ${n.title}`}
                        onClick={() => handleArchiveNote(n)}
                        style={{ fontSize: "0.78rem", cursor: "pointer" }}
                      >
                        Arquivar
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 5. Sem fonte */}
          <section
            aria-label="Sem fonte"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Sem fonte ({diagnostics.missingSources.length})
            </h3>
            {diagnostics.missingSources.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Todas as notas possuem fonte.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.missingSources.map((n) => (
                  <li key={n.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "0.84rem" }}>{n.title}</span>
                    <button
                      type="button"
                      aria-label={`Abrir ${n.title}`}
                      onClick={() => onOpenNote?.(n.id)}
                      style={{ fontSize: "0.78rem", cursor: "pointer" }}
                    >
                      Adicionar fonte
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 6. Muito longas */}
          <section
            aria-label="Muito longas"
            style={{
              padding: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>
              Muito longas ({diagnostics.longNotes.length})
            </h3>
            {diagnostics.longNotes.length === 0 ? (
              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--text-muted)" }}>Nenhuma nota acima de 800 palavras.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {diagnostics.longNotes.map((n) => (
                  <li key={n.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "0.84rem" }}>
                      <strong>{n.title}</strong> ({countWords(n.body)} palavras)
                    </span>
                    <button
                      type="button"
                      aria-label={`Abrir ${n.title}`}
                      onClick={() => onOpenNote?.(n.id)}
                      style={{ fontSize: "0.78rem", cursor: "pointer" }}
                    >
                      Dividir nota
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  );
}
