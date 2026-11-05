import { ClipboardPaste, FilePlus2, FolderUp, ShieldAlert, Upload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  createApiV1,
  NOTE_KINDS,
  TAXONOMY,
  ValidationError,
  type ApiV1,
  type Folder,
  type Id,
  type ImportReport,
  type Note,
  type NoteKind,
  type Taxonomy,
} from "../../api/v1";
import { splitFrontmatter } from "../../api/v1/wiki";
import {
  buildContractNoteTemplate,
  buildContractSlug,
  defaultIdCriacao,
} from "../templates/TemplatesPicker";

export type NewNoteTab = "new" | "paste" | "import";

export interface NewNoteDialogProps {
  libraryId: Id;
  defaultFolderId?: Id | null;
  initialTab?: NewNoteTab;
  api?: ApiV1;
  onCreated?: (note: Note) => void;
  onImported?: (report: ImportReport) => void;
  onClose?: () => void;
}

export function NewNoteDialog({
  libraryId,
  defaultFolderId = null,
  initialTab = "new",
  api: apiProp,
  onCreated,
  onImported,
  onClose,
}: NewNoteDialogProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [tab, setTab] = useState<NewNoteTab>(initialTab);
  const [taxonomy, setTaxonomy] = useState<Taxonomy>(TAXONOMY);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderId, setFolderId] = useState<Id | null>(defaultFolderId);

  // Campos de Nova Nota / Colar Markdown
  const [title, setTitle] = useState("");
  const [area, setArea] = useState("TEC");
  const [subarea, setSubarea] = useState("IA");
  const [tipo, setTipo] = useState<NoteKind>("permanente");
  const [useTemplate, setUseTemplate] = useState(true);
  const [pastedMarkdown, setPastedMarkdown] = useState("");

  // Campos de Importação .md
  const [mdFiles, setMdFiles] = useState<File[]>([]);
  const [attFiles, setAttFiles] = useState<File[]>([]);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all([
      api.folders.list(libraryId, { signal: ctrl.signal }).catch(() => [] as Folder[]),
      api.taxonomy.get({ signal: ctrl.signal }).catch(() => TAXONOMY),
    ]).then(([flds, tax]) => {
      setFolders(flds);
      setTaxonomy(tax);
    });
    return () => ctrl.abort();
  }, [api, libraryId]);

  const currentAreaObj = useMemo(
    () => taxonomy.areas.find((a) => a.code === area) ?? taxonomy.areas[0],
    [taxonomy, area],
  );
  const availableSubareas = useMemo(() => currentAreaObj?.subareas ?? [], [currentAreaObj]);

  const handleAreaChange = (newArea: string) => {
    setArea(newArea);
    const nextAreaObj = taxonomy.areas.find((a) => a.code === newArea);
    if (nextAreaObj && !nextAreaObj.subareas.some((s) => s.code === subarea)) {
      setSubarea(nextAreaObj.subareas[0]?.code ?? "");
    }
  };

  const handleCreateOrPaste = async () => {
    setBusy(true);
    setError(null);
    setFieldErrors({});

    try {
      const cleanTitle = title.trim() || "Nova Nota";
      const slug = buildContractSlug({ title: cleanTitle, area, subarea });

      let body = "";
      let frontmatter: Record<string, unknown> = {
        id_criacao: defaultIdCriacao(),
        tipo,
        fontes: ["nota-manual"],
        tags: [subarea.toLowerCase()],
      };

      if (tab === "paste") {
        const parsed = splitFrontmatter(pastedMarkdown);
        body = parsed.body;
        frontmatter = {
          ...frontmatter,
          ...parsed.frontmatter,
        };
      } else if (useTemplate) {
        const tpl = buildContractNoteTemplate({
          title: cleanTitle,
          area,
          subarea,
          tipo,
        });
        body = tpl.body;
        frontmatter = tpl.frontmatter;
      }

      const created = await api.notes.create({
        library_id: libraryId,
        folder_id: folderId,
        slug,
        title: cleanTitle,
        area,
        subarea,
        frontmatter,
        body,
        save: { type: "manual", message: "Nota criada manualmente" },
      });

      onCreated?.(created);
      onClose?.();
    } catch (err) {
      if (err instanceof ValidationError) {
        const map: Record<string, string> = {};
        for (const f of err.fields) map[f.field] = f.message;
        setFieldErrors(map);
      } else {
        setError(err instanceof Error ? err.message : "Não foi possível criar a nota.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (mdFiles.length === 0) {
      setError("Selecione ao menos um arquivo .md para importar.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const report = await api.importMarkdown({
        library_id: libraryId,
        folder_id: folderId,
        files: mdFiles,
        attachments: attFiles,
      });
      setImportReport(report);
      onImported?.(report);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha na importação de arquivos.");
    } finally {
      setBusy(false);
    }
  };

  const fieldStyle = {
    width: "100%",
    padding: "6px 8px",
    background: "var(--input-bg)",
    color: "var(--foreground)",
    border: "1px solid var(--input-border)",
    borderRadius: "var(--radius-sm)",
    fontSize: "var(--text-sm)",
  } as const;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Adicionar nota"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-4)",
        padding: "var(--space-5)",
        background: "var(--card-bg)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-xl)",
        boxShadow: "var(--shadow-modal)",
        maxWidth: "620px",
        width: "100%",
      }}
    >
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)" }}>
        <h2 style={{ margin: 0, fontSize: "var(--text-lg)" }}>Adicionar Conhecimento Manualmente</h2>
        <div className="view-mode-selector" role="tablist" aria-label="Modo de criação">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "new"}
            className={`view-mode-btn ${tab === "new" ? "active" : ""}`}
            onClick={() => setTab("new")}
          >
            <FilePlus2 size={12} aria-hidden="true" /> Nova nota
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "paste"}
            className={`view-mode-btn ${tab === "paste" ? "active" : ""}`}
            onClick={() => setTab("paste")}
          >
            <ClipboardPaste size={12} aria-hidden="true" /> Colar markdown
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "import"}
            className={`view-mode-btn ${tab === "import" ? "active" : ""}`}
            onClick={() => setTab("import")}
          >
            <FolderUp size={12} aria-hidden="true" /> Importar .md
          </button>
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
          <ShieldAlert size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
        <span>Pasta de destino</span>
        <select
          aria-label="Pasta de destino"
          value={folderId ?? ""}
          onChange={(e) => setFolderId(e.target.value || null)}
          style={fieldStyle}
        >
          <option value="">/ (Raiz da biblioteca)</option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.path}
            </option>
          ))}
        </select>
      </label>

      {tab !== "import" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Título da nota</span>
            <input
              type="text"
              aria-label="Título da nota"
              placeholder="Ex.: Grafos de Conhecimento"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              style={fieldStyle}
            />
            {fieldErrors.title && (
              <span role="alert" style={{ color: "var(--status-danger-fg)", fontSize: "var(--text-xs)" }}>
                {fieldErrors.title}
              </span>
            )}
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "var(--space-2)" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Grande Área</span>
              <select
                aria-label="Grande Área"
                value={area}
                onChange={(e) => handleAreaChange(e.target.value)}
                style={fieldStyle}
              >
                {taxonomy.areas.map((a) => (
                  <option key={a.code} value={a.code}>
                    {a.code} — {a.name}
                  </option>
                ))}
              </select>
              {fieldErrors.area && (
                <span role="alert" style={{ color: "var(--status-danger-fg)", fontSize: "var(--text-xs)" }}>
                  {fieldErrors.area}
                </span>
              )}
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Subárea</span>
              <select
                aria-label="Subárea"
                value={subarea}
                onChange={(e) => setSubarea(e.target.value)}
                style={fieldStyle}
              >
                {availableSubareas.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.code} — {s.name}
                  </option>
                ))}
              </select>
              {fieldErrors.subarea && (
                <span role="alert" style={{ color: "var(--status-danger-fg)", fontSize: "var(--text-xs)" }}>
                  {fieldErrors.subarea}
                </span>
              )}
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Tipo</span>
              <select
                aria-label="Tipo da nota"
                value={tipo}
                onChange={(e) => setTipo(e.target.value as NoteKind)}
                style={fieldStyle}
              >
                {NOTE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {tab === "new" && (
            <label className="settings-check" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={useTemplate}
                onChange={(e) => setUseTemplate(e.target.checked)}
              />
              <span>Iniciar com o modelo do CONTRATO § 6</span>
            </label>
          )}

          {tab === "paste" && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Markdown colado</span>
              <textarea
                aria-label="Markdown colado"
                rows={6}
                value={pastedMarkdown}
                onChange={(e) => setPastedMarkdown(e.target.value)}
                placeholder="Cole aqui o conteúdo Markdown (com ou sem frontmatter YAML)…"
                style={{ ...fieldStyle, fontFamily: "var(--font-mono)" }}
              />
            </label>
          )}

          <div className="dialog-actions">
            {onClose && (
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancelar
              </button>
            )}
            <button type="button" className="btn btn-primary" disabled={busy} onClick={handleCreateOrPaste}>
              <FilePlus2 size={14} aria-hidden="true" />
              <span>Criar nota</span>
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Arquivos Markdown (.md)</span>
            <input
              type="file"
              aria-label="Arquivos markdown"
              accept=".md,text/markdown"
              multiple
              onChange={(e) => setMdFiles(Array.from(e.target.files ?? []))}
              style={fieldStyle}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Anexos referenciados (imagens, PDFs, Excalidraw)</span>
            <input
              type="file"
              aria-label="Anexos"
              multiple
              onChange={(e) => setAttFiles(Array.from(e.target.files ?? []))}
              style={fieldStyle}
            />
          </label>

          {importReport && (
            <div
              role="status"
              style={{
                padding: "var(--space-2) var(--space-3)",
                background: "var(--panel-bg)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-md)",
                fontSize: "var(--text-xs)",
              }}
            >
              <div>
                <strong>Importação concluída:</strong> {importReport.created.length} nota(s) criada(s),{" "}
                {importReport.attachments.length} anexo(s).
              </div>
              {importReport.broken_links.length > 0 && (
                <div style={{ color: "var(--status-warning-fg)", marginTop: "4px" }}>
                  Links pendentes: {importReport.broken_links.map((b) => b.target).join(", ")}
                </div>
              )}
              {importReport.errors.length > 0 && (
                <div style={{ color: "var(--status-danger-fg)", marginTop: "4px" }}>
                  Erros: {importReport.errors.map((e) => `${e.file}: ${e.message}`).join(" | ")}
                </div>
              )}
            </div>
          )}

          <div className="dialog-actions">
            {onClose && (
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Fechar
              </button>
            )}
            <button type="button" className="btn btn-primary" disabled={busy} onClick={handleImport}>
              <Upload size={14} aria-hidden="true" />
              <span>Importar arquivos</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
