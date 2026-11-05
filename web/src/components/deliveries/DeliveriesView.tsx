import { ExternalLink, FileText, Folder, GitCommit, Inbox, RotateCcw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  createApiV1,
  undoTarget,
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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [dlvs, notesPage] = await Promise.all([
          api.deliveries.list({ library_id: libraryId }, { signal }),
          api.notes.list({ library_id: libraryId }, { signal }),
        ]);
        setDeliveries(dlvs);
        const map: Record<Id, NoteSummary> = {};
        for (const n of notesPage.items) map[n.id] = n;
        setNotesMap(map);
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
      const currentNote = await api.notes.get(dlv.note_id);
      let updated: Note;
      if (action.action === "restaurar") {
        updated = await api.revisions.restore(action.note_id, action.revision_id, currentNote.current_revision);
      } else {
        updated = await api.notes.archive(action.note_id, currentNote.current_revision);
      }
      setConfirmingDeliveryId(null);
      await loadData();
      onUndone?.(updated, dlv);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível desfazer a entrega.");
    } finally {
      setBusyId(null);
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

                    <button
                      type="button"
                      className="btn btn-danger"
                      style={{ padding: "4px 8px", fontSize: "var(--text-xs)" }}
                      aria-label={`Desfazer entrega ${sourceTitle}`}
                      disabled={busyId !== null}
                      onClick={() => handleUndoClick(dlv)}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>Desfazer</span>
                    </button>
                  </div>
                </div>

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
