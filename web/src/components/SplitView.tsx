import { Columns2, Eye, FileText, Square } from "lucide-react";
import { useState, type ReactNode } from "react";

export type SplitMode = "single" | "editor-preview" | "two-notes";

export interface SplitViewProps {
  primaryTitle: string;
  primaryEditor: ReactNode;
  primaryPreview: ReactNode;
  secondaryTitle?: string;
  secondaryContent?: ReactNode;
  /** Modo controlado: quando informado, o pai decide (ex.: comando da paleta, preferência no localStorage). */
  mode?: SplitMode;
  initialMode?: SplitMode;
  onModeChange?: (mode: SplitMode) => void;
}

export function SplitView({
  primaryTitle,
  primaryEditor,
  primaryPreview,
  secondaryTitle = "Segunda nota",
  secondaryContent,
  mode: modeProp,
  initialMode = "editor-preview",
  onModeChange,
}: SplitViewProps) {
  const [inner, setInner] = useState<SplitMode>(initialMode);
  const controlled = modeProp !== undefined;
  const mode = controlled ? modeProp : inner;

  const changeMode = (next: SplitMode) => {
    if (!controlled) setInner(next);
    onModeChange?.(next);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, flex: 1 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "var(--space-1-5) var(--space-3)",
          borderBottom: "1px solid var(--border)",
          background: "var(--panel-bg)",
          fontSize: "var(--text-xs)",
        }}
      >
        <span style={{ fontWeight: 600, color: "var(--foreground)" }}>{primaryTitle}</span>
        <div className="view-mode-selector" role="group" aria-label="Modo de divisão">
          <button
            type="button"
            className={`view-mode-btn ${mode === "single" ? "active" : ""}`}
            onClick={() => changeMode("single")}
          >
            <Square size={12} aria-hidden="true" /> Único
          </button>
          <button
            type="button"
            className={`view-mode-btn ${mode === "editor-preview" ? "active" : ""}`}
            onClick={() => changeMode("editor-preview")}
          >
            <Eye size={12} aria-hidden="true" /> Edição + Preview
          </button>
          <button
            type="button"
            className={`view-mode-btn ${mode === "two-notes" ? "active" : ""}`}
            onClick={() => changeMode("two-notes")}
          >
            <Columns2 size={12} aria-hidden="true" /> Duas notas
          </button>
        </div>
      </div>

      <div
        className={`editor-main ${mode !== "single" ? "split" : ""}`}
        style={{
          display: "grid",
          gridTemplateColumns: mode === "single" ? "1fr" : "1fr 1fr",
          flex: 1,
          minHeight: 0,
        }}
      >
        <div style={{ overflow: "auto", minWidth: 0 }}>{primaryEditor}</div>

        {mode === "editor-preview" && (
          <div style={{ overflow: "auto", minWidth: 0, borderLeft: "1px solid var(--border)" }}>
            {primaryPreview}
          </div>
        )}

        {mode === "two-notes" && (
          <div
            style={{
              overflow: "auto",
              minWidth: 0,
              borderLeft: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div
              style={{
                padding: "var(--space-1) var(--space-3)",
                borderBottom: "1px solid var(--border)",
                background: "var(--panel-bg)",
                fontSize: "var(--text-xs)",
                display: "flex",
                alignItems: "center",
                gap: "var(--space-1-5)",
                color: "var(--muted-foreground)",
              }}
            >
              <FileText size={12} aria-hidden="true" />
              <span>{secondaryTitle}</span>
            </div>
            <div style={{ flex: 1, overflow: "auto" }}>
              {secondaryContent ?? (
                <p style={{ padding: "var(--space-4)", color: "var(--muted-foreground)", fontSize: "var(--text-sm)" }}>
                  Selecione uma segunda nota para comparar lado a lado.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
