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
  type Library,
  type Note,
  type NoteKind,
  type Taxonomy,
} from "../../api/v1";
import { parsePastedMarkdown } from "./parseMarkdown";
import {
  buildContractNoteTemplate,
  buildContractSlug,
  defaultIdCriacao,
  IMPORTANCES,
  type Importance,
} from "../templates/TemplatesPicker";

/** CONTRATO § 3 / decisão K3: `knowledge/<AREA>_<Nome>/<SUBAREA>_<Nome>`. */
const CONTRACT_FOLDER_RE = /^knowledge\/([A-Z]+)_[^/]+\/([A-Z]+)_[^/]+$/;

function contractCodes(path: string): { area: string; subarea: string } | null {
  const m = CONTRACT_FOLDER_RE.exec(path);
  return m ? { area: m[1], subarea: m[2] } : null;
}

/** Campos com input próprio no diálogo; os demais erros 422 vão para o alerta. */
const VISIBLE_FIELDS = new Set(["title", "area", "subarea"]);

export type NewNoteTab = "new" | "paste" | "import";

export interface NewNoteDialogProps {
  libraryId: Id;
  defaultFolderId?: Id | null;
  initialTab?: NewNoteTab;
  /** Título já preenchido (nome de um `[[link]]` para nota inexistente). */
  initialTitle?: string;
  api?: ApiV1;
  onCreated?: (note: Note) => void;
  onImported?: (report: ImportReport) => void;
  onClose?: () => void;
}

export function NewNoteDialog({
  libraryId,
  defaultFolderId = null,
  initialTab = "new",
  initialTitle = "",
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
  const [title, setTitle] = useState(initialTitle);
  const [area, setArea] = useState("TEC");
  const [subarea, setSubarea] = useState("IA");
  const [tipo, setTipo] = useState<NoteKind>("permanente");
  const [importance, setImportance] = useState<Importance>("CORE");
  const [library, setLibrary] = useState<Library | null>(null);
  const [loaded, setLoaded] = useState(false);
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
    setLoaded(false);
    Promise.all([
      api.folders.list(libraryId, { signal: ctrl.signal }).catch(() => [] as Folder[]),
      api.taxonomy.get({ signal: ctrl.signal }).catch(() => TAXONOMY),
      api.libraries.get(libraryId, { signal: ctrl.signal }).catch(() => null),
    ]).then(([flds, tax, lib]) => {
      if (ctrl.signal.aborted) return;
      setFolders(flds);
      setTaxonomy(tax);
      setLibrary(lib);
      const def = defaultFolderId ? flds.find((f) => f.id === defaultFolderId) : undefined;
      const codes = def ? contractCodes(def.path) : null;
      if (codes && (lib?.validate_contract ?? true)) {
        setArea(codes.area);
        setSubarea(codes.subarea);
      }
      setLoaded(true);
    });
    return () => ctrl.abort();
    // defaultFolderId só vale para a abertura do diálogo
  }, [api, libraryId]);

  // Sem resposta da biblioteca, assume o caso mais restritivo (CONTRATO).
  const contract = library?.validate_contract ?? true;

  const folderOptions = useMemo(() => {
    if (!contract) return folders;
    return folders.filter((f) => {
      const c = contractCodes(f.path);
      if (!c) return false;
      return tab === "import" || (c.area === area && c.subarea === subarea);
    });
  }, [contract, folders, tab, area, subarea]);

  useEffect(() => {
    if (!loaded || !contract) return;
    if (!folderOptions.some((f) => f.id === folderId)) setFolderId(folderOptions[0]?.id ?? null);
  }, [loaded, contract, folderOptions, folderId]);

  const folderProblem = (): string | null => {
    if (contract && !folderId) {
      return tab === "import"
        ? "Escolha uma pasta do CONTRATO (knowledge/ÁREA/SUBÁREA); a área e a subárea das notas importadas vêm dela."
        : `Não há pasta do CONTRATO (knowledge/${area}_…/${subarea}_…) para esta área e subárea. Crie a pasta antes ou mude a área/subárea.`;
    }
    return null;
  };

  const reportValidation = (err: ValidationError) => {
    const map: Record<string, string> = {};
    const orphans: string[] = [];
    for (const f of err.fields) {
      if (VISIBLE_FIELDS.has(f.field)) map[f.field] = f.message;
      else orphans.push(f.field ? `${f.field}: ${f.message}` : f.message);
    }
    setFieldErrors(map);
    if (orphans.length > 0 || Object.keys(map).length === 0) setError(orphans.join("; ") || err.message);
  };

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
    setError(null);
    setFieldErrors({});
    const problem = folderProblem();
    if (problem) {
      setError(problem);
      return;
    }
    if (tab === "paste" && !pastedMarkdown.trim()) {
      setError("Cole o markdown da nota antes de criar.");
      return;
    }
    setBusy(true);

    try {
      let body = "";
      let frontmatter: Record<string, unknown> = {
        id_criacao: defaultIdCriacao(),
        tipo,
        fontes: ["nota-manual"],
        tags: [subarea.toLowerCase()],
      };
      let cleanTitle = title.trim();

      if (tab === "paste") {
        const parsed = parsePastedMarkdown(pastedMarkdown);
        body = parsed.body;
        frontmatter = { ...frontmatter, ...parsed.frontmatter };
        cleanTitle = cleanTitle || parsed.title || "";
      }
      cleanTitle = cleanTitle || "Nova Nota";
      const slug = buildContractSlug({ title: cleanTitle, area, subarea, importance });

      if (tab === "new" && useTemplate) {
        const tpl = buildContractNoteTemplate({ title: cleanTitle, area, subarea, tipo, importance });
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
        reportValidation(err);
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
    const problem = folderProblem();
    if (problem) {
      setError(problem);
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
      if (err instanceof ValidationError) reportValidation(err);
      else setError(err instanceof Error ? err.message : "Falha na importação de arquivos.");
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
          {!contract && <option value="">/ (Raiz da biblioteca)</option>}
          {folderOptions.map((f) => (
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

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: "var(--space-2)" }}>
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

            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
              <span>Importância</span>
              <select
                aria-label="Importância"
                value={importance}
                onChange={(e) => setImportance(e.target.value as Importance)}
                style={fieldStyle}
              >
                {IMPORTANCES.map((i) => (
                  <option key={i} value={i}>
                    {i}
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
            <button type="button" className="btn btn-primary" disabled={busy || !loaded} onClick={handleCreateOrPaste}>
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
            <button type="button" className="btn btn-primary" disabled={busy || !loaded} onClick={handleImport}>
              <Upload size={14} aria-hidden="true" />
              <span>Importar arquivos</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
