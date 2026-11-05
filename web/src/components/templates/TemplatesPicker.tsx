import { FileCode2, Sparkles } from "lucide-react";
import { useState } from "react";

import { NOTE_KINDS, type Frontmatter, type NoteKind } from "../../api/v1";

export interface ContractTemplateOptions {
  title?: string;
  area?: string;
  subarea?: string;
  tipo?: NoteKind;
  importance?: Importance;
  resumo?: string;
  tags?: string[];
  fontes?: string[];
  idCriacao?: number;
}

export interface GeneratedTemplate {
  id: string;
  name: string;
  description: string;
  frontmatter: Frontmatter;
  body: string;
}

export function defaultIdCriacao(date = new Date()): number {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return Number(`${yyyy}${mm}${dd}${hh}${min}`);
}

export const IMPORTANCES = ["CORE", "SUPPORT", "TEMP"] as const;
export type Importance = (typeof IMPORTANCES)[number];

/** CONTRATO § 6: nome do conceito em kebab-case, até 60 caracteres. */
export const MAX_CONCEPT_LENGTH = 60;

export function slugifyConcept(text: string): string {
  const full =
    text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "conceito";
  return full.slice(0, MAX_CONCEPT_LENGTH).replace(/-+$/g, "") || "conceito";
}

export function buildContractSlug(params: {
  title: string;
  area: string;
  subarea: string;
  importance?: Importance;
  dateIso?: string;
  version?: number;
}): string {
  const datePart = (params.dateIso ?? new Date().toISOString()).slice(0, 10);
  const area = (params.area || "TEC").toUpperCase();
  const subarea = (params.subarea || "IA").toUpperCase();
  const imp = params.importance ?? "CORE";
  const concept = slugifyConcept(params.title);
  const ver = String(params.version ?? 1).padStart(2, "0");
  return `${datePart}_${area}_${subarea}_${imp}_${concept}_v${ver}`;
}

/**
 * Gera o modelo oficial do CONTRATO § 6 (frontmatter + cabeçalho padronizado + seções).
 */
export function buildContractNoteTemplate(opts: ContractTemplateOptions = {}): GeneratedTemplate {
  const title = opts.title?.trim() || "Novo Conceito";
  const area = opts.area?.trim() || "TEC";
  const subarea = opts.subarea?.trim() || "IA";
  const tipo: NoteKind = opts.tipo ?? "permanente";
  const importance = opts.importance ?? (tipo === "rascunho" ? "TEMP" : "CORE");
  const tags = (opts.tags && opts.tags.length > 0 ? opts.tags : [subarea.toLowerCase()])
    .map((t) => t.replace(/^#/, ""))
    .slice(0, 5);
  const fontes = opts.fontes && opts.fontes.length > 0 ? opts.fontes : ["nota-manual"];
  const resumo = opts.resumo?.trim() || "Síntese objetiva do conceito e sua aplicação prática.";
  const id_criacao = opts.idCriacao ?? defaultIdCriacao();

  const body = [
    `> **Título:** ${title}`,
    `> **Tags:** ${tags.map((t) => `#${t}`).join(", ")}`,
    `> **Grande Área:** ${area}`,
    `> **Subárea:** ${subarea}`,
    `> **Tipo:** ${importance}`,
    `> **Resumo:** ${resumo}`,
    "",
    `## 🧠 [[${title}]]`,
    "",
    "### Teoria",
    "Descreva a ideia central com clareza e atomicidade.",
    "",
    "### Aplicações",
    "- ",
    "",
    "### Pontos Críticos",
    "- ",
    "",
    "### Conexões",
    "- ",
    "",
    "---",
    "",
    "## 📊 Resumo Executivo",
    "- **Conceito central:** ",
    "- **Componentes:** ",
    "- **Aplicação:** ",
    "- **Risco:** ",
    "- **Insight:** ",
    "",
    "## 🔗 Navegação do Conhecimento",
    "- **Relacionados:** ",
    "- **Dependências:** ",
    "- **Expansão:** ",
    "",
    "## 📚 Referências",
    "- **Original:** ",
    ...fontes.map((f) => `- **Complementares:** ${f}`),
  ].join("\n");

  return {
    id: `contrato-${tipo}`,
    name: `CONTRATO § 6 — Nota ${tipo}`,
    description: `Modelo canônico (${importance}) com frontmatter e cabeçalho completo.`,
    frontmatter: {
      id_criacao,
      tipo,
      fontes,
      tags,
    },
    body,
  };
}

export interface TemplatesPickerProps {
  defaultTitle?: string;
  defaultArea?: string;
  defaultSubarea?: string;
  onInsert: (template: GeneratedTemplate) => void;
}

export function TemplatesPicker({
  defaultTitle = "Novo Conceito",
  defaultArea = "TEC",
  defaultSubarea = "IA",
  onInsert,
}: TemplatesPickerProps) {
  const [selectedKind, setSelectedKind] = useState<NoteKind>("permanente");
  const [importance, setImportance] = useState<Importance>("CORE");
  const [resumo, setResumo] = useState("Síntese objetiva do conceito.");

  const preview = buildContractNoteTemplate({
    title: defaultTitle,
    area: defaultArea,
    subarea: defaultSubarea,
    tipo: selectedKind,
    importance,
    resumo,
  });

  return (
    <div
      aria-label="Modelos de nota"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-3)",
        padding: "var(--space-3)",
        background: "var(--panel-bg)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-md)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
          <FileCode2 size={16} aria-hidden="true" />
          <strong style={{ fontSize: "var(--text-sm)" }}>Modelo de Nota (CONTRATO § 6)</strong>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          style={{ padding: "4px 10px", fontSize: "var(--text-xs)" }}
          onClick={() => onInsert(preview)}
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>Inserir modelo</span>
        </button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 2fr", gap: "var(--space-2)" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
          <span>Tipo do modelo</span>
          <select
            aria-label="Tipo do modelo"
            value={selectedKind}
            onChange={(e) => setSelectedKind(e.target.value as NoteKind)}
            style={{
              padding: "6px 8px",
              background: "var(--input-bg)",
              color: "var(--foreground)",
              border: "1px solid var(--input-border)",
              borderRadius: "var(--radius-sm)",
              fontSize: "var(--text-xs)",
            }}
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
            style={{
              padding: "6px 8px",
              background: "var(--input-bg)",
              color: "var(--foreground)",
              border: "1px solid var(--input-border)",
              borderRadius: "var(--radius-sm)",
              fontSize: "var(--text-xs)",
            }}
          >
            {IMPORTANCES.map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--text-xs)" }}>
          <span>Resumo inicial</span>
          <input
            type="text"
            aria-label="Resumo inicial"
            value={resumo}
            onChange={(e) => setResumo(e.target.value)}
            style={{
              padding: "6px 8px",
              background: "var(--input-bg)",
              color: "var(--foreground)",
              border: "1px solid var(--input-border)",
              borderRadius: "var(--radius-sm)",
              fontSize: "var(--text-xs)",
            }}
          />
        </label>
      </div>

      <pre
        style={{
          margin: 0,
          padding: "var(--space-2)",
          background: "var(--input-bg)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-sm)",
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-xs)",
          color: "var(--muted-foreground)",
          maxHeight: "140px",
          overflow: "auto",
          whiteSpace: "pre-wrap",
        }}
      >
        {preview.body}
      </pre>
    </div>
  );
}

