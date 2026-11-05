import { Check, Save, ShieldAlert, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ConflictError,
  createApiV1,
  NOTE_KINDS,
  TAXONOMY,
  ValidationError,
  type ApiV1,
  type Frontmatter,
  type Id,
  type Note,
  type Taxonomy,
} from "../../api/v1";
import { defaultIdCriacao } from "../templates/TemplatesPicker";

export interface PropertiesPanelProps {
  noteId: Id;
  /** Instância da API v1 (injetável para testes). */
  api?: ApiV1;
  /** Chamado após salvar as propriedades com sucesso. */
  onSaved?: (note: Note) => void;
  /** Chamado quando houver conflito 409. */
  onConflict?: (error: ConflictError) => void;
}

const MAX_TAGS = 5;
/** Campos que têm input próprio no painel; qualquer outro erro 422 vai para o alerta geral. */
const VISIBLE_FIELDS = new Set(["title", "area", "subarea", "frontmatter.tipo", "frontmatter.id_criacao", "frontmatter.tags", "frontmatter.fontes"]);

function listFromUnknown(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === "string" && val.trim()) {
    return val
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function PropertiesPanel({ noteId, api: apiProp, onSaved, onConflict }: PropertiesPanelProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [taxonomy, setTaxonomy] = useState<Taxonomy>(TAXONOMY);
  const [note, setNote] = useState<Note | null>(null);
  const [title, setTitle] = useState("");
  const [area, setArea] = useState<string>("");
  const [subarea, setSubarea] = useState<string>("");
  const [tipo, setTipo] = useState<string>("permanente");
  const [idCriacao, setIdCriacao] = useState<string>("");
  const [tagsText, setTagsText] = useState<string>("");
  const [fontesText, setFontesText] = useState<string>("");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [generalError, setGeneralError] = useState<string | null>(null);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setGeneralError(null);
      setFieldErrors({});
      try {
        const [noteData, taxData] = await Promise.all([
          api.notes.get(noteId, { signal }),
          api.taxonomy.get({ signal }).catch(() => TAXONOMY),
        ]);
        setTaxonomy(taxData);
        setNote(noteData);
        setTitle(noteData.title);
        setArea(noteData.area ?? "");
        setSubarea(noteData.subarea ?? "");
        setTipo(String(noteData.frontmatter.tipo ?? "permanente"));
        setIdCriacao(String(noteData.frontmatter.id_criacao ?? ""));
        setTagsText(listFromUnknown(noteData.frontmatter.tags ?? noteData.tags).join(", "));
        setFontesText(listFromUnknown(noteData.frontmatter.fontes).join("\n"));
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setGeneralError(err instanceof Error ? err.message : "Não foi possível carregar as propriedades.");
      } finally {
        setLoading(false);
      }
    },
    [api, noteId],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    loadData(ctrl.signal);
    return () => ctrl.abort();
  }, [loadData]);

  const currentAreaObj = useMemo(
    () => taxonomy.areas.find((a) => a.code === area) ?? null,
    [taxonomy, area],
  );

  const archived = note?.status === "arquivada";

  const availableSubareas = useMemo(() => currentAreaObj?.subareas ?? [], [currentAreaObj]);

  const handleAreaChange = (newArea: string) => {
    setArea(newArea);
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.area;
      delete next.subarea;
      return next;
    });
    const nextAreaObj = taxonomy.areas.find((a) => a.code === newArea);
    if (!nextAreaObj) {
      setSubarea("");
    } else if (!nextAreaObj.subareas.some((s) => s.code === subarea)) {
      setSubarea(nextAreaObj.subareas[0]?.code ?? "");
    }
  };

  const handleSave = async () => {
    if (!note || note.status === "arquivada") return;
    setSaving(true);
    setSavedNotice(false);
    setGeneralError(null);
    setFieldErrors({});

    const tags = tagsText
      .split(",")
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    const idText = idCriacao.trim();
    const localErrors: Record<string, string> = {};
    if (idText && !/^\d{12}$/.test(idText)) {
      localErrors["frontmatter.id_criacao"] = "O ID de criação deve ter 12 dígitos (AAAAMMDDHHMM).";
    }
    if (tags.length > MAX_TAGS) {
      localErrors["frontmatter.tags"] = `Use no máximo ${MAX_TAGS} tags (CONTRATO § 6).`;
    }
    if (Object.keys(localErrors).length > 0) {
      setFieldErrors(localErrors);
      setSaving(false);
      return;
    }

    const nextFrontmatter: Frontmatter = {
      ...note.frontmatter,
      id_criacao: idText ? Number(idText) : (note.frontmatter.id_criacao ?? defaultIdCriacao()),
      tipo,
      tags,
      fontes: fontesText
        .split(/[\n,]/)
        .map((f) => f.trim())
        .filter(Boolean),
    };

    try {
      const updated = await api.notes.update(
        note.id,
        {
          title: title.trim() || note.title,
          area: area || null,
          subarea: subarea || null,
          frontmatter: nextFrontmatter,
        },
        note.current_revision,
        { type: "manual", message: "Propriedades atualizadas" },
      );
      setNote(updated);
      setSavedNotice(true);
      onSaved?.(updated);
    } catch (err) {
      if (err instanceof ValidationError) {
        const map: Record<string, string> = {};
        const orphans: string[] = [];
        for (const f of err.fields) {
          if (VISIBLE_FIELDS.has(f.field)) map[f.field] = f.message;
          else orphans.push(f.field ? `${f.field}: ${f.message}` : f.message);
        }
        setFieldErrors(map);
        if (orphans.length > 0 || Object.keys(map).length === 0) {
          setGeneralError(orphans.join("; ") || err.message);
        }
      } else if (err instanceof ConflictError) {
        onConflict?.(err);
        setGeneralError(err.message);
      } else {
        setGeneralError(err instanceof Error ? err.message : "Erro ao salvar propriedades.");
      }
    } finally {
      setSaving(false);
    }
  };

  const fieldStyle = {
    width: "100%",
    padding: "6px 8px",
    background: "var(--input-bg)",
    color: "var(--foreground)",
    border: "1px solid var(--input-border)",
    borderRadius: "var(--radius-sm)",
    fontSize: "var(--text-xs)",
    fontFamily: "var(--font-sans)",
  } as const;

  const errorText = (field: string) =>
    fieldErrors[field] ? (
      <span role="alert" style={{ color: "var(--status-danger-fg)", fontSize: "var(--text-xs)" }}>
        {fieldErrors[field]}
      </span>
    ) : null;

  return (
    <aside
      aria-label="Propriedades da nota"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-3)",
        padding: "var(--space-3)",
        background: "var(--panel-bg)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-lg)",
        fontSize: "var(--text-sm)",
      }}
    >
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
        <h3
          style={{
            margin: 0,
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--space-1-5)",
            fontSize: "var(--text-xs)",
            textTransform: "uppercase",
            letterSpacing: "0.05em",
            color: "var(--muted-foreground)",
          }}
        >
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>Propriedades (CONTRATO)</span>
        </h3>
        {savedNotice && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              fontSize: "var(--text-xs)",
              color: "var(--status-success-fg)",
            }}
          >
            <Check size={12} aria-hidden="true" />
            <span>Salvo</span>
          </span>
        )}
      </header>

      {generalError && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-2)",
            padding: "var(--space-2)",
            borderRadius: "var(--radius-sm)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger-fg)",
            fontSize: "var(--text-xs)",
          }}
        >
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{generalError}</span>
        </div>
      )}

      {loading ? (
        <p style={{ margin: 0, color: "var(--muted-foreground)", fontSize: "var(--text-xs)" }}>
          Carregando propriedades…
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          {archived && (
            <p role="status" style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--muted-foreground)" }}>
              Nota arquivada: desarquive para editar as propriedades.
            </p>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Título</span>
            <input
              type="text"
              aria-label="Título"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={archived}
              style={fieldStyle}
            />
            {errorText("title")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Grande Área</span>
            <select
              aria-label="Grande Área"
              disabled={archived}
              value={area}
              onChange={(e) => handleAreaChange(e.target.value)}
              style={fieldStyle}
            >
              <option value="">Selecione a área…</option>
              {taxonomy.areas.map((a) => (
                <option key={a.code} value={a.code}>
                  {a.code} — {a.name}
                </option>
              ))}
            </select>
            {errorText("area")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Subárea</span>
            <select
              aria-label="Subárea"
              disabled={archived}
              value={subarea}
              onChange={(e) => {
                setSubarea(e.target.value);
                setFieldErrors((prev) => {
                  const next = { ...prev };
                  delete next.subarea;
                  return next;
                });
              }}
              style={fieldStyle}
            >
              <option value="">Selecione a subárea…</option>
              {availableSubareas.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.code} — {s.name}
                </option>
              ))}
            </select>
            {errorText("subarea")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Tipo (frontmatter)</span>
            <select
              aria-label="Tipo da nota"
              disabled={archived}
              value={tipo}
              onChange={(e) => setTipo(e.target.value)}
              style={fieldStyle}
            >
              {NOTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            {errorText("frontmatter.tipo")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>ID de criação (AAAAMMDDHHMM)</span>
            <input
              type="text"
              aria-label="ID de criação"
              disabled={archived}
              value={idCriacao}
              onChange={(e) => setIdCriacao(e.target.value)}
              style={{ ...fieldStyle, fontFamily: "var(--font-mono)" }}
            />
            {errorText("frontmatter.id_criacao")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Tags (separadas por vírgula)</span>
            <input
              type="text"
              aria-label="Tags"
              disabled={archived}
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder="ia, rag, vetores"
              style={fieldStyle}
            />
            {errorText("frontmatter.tags")}
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
            <span>Fontes (uma por linha)</span>
            <textarea
              aria-label="Fontes"
              disabled={archived}
              rows={2}
              value={fontesText}
              onChange={(e) => setFontesText(e.target.value)}
              style={{ ...fieldStyle, resize: "vertical" }}
            />
            {errorText("frontmatter.fontes")}
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", paddingTop: "var(--space-1)" }}>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%", fontSize: "var(--text-xs)" }}
              disabled={saving || archived}
              onClick={handleSave}
            >
              <Save size={13} aria-hidden="true" />
              <span>Salvar propriedades</span>
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

