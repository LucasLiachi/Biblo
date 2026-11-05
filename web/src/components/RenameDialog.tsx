import { ArrowRightLeft, Edit3, FolderInput, Link2, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  ConflictError,
  createApiV1,
  ValidationError,
  type ApiV1,
  type Folder,
  type Id,
  type Note,
  type NoteRef,
  type RenameResult,
} from "../api/v1";

export interface RenameDialogProps {
  noteId: Id;
  initialMode?: "rename" | "move";
  api?: ApiV1;
  onRenamed?: (result: RenameResult) => void;
  onMoved?: (note: Note) => void;
  onConflict?: (error: ConflictError) => void;
  onClose: () => void;
}

export function RenameDialog({
  noteId,
  initialMode = "rename",
  api: apiProp,
  onRenamed,
  onMoved,
  onConflict,
  onClose,
}: RenameDialogProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [mode, setMode] = useState<"rename" | "move">(initialMode);
  const [note, setNote] = useState<Note | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);

  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [targetFolderId, setTargetFolderId] = useState<Id | null>(null);

  const [previewCount, setPreviewCount] = useState<number>(0);
  const [affectedNotes, setAffectedNotes] = useState<NoteRef[]>([]);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    api.notes
      .get(noteId, { signal: ctrl.signal })
      .then(async (n) => {
        setNote(n);
        setTitle(n.title);
        setSlug(n.slug);
        setTargetFolderId(n.folder_id);
        const flds = await api.folders.list(n.library_id, { signal: ctrl.signal }).catch(() => [] as Folder[]);
        setFolders(flds);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Não foi possível carregar a nota.");
      })
      .finally(() => {
        setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, noteId]);

  // Calcula em dry_run quantos links serão atualizados antes de confirmar (CA5)
  useEffect(() => {
    if (!note || mode !== "rename" || !slug.trim()) return;
    let active = true;
    setPreviewError(null);
    api.notes
      .rename(
        note.id,
        { slug: slug.trim(), title: title.trim() || note.title, dry_run: true },
        note.current_revision,
      )
      .then((res) => {
        if (!active) return;
        setPreviewCount(res.updated_links);
        setAffectedNotes(res.affected_notes);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ValidationError) {
          setPreviewError(err.fields.map((f) => f.message).join(" "));
        } else {
          setPreviewError(err instanceof Error ? err.message : "Slug inválido.");
        }
      });
    return () => {
      active = false;
    };
  }, [api, note, mode, slug, title]);

  const handleConfirmRename = async () => {
    if (!note) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.notes.rename(
        note.id,
        { slug: slug.trim(), title: title.trim() || note.title, dry_run: false },
        note.current_revision,
      );
      onRenamed?.(res);
      onClose();
    } catch (err) {
      if (err instanceof ConflictError) {
        onConflict?.(err);
        setError(err.message);
      } else if (err instanceof ValidationError) {
        setError(err.fields.map((f) => f.message).join(" "));
      } else {
        setError(err instanceof Error ? err.message : "Falha ao renomear a nota.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmMove = async () => {
    if (!note) return;
    setSubmitting(true);
    setError(null);
    try {
      const updated = await api.notes.move(
        note.id,
        { folder_id: targetFolderId },
        note.current_revision,
      );
      onMoved?.(updated);
      onClose();
    } catch (err) {
      if (err instanceof ConflictError) {
        onConflict?.(err);
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : "Falha ao mover a nota.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Renomear ou mover nota">
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
          <h2 style={{ margin: 0 }}>Renomear e Mover</h2>
          <div className="view-mode-selector" role="tablist" aria-label="Operação">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "rename"}
              className={`view-mode-btn ${mode === "rename" ? "active" : ""}`}
              onClick={() => setMode("rename")}
            >
              <Edit3 size={12} aria-hidden="true" /> Renomear
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "move"}
              className={`view-mode-btn ${mode === "move" ? "active" : ""}`}
              onClick={() => setMode("move")}
            >
              <FolderInput size={12} aria-hidden="true" /> Mover
            </button>
          </div>
        </header>

        {error && (
          <div role="alert" className="field-error" style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
            <ShieldAlert size={15} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {loading ? (
          <p>Carregando…</p>
        ) : mode === "rename" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Novo título</span>
              <input
                type="text"
                aria-label="Novo título"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Novo slug</span>
              <input
                type="text"
                aria-label="Novo slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                style={{ fontFamily: "var(--font-mono)" }}
              />
            </label>

            {previewError ? (
              <div role="alert" className="field-error">
                {previewError}
              </div>
            ) : (
              <div
                aria-live="polite"
                style={{
                  padding: "var(--space-2) var(--space-3)",
                  background: "var(--panel-bg)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  fontSize: "var(--text-xs)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-1-5)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1-5)", fontWeight: 600 }}>
                  <Link2 size={13} aria-hidden="true" />
                  <span>
                    {previewCount === 1
                      ? "1 link será atualizado antes de confirmar"
                      : `${previewCount} links serão atualizados`}
                  </span>
                </div>
                {affectedNotes.length > 0 && (
                  <ul style={{ margin: 0, paddingLeft: "var(--space-4)", color: "var(--muted-foreground)" }}>
                    {affectedNotes.map((an) => (
                      <li key={an.id}>{an.title}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="dialog-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting || Boolean(previewError)}
                onClick={handleConfirmRename}
              >
                <ArrowRightLeft size={14} aria-hidden="true" />
                <span>Confirmar renomeação</span>
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Pasta de destino</span>
              <select
                aria-label="Pasta de destino"
                value={targetFolderId ?? ""}
                onChange={(e) => setTargetFolderId(e.target.value || null)}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  background: "var(--input-bg)",
                  color: "var(--foreground)",
                  border: "1px solid var(--input-border)",
                  borderRadius: "var(--radius-md)",
                }}
              >
                <option value="">/ (Raiz da biblioteca)</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>

            <div className="dialog-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancelar
              </button>
              <button type="button" className="btn btn-primary" disabled={submitting} onClick={handleConfirmMove}>
                <FolderInput size={14} aria-hidden="true" />
                <span>Confirmar movimentação</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
