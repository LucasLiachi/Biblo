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
import { DialogFrame } from "./Dialog";

const PREVIEW_DEBOUNCE_MS = 300;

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
  // Chave (slug|título|revisão) da prévia que já chegou; a confirmação só libera quando bate com a atual.
  const [previewFor, setPreviewFor] = useState<string | null>(null);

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

  const previewKey = note ? `${slug.trim()}|${title.trim()}|${note.current_revision}` : null;
  const previewReady = previewKey !== null && previewFor === previewKey;

  // Calcula em dry_run quantos links serão atualizados antes de confirmar (CA5), com debounce.
  useEffect(() => {
    if (!note || mode !== "rename") return;
    if (!slug.trim()) {
      setPreviewError(null);
      return;
    }
    let active = true;
    const key = `${slug.trim()}|${title.trim()}|${note.current_revision}`;
    setPreviewError(null);
    const timer = setTimeout(() => {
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
          setPreviewFor(key);
        })
        .catch((err) => {
          if (!active) return;
          if (err instanceof ConflictError) {
            void adoptCurrent(err);
          } else if (err instanceof ValidationError) {
            setPreviewError(err.fields.map((f) => f.message).join(" "));
          } else {
            setPreviewError(err instanceof Error ? err.message : "Slug inválido.");
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, note, mode, slug, title]);

  // 409: adota a revisão current devolvida (ou recarrega a nota) para a prévia e a confirmação usarem o If-Match certo.
  const adoptCurrent = async (err: ConflictError) => {
    if (!note) return;
    const rev = err.current?.number;
    if (typeof rev === "number") {
      if (rev === note.current_revision) {
        // Mesma revisão: recarregar não muda o If-Match; pare para não entrar em laço de 409.
        setPreviewFor(null);
        setError(`Conflito na revisão ${rev}, que já é a atual. Feche e reabra o diálogo ou tente novamente mais tarde.`);
        return;
      }
      setNote({ ...note, current_revision: rev });
    } else {
      try {
        setNote(await api.notes.get(note.id));
      } catch {
        setPreviewFor(null);
        setError("A nota mudou e não foi possível recarregá-la. Feche e reabra o diálogo.");
        return;
      }
    }
    setError(
      `A nota mudou${typeof rev === "number" ? ` (revisão ${rev})` : ""}. A prévia foi recalculada; confirme novamente.`,
    );
  };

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
        await adoptCurrent(err);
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
        await adoptCurrent(err);
      } else {
        setError(err instanceof Error ? err.message : "Falha ao mover a nota.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogFrame title="Renomear e Mover" onClose={onClose}>
      <>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "var(--space-2)" }}>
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
            ) : !previewReady ? (
              <div aria-live="polite" style={{ fontSize: "var(--text-xs)" }}>
                Calculando links afetados…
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
                      ? "1 link será atualizado"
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
                disabled={submitting || Boolean(previewError) || !previewReady}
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
      </>
    </DialogFrame>
  );
}
