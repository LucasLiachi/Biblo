import { ArchiveRestore, Clock, Columns2, GitCompare, History, RotateCcw, Rows2, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ConflictError,
  createApiV1,
  type ApiV1,
  type DiffLine,
  type FrontmatterChange,
  type Id,
  type Note,
  type NoteDiff,
  type RevisionAuthor,
  type RevisionSummary,
  type RevisionType,
} from "../../api/v1";

export interface HistoryPanelProps {
  noteId: Id;
  /** Número da revisão atual na nota aberta (para If-Match ao restaurar). */
  currentRevision?: number;
  /** Revisão inicial pré-selecionada no comparador. */
  initialFrom?: number;
  /** Revisão final pré-selecionada no comparador. */
  initialTo?: number;
  /** Instância da API v1 (injetável nos testes). */
  api?: ApiV1;
  /** Chamado após restaurar uma revisão com a nota atualizada (nova revisão de restauração). */
  onRestored?: (note: Note) => void;
  /** Chamado se ocorrer conflito 409 ao restaurar. */
  onConflict?: (error: ConflictError) => void;
  /** Chamado após desarquivar a nota (com a nota atualizada). */
  onUnarchived?: (note: Note) => void;
  /** Fecha o painel/modal quando aplicável. */
  onClose?: () => void;
}

/** Revisões exibidas por vez na linha do tempo (a API devolve a lista completa). */
export const HISTORY_PAGE_SIZE = 50;

const AUTHOR_LABELS: Record<RevisionAuthor, string> = {
  humano: "Humano",
  vegapunk: "Vegapunk",
  importacao: "Importação",
  sistema: "Sistema",
};

const TYPE_LABELS: Record<RevisionType, string> = {
  autosave: "Autosave",
  manual: "Manual",
  nomeada: "Nomeada",
  restauracao: "Restauração",
  entrega: "Entrega",
};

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

function formatValue(val: unknown): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

interface SideBySideRow {
  leftLine: number | null;
  leftText: string;
  leftOp: "equal" | "remove" | "empty";
  rightLine: number | null;
  rightText: string;
  rightOp: "equal" | "add" | "empty";
}

/** Agrupa blocos consecutivos de remove/add em pares lado a lado. */
export function buildSideBySideRows(lines: DiffLine[]): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.op === "equal") {
      rows.push({
        leftLine: cur.old_line,
        leftText: cur.text,
        leftOp: "equal",
        rightLine: cur.new_line,
        rightText: cur.text,
        rightOp: "equal",
      });
      i++;
      continue;
    }
    const removes: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].op !== "equal") {
      if (lines[i].op === "remove") removes.push(lines[i]);
      else adds.push(lines[i]);
      i++;
    }
    const maxLen = Math.max(removes.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const r = removes[k];
      const a = adds[k];
      rows.push({
        leftLine: r ? r.old_line : null,
        leftText: r ? r.text : "",
        leftOp: r ? "remove" : "empty",
        rightLine: a ? a.new_line : null,
        rightText: a ? a.text : "",
        rightOp: a ? "add" : "empty",
      });
    }
  }
  return rows;
}

export interface RevisionDiffViewProps {
  diff: NoteDiff;
  mode?: "side-by-side" | "unified";
}

export function RevisionDiffView({ diff, mode = "side-by-side" }: RevisionDiffViewProps) {
  const sideRows = useMemo(() => buildSideBySideRows(diff.lines), [diff.lines]);
  const addedCount = useMemo(() => diff.lines.filter((l) => l.op === "add").length, [diff.lines]);
  const removedCount = useMemo(() => diff.lines.filter((l) => l.op === "remove").length, [diff.lines]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--space-2)",
          fontSize: "var(--text-xs)",
          color: "var(--muted-foreground)",
        }}
      >
        <span>
          Comparando <strong>v{diff.from}</strong> → <strong>v{diff.to}</strong>
        </span>
        <div style={{ display: "flex", gap: "var(--space-2)" }}>
          <span style={{ color: "var(--status-success-fg)", fontFamily: "var(--font-mono)" }}>+{addedCount}</span>
          <span style={{ color: "var(--status-danger-fg)", fontFamily: "var(--font-mono)" }}>-{removedCount}</span>
        </div>
      </div>

      {diff.frontmatter_changes.length > 0 && (
        <div
          aria-label="Alterações de propriedades"
          style={{
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            background: "var(--panel-bg)",
            padding: "var(--space-2) var(--space-3)",
            fontSize: "var(--text-xs)",
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: "var(--space-1)", color: "var(--muted-foreground)" }}>
            Propriedades alteradas ({diff.frontmatter_changes.length})
          </div>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "4px" }}>
            {diff.frontmatter_changes.map((fc: FrontmatterChange) => (
              <li key={fc.key} style={{ fontFamily: "var(--font-mono)" }}>
                <strong>{fc.key}:</strong>{" "}
                <span style={{ color: "var(--status-danger-fg)", textDecoration: "line-through" }}>
                  {formatValue(fc.before)}
                </span>{" "}
                → <span style={{ color: "var(--status-success-fg)" }}>{formatValue(fc.after)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {mode === "side-by-side" ? (
        <div
          role="region"
          aria-label="Diff lado a lado"
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            overflow: "hidden",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--text-xs)",
            background: "var(--input-bg)",
          }}
        >
          <div
            style={{
              padding: "var(--space-1-5) var(--space-3)",
              background: "var(--panel-bg)",
              borderBottom: "1px solid var(--border)",
              borderRight: "1px solid var(--border)",
              fontWeight: 600,
              color: "var(--muted-foreground)",
            }}
          >
            v{diff.from} (anterior)
          </div>
          <div
            style={{
              padding: "var(--space-1-5) var(--space-3)",
              background: "var(--panel-bg)",
              borderBottom: "1px solid var(--border)",
              fontWeight: 600,
              color: "var(--muted-foreground)",
            }}
          >
            v{diff.to} (comparada)
          </div>
          {sideRows.map((row, idx) => (
            <div key={idx} style={{ display: "contents" }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "36px 1fr",
                  gap: "var(--space-2)",
                  padding: "2px var(--space-2)",
                  borderRight: "1px solid var(--border)",
                  background: row.leftOp === "remove" ? "var(--status-danger-bg)" : "transparent",
                  color: row.leftOp === "remove" ? "var(--status-danger-fg)" : "var(--foreground)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                <span style={{ color: "var(--muted-foreground)", textAlign: "right", userSelect: "none" }}>
                  {row.leftLine ?? ""}
                </span>
                <span>{row.leftOp === "remove" ? `- ${row.leftText}` : row.leftText}</span>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "36px 1fr",
                  gap: "var(--space-2)",
                  padding: "2px var(--space-2)",
                  background: row.rightOp === "add" ? "var(--status-success-bg)" : "transparent",
                  color: row.rightOp === "add" ? "var(--status-success-fg)" : "var(--foreground)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                <span style={{ color: "var(--muted-foreground)", textAlign: "right", userSelect: "none" }}>
                  {row.rightLine ?? ""}
                </span>
                <span>{row.rightOp === "add" ? `+ ${row.rightText}` : row.rightText}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div
          role="region"
          aria-label="Diff unificado"
          style={{
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            overflow: "hidden",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--text-xs)",
            background: "var(--input-bg)",
          }}
        >
          {diff.lines.map((line, idx) => (
            <div
              key={idx}
              style={{
                display: "grid",
                gridTemplateColumns: "36px 36px 1fr",
                gap: "var(--space-2)",
                padding: "2px var(--space-2)",
                background:
                  line.op === "add"
                    ? "var(--status-success-bg)"
                    : line.op === "remove"
                      ? "var(--status-danger-bg)"
                      : "transparent",
                color:
                  line.op === "add"
                    ? "var(--status-success-fg)"
                    : line.op === "remove"
                      ? "var(--status-danger-fg)"
                      : "var(--foreground)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              <span style={{ color: "var(--muted-foreground)", textAlign: "right", userSelect: "none" }}>
                {line.old_line ?? ""}
              </span>
              <span style={{ color: "var(--muted-foreground)", textAlign: "right", userSelect: "none" }}>
                {line.new_line ?? ""}
              </span>
              <span>
                {line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  "}
                {line.text}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function HistoryPanel({
  noteId,
  currentRevision: currentRevisionProp,
  initialFrom,
  initialTo,
  api: apiProp,
  onRestored,
  onConflict,
  onUnarchived,
  onClose,
}: HistoryPanelProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [revisions, setRevisions] = useState<RevisionSummary[]>([]);
  const [activeCurrentRev, setActiveCurrentRev] = useState<number>(currentRevisionProp ?? 1);
  const [fromRev, setFromRev] = useState<number | null>(initialFrom ?? null);
  const [toRev, setToRev] = useState<number | null>(initialTo ?? null);
  const [diff, setDiff] = useState<NoteDiff | null>(null);
  const [diffMode, setDiffMode] = useState<"side-by-side" | "unified">("side-by-side");
  const [hideAutosave, setHideAutosave] = useState(false);
  const [loading, setLoading] = useState(true);
  const [diffLoading, setDiffLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<Id | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const [unarchiving, setUnarchiving] = useState(false);
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);

  useEffect(() => {
    if (currentRevisionProp !== undefined) {
      setActiveCurrentRev(currentRevisionProp);
    }
  }, [currentRevisionProp]);

  const loadRevisions = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [list, note] = await Promise.all([
          api.revisions.list(noteId, { signal }),
          api.notes.get(noteId, { signal }),
        ]);
        const sortedDesc = [...list].sort((a, b) => b.number - a.number);
        setRevisions(sortedDesc);
        setArchived(note.status === "arquivada");
        if (sortedDesc.length > 0) {
          const latest = sortedDesc[0].number;
          if (currentRevisionProp === undefined) {
            setActiveCurrentRev(note.current_revision);
          }
          setToRev((prev) => prev ?? initialTo ?? latest);
          setFromRev((prev) => {
            if (prev !== null) return prev;
            if (initialFrom !== undefined) return initialFrom;
            return sortedDesc.length > 1 ? sortedDesc[1].number : latest;
          });
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Não foi possível carregar o histórico.");
      } finally {
        setLoading(false);
      }
    },
    [api, noteId, currentRevisionProp, initialFrom, initialTo],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    loadRevisions(ctrl.signal);
    return () => ctrl.abort();
  }, [loadRevisions]);

  useEffect(() => {
    if (fromRev === null || toRev === null) return;
    const ctrl = new AbortController();
    setDiffLoading(true);
    api.revisions
      .diff(noteId, fromRev, toRev, { signal: ctrl.signal })
      .then((res) => {
        setDiff(res);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Erro ao calcular diff.");
      })
      .finally(() => {
        setDiffLoading(false);
      });
    return () => ctrl.abort();
  }, [api, noteId, fromRev, toRev]);

  const reloadList = async () => {
    const list = await api.revisions.list(noteId);
    setRevisions([...list].sort((a, b) => b.number - a.number));
  };

  const handleUnarchive = async () => {
    setUnarchiving(true);
    setError(null);
    try {
      const updated = await api.notes.unarchive(noteId, activeCurrentRev);
      setActiveCurrentRev(updated.current_revision);
      setArchived(false);
      await reloadList();
      onUnarchived?.(updated);
    } catch (err) {
      await recoverFromConflict(err, "Falha ao desarquivar a nota.");
    } finally {
      setUnarchiving(false);
    }
  };

  /** 409: adota a revisão atual do servidor, recarrega a lista e pede nova tentativa. */
  const recoverFromConflict = async (err: unknown, fallback: string) => {
    if (err instanceof ConflictError) {
      onConflict?.(err);
      if (err.current) setActiveCurrentRev(err.current.number);
      try {
        await reloadList();
      } catch {
        /* a mensagem de conflito já informa o usuário */
      }
      setError("A nota mudou desde que o histórico foi aberto. A revisão atual foi atualizada: tente novamente.");
    } else {
      setError(err instanceof Error ? err.message : fallback);
    }
  };

  const handleRestore = async (rev: RevisionSummary) => {
    setRestoringId(rev.id);
    setError(null);
    try {
      const updated = await api.revisions.restore(noteId, rev.id, activeCurrentRev);
      setActiveCurrentRev(updated.current_revision);
      await reloadList();
      setFromRev(rev.number);
      setToRev(updated.current_revision);
      onRestored?.(updated);
    } catch (err) {
      await recoverFromConflict(err, "Falha ao restaurar revisão.");
    } finally {
      setRestoringId(null);
    }
  };

  const visibleRevisions = useMemo(
    () => (hideAutosave ? revisions.filter((r) => r.type !== "autosave") : revisions),
    [revisions, hideAutosave],
  );

  const shownRevisions = useMemo(() => visibleRevisions.slice(0, visibleCount), [visibleRevisions, visibleCount]);
  const remaining = visibleRevisions.length - shownRevisions.length;

  return (
    <section
      aria-label="Histórico de revisões"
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
          <History size={18} aria-hidden="true" />
          <h2 style={{ margin: 0, fontSize: "var(--text-lg)" }}>Histórico de Revisões</h2>
          <span className="canvas-autosave-badge">v{activeCurrentRev} atual</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
          <label className="settings-check" style={{ cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={hideAutosave}
              onChange={(e) => setHideAutosave(e.target.checked)}
            />
            <span>Ocultar autosaves</span>
          </label>
          {onClose && (
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Fechar
            </button>
          )}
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

      {archived && (
        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--space-2)",
            padding: "var(--space-2) var(--space-3)",
            borderRadius: "var(--radius-md)",
            background: "var(--status-warning-bg)",
            color: "var(--status-warning-fg)",
            fontSize: "var(--text-sm)",
          }}
        >
          <span>Nota arquivada: desarquive para restaurar revisões.</span>
          <button type="button" className="btn btn-secondary" disabled={unarchiving} onClick={handleUnarchive}>
            <ArchiveRestore size={14} aria-hidden="true" />
            <span>Desarquivar</span>
          </button>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(260px, 320px) 1fr",
          gap: "var(--space-4)",
          minHeight: 0,
          flex: 1,
        }}
      >
        {/* Linha do tempo */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2)",
            borderRight: "1px solid var(--border)",
            paddingRight: "var(--space-3)",
            overflowY: "auto",
          }}
        >
          <h3
            style={{
              margin: 0,
              fontSize: "var(--text-xs)",
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              color: "var(--muted-foreground)",
            }}
          >
            Linha do tempo ({visibleRevisions.length})
          </h3>

          {loading ? (
            <p style={{ color: "var(--muted-foreground)", fontSize: "var(--text-sm)" }}>Carregando revisões…</p>
          ) : (
            <ul
              aria-label="Linha do tempo de revisões"
              style={{
                listStyle: "none",
                margin: 0,
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: "var(--space-2)",
              }}
            >
              {shownRevisions.map((rev) => {
                const isSelectedFrom = fromRev === rev.number;
                const isSelectedTo = toRev === rev.number;
                return (
                  <li
                    key={rev.id}
                    style={{
                      padding: "var(--space-2) var(--space-3)",
                      borderRadius: "var(--radius-md)",
                      border: "1px solid var(--border)",
                      background: isSelectedFrom || isSelectedTo ? "var(--tree-active)" : "var(--panel-bg)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "var(--space-1-5)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1-5)", flexWrap: "wrap" }}>
                        <strong style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-sm)" }}>
                          v{rev.number}
                        </strong>
                        <span className="canvas-autosave-badge">{TYPE_LABELS[rev.type]}</span>
                        <span
                          style={{
                            fontSize: "var(--text-xs)",
                            padding: "1px 6px",
                            borderRadius: "var(--radius-xs)",
                            background: rev.author === "vegapunk" ? "var(--accent-ai-bg)" : "var(--input-bg)",
                            color: rev.author === "vegapunk" ? "var(--accent-ai-fg)" : "var(--muted-foreground)",
                          }}
                        >
                          {AUTHOR_LABELS[rev.author]}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "3px 8px", fontSize: "var(--text-xs)" }}
                        aria-label={`Restaurar v${rev.number}`}
                        disabled={restoringId !== null || archived}
                        onClick={() => handleRestore(rev)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>Restaurar</span>
                      </button>
                    </div>

                    {rev.label && (
                      <div style={{ fontSize: "var(--text-sm)", fontWeight: 600, color: "var(--accent-primary-fg)" }}>
                        {rev.label}
                      </div>
                    )}
                    {rev.message && (
                      <div style={{ fontSize: "var(--text-xs)", color: "var(--foreground)" }}>{rev.message}</div>
                    )}

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: "var(--text-xs)",
                        color: "var(--muted-foreground)",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <Clock size={11} aria-hidden="true" />
                        {formatDate(rev.created_at)}
                      </span>
                      <div style={{ display: "inline-flex", gap: "4px" }}>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          style={{ padding: "1px 6px", fontSize: "var(--text-xs)" }}
                          onClick={() => setFromRev(rev.number)}
                          aria-pressed={isSelectedFrom}
                        >
                          Origem
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          style={{ padding: "1px 6px", fontSize: "var(--text-xs)" }}
                          onClick={() => setToRev(rev.number)}
                          aria-pressed={isSelectedTo}
                        >
                          Destino
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {!loading && remaining > 0 && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setVisibleCount((c) => c + HISTORY_PAGE_SIZE)}
            >
              Carregar mais ({remaining} restantes)
            </button>
          )}
        </div>

        {/* Painel de comparação / diff */}
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", minWidth: 0, overflowY: "auto" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "var(--space-3)",
              flexWrap: "wrap",
              padding: "var(--space-2) var(--space-3)",
              background: "var(--panel-bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-md)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
              <GitCompare size={15} aria-hidden="true" />
              <label style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1-5)", fontSize: "var(--text-sm)" }}>
                <span>De:</span>
                <select
                  aria-label="Revisão anterior"
                  value={fromRev ?? ""}
                  onChange={(e) => setFromRev(Number(e.target.value))}
                  style={{
                    padding: "4px 8px",
                    background: "var(--input-bg)",
                    color: "var(--foreground)",
                    border: "1px solid var(--input-border)",
                    borderRadius: "var(--radius-sm)",
                    fontSize: "var(--text-xs)",
                  }}
                >
                  {revisions.map((r) => (
                    <option key={r.id} value={r.number}>
                      v{r.number} · {TYPE_LABELS[r.type]} ({AUTHOR_LABELS[r.author]})
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1-5)", fontSize: "var(--text-sm)" }}>
                <span>Para:</span>
                <select
                  aria-label="Revisão comparada"
                  value={toRev ?? ""}
                  onChange={(e) => setToRev(Number(e.target.value))}
                  style={{
                    padding: "4px 8px",
                    background: "var(--input-bg)",
                    color: "var(--foreground)",
                    border: "1px solid var(--input-border)",
                    borderRadius: "var(--radius-sm)",
                    fontSize: "var(--text-xs)",
                  }}
                >
                  {revisions.map((r) => (
                    <option key={r.id} value={r.number}>
                      v{r.number} · {TYPE_LABELS[r.type]} ({AUTHOR_LABELS[r.author]})
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="view-mode-selector" role="group" aria-label="Modo de visualização do diff">
              <button
                type="button"
                className={`view-mode-btn ${diffMode === "side-by-side" ? "active" : ""}`}
                onClick={() => setDiffMode("side-by-side")}
              >
                <Columns2 size={12} aria-hidden="true" /> Lado a lado
              </button>
              <button
                type="button"
                className={`view-mode-btn ${diffMode === "unified" ? "active" : ""}`}
                onClick={() => setDiffMode("unified")}
              >
                <Rows2 size={12} aria-hidden="true" /> Unificado
              </button>
            </div>
          </div>

          {diffLoading && (
            <p style={{ color: "var(--muted-foreground)", fontSize: "var(--text-sm)" }}>Calculando diferenças…</p>
          )}

          {!diffLoading && diff && <RevisionDiffView diff={diff} mode={diffMode} />}
        </div>
      </div>
    </section>
  );
}

