import { ChevronDown, ExternalLink, FileText, Folder, GitCommit, Inbox, RotateCcw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ConflictError,
  createApiV1,
  undoTarget,
  type NoteDiff,
  type ApiV1,
  type Delivery,
  type Id,
  type Note,
  type NoteSummary,
} from "../../api/v1";

export interface DeliveriesViewProps {
  libraryId?: Id;
  api?: ApiV1;
  onOpenNote?: (noteId: Id) => void;
  onOpenRevision?: (noteId: Id, revisionId: Id, revisionNumber: number) => void;
  onUndone?: (note: Note, delivery: Delivery) => void;
}

/** Recusa javascript:, data: e esquemas inseguros (§ 9). */
export function toSafeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

/** Número da revisão de origem em "Restaurada da vN"; null se o label não segue o formato. */
function restoredFrom(label: string | null): number | null {
  const m = /^Restaurada da v(\d+)$/.exec(label ?? "");
  return m ? Number(m[1]) : null;
}

const PAGE_SIZE = 100;

async function listAllNotes(
  api: ApiV1,
  libraryId: Id | undefined,
  status: "ativa" | "arquivada",
  signal?: AbortSignal,
): Promise<NoteSummary[]> {
  const all: NoteSummary[] = [];
  for (;;) {
    const page = await api.notes.list({ library_id: libraryId, status, limit: PAGE_SIZE, offset: all.length }, { signal });
    all.push(...page.items);
    if (page.items.length === 0 || all.length >= page.total) break;
  }
  return all;
}

export function DeliveriesView({
  libraryId,
  api: apiProp,
  onOpenNote,
  onOpenRevision,
  onUndone,
}: DeliveriesViewProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [notesMap, setNotesMap] = useState<Record<Id, NoteSummary>>({});
  const [confirmingDeliveryId, setConfirmingDeliveryId] = useState<Id | null>(null);
  const [busyId, setBusyId] = useState<Id | null>(null);
  const [undoneIds, setUndoneIds] = useState<Set<Id>>(new Set());
  const [diffs, setDiffs] = useState<Record<Id, { loading: boolean; diff?: NoteDiff; error?: string }>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [dlvs, active, archived] = await Promise.all([
          api.deliveries.list({ library_id: libraryId }, { signal }),
          listAllNotes(api, libraryId, "ativa", signal),
          listAllNotes(api, libraryId, "arquivada", signal),
        ]);
        setDeliveries(dlvs);
        const map: Record<Id, NoteSummary> = {};
        for (const n of [...active, ...archived]) map[n.id] = n;
        setNotesMap(map);

        // Entrega 'revisar' desfeita = existe revisão 'restauracao' posterior a ela.
        const undone = new Set<Id>();
        for (const d of dlvs) {
          if (d.type === "criar" && map[d.note_id]?.status === "arquivada") undone.add(d.id);
        }
        const revisar = dlvs.filter((d) => d.type === "revisar");
        const noteIds = [...new Set(revisar.map((d) => d.note_id))];
        const revsByNote = new Map<Id, Awaited<ReturnType<ApiV1["revisions"]["list"]>>>();
        await Promise.all(
          noteIds.map(async (id) => {
            revsByNote.set(id, await api.revisions.list(id, { signal }));
          }),
        );
        // Critério estrito: a restauração posterior precisa ter como origem a revisão previous_revision
        // da entrega. A RevisionSummary não traz a origem estruturada; só o label "Restaurada da vN".
        // Limitação: se o servidor usar outro formato de label, a entrega não é marcada como Desfeita
        // (o 409 do If-Match continua protegendo o Desfazer).
        const prevNumbers = new Map<Id, number>();
        await Promise.all(
          revisar.map(async (d) => {
            if (d.previous_revision_id) {
              prevNumbers.set(d.id, (await api.revisions.get(d.previous_revision_id, { signal })).number);
            }
          }),
        );
        for (const d of revisar) {
          const prev = prevNumbers.get(d.id);
          if (prev === undefined) continue;
          const revs = revsByNote.get(d.note_id) ?? [];
          if (revs.some((r) => r.type === "restauracao" && r.number > d.revision_number && restoredFrom(r.label) === prev)) {
            undone.add(d.id);
          }
        }
        setUndoneIds(undone);
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Não foi possível carregar as entregas.");
      } finally {
        setLoading(false);
      }
    },
    [api, libraryId],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    loadData(ctrl.signal);
    return () => ctrl.abort();
  }, [loadData]);

  const executeUndo = async (dlv: Delivery) => {
    const action = undoTarget(dlv);
    setBusyId(dlv.id);
    setError(null);
    try {
      // If-Match = revisão que a lista mostrou ao usuário. Se a nota mudou depois, a API responde 409.
      const known = notesMap[dlv.note_id]?.current_revision;
      const expected = known ?? (await api.notes.get(dlv.note_id)).current_revision;
      let updated: Note;
      if (action.action === "restaurar") {
        updated = await api.revisions.restore(action.note_id, action.revision_id, expected);
      } else {
        updated = await api.notes.archive(action.note_id, expected);
      }
      setConfirmingDeliveryId(null);
      setUndoneIds((prev) => new Set(prev).add(dlv.id));
      await loadData();
      onUndone?.(updated, dlv);
    } catch (err) {
      if (err instanceof ConflictError) {
        setConfirmingDeliveryId(null);
        await loadData();
        setError("A nota mudou depois que a lista foi carregada. Lista recarregada; confira e tente de novo.");
      } else {
        setError(err instanceof Error ? err.message : "Não foi possível desfazer a entrega.");
      }
    } finally {
      setBusyId(null);
    }
  };

  const toggleDiff = async (dlv: Delivery) => {
    if (diffs[dlv.id]) {
      setDiffs((prev) => {
        const { [dlv.id]: _omit, ...rest } = prev;
        return rest;
      });
      return;
    }
    setDiffs((prev) => ({ ...prev, [dlv.id]: { loading: true } }));
    try {
      const to = dlv.revision_number;
      let from = to - 1;
      if (dlv.previous_revision_id) from = (await api.revisions.get(dlv.previous_revision_id)).number;
      const diff = await api.revisions.diff(dlv.note_id, from, to);
      setDiffs((prev) => ({ ...prev, [dlv.id]: { loading: false, diff } }));
    } catch (err) {
      setDiffs((prev) => ({
        ...prev,
        [dlv.id]: { loading: false, error: err instanceof Error ? err.message : "Não foi possível carregar o diff." },
      }));
    }
  };

  const handleUndoClick = (dlv: Delivery) => {
    const action = undoTarget(dlv);
    if (action.action === "arquivar" && action.requires_confirmation) {
      setConfirmingDeliveryId(dlv.id);
      return;
    }
    void executeUndo(dlv);
  };

  return (
    <section
      aria-label="Entregas do Vegapunk"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-4)",
        padding: "var(--space-4)",
        background: "var(--card-bg)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-lg)",
        height: "100%",
        overflow: "auto",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--space-3)",
          borderBottom: "1px solid var(--border)",
          paddingBottom: "var(--space-3)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
          <Inbox size={18} aria-hidden="true" />
          <h2 style={{ margin: 0, fontSize: "var(--text-lg)" }}>Entregas do Vegapunk</h2>
          <span className="canvas-autosave-badge">{deliveries.length} entregas</span>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-2)",
            padding: "var(--space-2) var(--space-3)",
            borderRadius: "var(--radius-md)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger-fg)",
            fontSize: "var(--text-sm)",
          }}
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <p style={{ color: "var(--muted-foreground)", fontSize: "var(--text-sm)" }}>Carregando entregas…</p>
      ) : deliveries.length === 0 ? (
        <p className="empty" style={{ color: "var(--muted-foreground)", fontSize: "var(--text-sm)" }}>
          Nenhuma entrega registrada até o momento.
        </p>
      ) : (
        <ul
          aria-label="Entregas do Vegapunk"
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-3)",
          }}
        >
          {deliveries.map((dlv) => {
            const noteInfo = notesMap[dlv.note_id];
            const noteTitle = noteInfo?.title ?? dlv.note_id;
            const sourceTitle = dlv.source.title ?? dlv.source.url ?? dlv.idempotency_key;
            const safeUrl = toSafeHref(dlv.source.url);
            const isConfirming = confirmingDeliveryId === dlv.id;
            const isUndone = undoneIds.has(dlv.id);
            const diffState = diffs[dlv.id];
            const isArchivedRevisar = dlv.type === "revisar" && noteInfo?.status === "arquivada";
            const canDiff = dlv.type === "revisar" && !!dlv.previous_revision_id;

            return (
              <li
                key={dlv.id}
                style={{
                  padding: "var(--space-3) var(--space-4)",
                  background: "var(--panel-bg)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-2)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
                    <span
                      style={{
                        fontSize: "var(--text-xs)",
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: "var(--radius-xs)",
                        background: dlv.type === "criar" ? "var(--status-success-bg)" : "var(--accent-ai-bg)",
                        color: dlv.type === "criar" ? "var(--status-success-fg)" : "var(--accent-ai-fg)",
                        textTransform: "uppercase",
                      }}
                    >
                      {dlv.type}
                    </span>
                    <strong style={{ fontSize: "var(--text-base)" }}>{sourceTitle}</strong>
                    {dlv.source.kind && <span className="canvas-autosave-badge">{dlv.source.kind}</span>}
                    {safeUrl && (
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "4px",
                          fontSize: "var(--text-xs)",
                          color: "var(--accent-wikilink-fg)",
                        }}
                      >
                        <span>Fonte original</span>
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    )}
                  </div>

                  <span style={{ fontSize: "var(--text-xs)", color: "var(--muted-foreground)" }}>
                    {formatDate(dlv.created_at)}
                  </span>
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "var(--space-3)",
                    flexWrap: "wrap",
                    fontSize: "var(--text-xs)",
                    color: "var(--muted-foreground)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)", flexWrap: "wrap" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontFamily: "var(--font-mono)" }}>
                      <Folder size={12} aria-hidden="true" />
                      {dlv.destination.folder_path || "/"}
                    </span>
                    {dlv.destination.area && (
                      <span className="canvas-autosave-badge">
                        {dlv.destination.area}
                        {dlv.destination.subarea ? `/${dlv.destination.subarea}` : ""}
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: "4px 8px", fontSize: "var(--text-xs)" }}
                      aria-label={`Abrir nota ${noteTitle}`}
                      onClick={() => onOpenNote?.(dlv.note_id)}
                    >
                      <FileText size={12} aria-hidden="true" />
                      <span>{noteTitle}</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: "4px 8px", fontSize: "var(--text-xs)", fontFamily: "var(--font-mono)" }}
                      aria-label={`Ver revisão v${dlv.revision_number} de ${noteTitle}`}
                      onClick={() => onOpenRevision?.(dlv.note_id, dlv.revision_id, dlv.revision_number)}
                    >
                      <GitCommit size={12} aria-hidden="true" />
                      <span>v{dlv.revision_number}</span>
                    </button>

                    {canDiff && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 8px", fontSize: "var(--text-xs)" }}
                        aria-label={`${diffState ? "Ocultar" : "Ver"} diff da entrega ${sourceTitle}`}
                        aria-expanded={!!diffState}
                        onClick={() => void toggleDiff(dlv)}
                      >
                        <ChevronDown size={12} aria-hidden="true" />
                        <span>Diff</span>
                      </button>
                    )}

                    {isUndone && <span className="canvas-autosave-badge">Desfeita</span>}
                    {isArchivedRevisar && <span className="canvas-autosave-badge">Nota arquivada</span>}

                    <button
                      type="button"
                      className="btn btn-danger"
                      style={{ padding: "4px 8px", fontSize: "var(--text-xs)" }}
                      aria-label={`Desfazer entrega ${sourceTitle}`}
                      disabled={busyId !== null || isUndone || isArchivedRevisar}
                      title={isArchivedRevisar ? "Nota arquivada: desarquivar antes de desfazer a revisão." : undefined}
                      onClick={() => handleUndoClick(dlv)}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>Desfazer</span>
                    </button>
                  </div>
                </div>

                {diffState && (
                  <div
                    role="region"
                    aria-label={`Diff da entrega ${sourceTitle}`}
                    style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", overflow: "auto", maxHeight: 320 }}
                  >
                    {diffState.loading && <p>Carregando diff…</p>}
                    {diffState.error && <p role="alert">{diffState.error}</p>}
                    {diffState.diff && (
                      <>
                        {diffState.diff.frontmatter_changes.map((c) => (
                          <div key={c.key}>
                            {c.key}: {JSON.stringify(c.before)} → {JSON.stringify(c.after)}
                          </div>
                        ))}
                        {diffState.diff.lines.every((l) => l.op === "equal") &&
                          diffState.diff.frontmatter_changes.length === 0 && <p>Sem diferenças.</p>}
                        {diffState.diff.lines
                          .filter((l) => l.op !== "equal")
                          .map((l, i) => (
                            <div
                              key={i}
                              data-op={l.op}
                              style={{
                                whiteSpace: "pre-wrap",
                                background: l.op === "add" ? "var(--status-success-bg)" : "var(--status-danger-bg)",
                                color: l.op === "add" ? "var(--status-success-fg)" : "var(--status-danger-fg)",
                              }}
                            >
                              {l.op === "add" ? "+ " : "- "}
                              {l.text}
                            </div>
                          ))}
                      </>
                    )}
                  </div>
                )}

                {isConfirming && (
                  <div
                    role="alertdialog"
                    aria-label="Confirmar desfazer criação"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "var(--space-2)",
                      padding: "var(--space-2) var(--space-3)",
                      background: "var(--status-warning-bg)",
                      color: "var(--status-warning-fg)",
                      borderRadius: "var(--radius-sm)",
                      fontSize: "var(--text-xs)",
                    }}
                  >
                    <span>
                      Esta entrega criou a nota <strong>{noteTitle}</strong>. Desfazer irá arquivá-la.
                    </span>
                    <div style={{ display: "flex", gap: "var(--space-2)" }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "3px 8px", fontSize: "var(--text-xs)" }}
                        onClick={() => setConfirmingDeliveryId(null)}
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ padding: "3px 8px", fontSize: "var(--text-xs)" }}
                        disabled={busyId === dlv.id}
                        onClick={() => executeUndo(dlv)}
                      >
                        Confirmar arquivamento
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
