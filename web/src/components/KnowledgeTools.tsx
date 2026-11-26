/**
 * Telas do conhecimento (ED-T03..T10) montadas na navegação do App (ED-T11). Cada ferramenta abre numa janela
 * (ou no próprio diálogo do componente). Os componentes continuam falando com a API v1; aqui só se liga o que
 * acontece depois (abrir uma nota, recarregar o editor, atualizar a árvore).
 */
import { useState, type ReactNode } from "react";

import type { ApiV1, ConflictError, Id, Note, NoteSummary, RenameResult } from "../api/v1";
import { AttachmentsView } from "./AttachmentsView";
import { DialogFrame } from "./Dialog";
import { GlobalGraph } from "./GlobalGraph";
import { QuickSwitcher } from "./QuickSwitcher";
import { RenameDialog } from "./RenameDialog";
import { TagsPanel } from "./TagsPanel";
import { BacklinksPanel } from "./backlinks";
import { DeliveriesView } from "./deliveries";
import { HealthView } from "./health";
import { HistoryPanel } from "./history";
import { NewNoteDialog } from "./new-note";
import { PropertiesPanel } from "./properties";
import { TrashView } from "./trash";

export type KnowledgeTool =
  | "history"
  | "backlinks"
  | "properties"
  | "new-note"
  | "deliveries"
  | "graph"
  | "tags"
  | "attachments"
  | "health"
  | "trash"
  | "quick-switcher"
  | "quick-switcher-second"
  | "rename";

/** Ferramentas que atuam sobre a nota aberta. */
export const NOTE_TOOLS: readonly KnowledgeTool[] = ["history", "backlinks", "properties", "rename"];
/** Ferramentas que precisam de uma biblioteca. */
export const LIBRARY_TOOLS: readonly KnowledgeTool[] = ["new-note", "deliveries", "graph", "tags", "attachments", "health", "trash", "quick-switcher", "quick-switcher-second"];

export const TOOL_TITLES: Record<KnowledgeTool, string> = {
  history: "Histórico da nota",
  backlinks: "Backlinks e menções",
  properties: "Propriedades da nota",
  "new-note": "Adicionar nota",
  deliveries: "Entregas do Vegapunk",
  graph: "Grafo global",
  tags: "Tags",
  attachments: "Anexos",
  health: "Saúde do conhecimento",
  trash: "Lixeira",
  "quick-switcher": "Quick Switcher",
  "quick-switcher-second": "Quick Switcher",
  rename: "Renomear e Mover",
};

export interface KnowledgeToolsProps {
  tool: KnowledgeTool;
  api: ApiV1;
  /** Nota aberta no editor (ferramentas de nota). */
  note: Note | null;
  /** Biblioteca de trabalho (ferramentas de biblioteca). */
  libraryId: Id | null;
  onClose: () => void;
  onOpenNote: (noteId: Id) => void;
  /** A nota aberta mudou por fora do editor (restaurar, propriedades, desfazer entrega…): recarregar. */
  onNoteChanged: (note: Note) => void;
  /** A nota aberta mudou de caminho (renomear/mover): reabrir no caminho novo. */
  onRelocated: (note: Note) => void;
  onPickSecond: (note: NoteSummary) => void;
  /** A árvore de arquivos mudou (nota criada, importada, renomeada ou movida). */
  onTreeChanged: () => void;
  onSelectTag?: (tag: string) => void;
  /** Título inicial do diálogo "Adicionar nota" (nome do link clicado). */
  newNoteTitle?: string;
  /** Biblioteca escolhida no menu da árvore (Lixeira de outra biblioteca); senão vale `libraryId`. */
  toolLibraryId?: Id | null;
}

function Frame({ tool, onClose, notice, children }: { tool: KnowledgeTool; onClose: () => void; notice: string | null; children: ReactNode }) {
  return (
    <DialogFrame title={TOOL_TITLES[tool]} onClose={onClose} wide>
      {notice && (
        <div className="field-error" role="alert">
          {notice}
        </div>
      )}
      {children}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Fechar
        </button>
      </div>
    </DialogFrame>
  );
}

const CONFLICT_NOTICE = "A nota mudou no servidor. Feche, deixe o editor recarregar e tente de novo.";

export function KnowledgeTools(props: KnowledgeToolsProps) {
  const { tool, api, note, onClose } = props;
  const libraryId = props.toolLibraryId ?? props.libraryId;
  const [notice, setNotice] = useState<string | null>(null);
  const onConflict = (_e: ConflictError) => setNotice(CONFLICT_NOTICE);
  const open = (id: Id) => {
    onClose();
    props.onOpenNote(id);
  };

  if (tool === "quick-switcher" || tool === "quick-switcher-second") {
    return (
      <QuickSwitcher
        api={api}
        libraryId={libraryId ?? undefined}
        onClose={onClose}
        onSelectNote={(n) => {
          onClose();
          if (tool === "quick-switcher-second") props.onPickSecond(n);
          else props.onOpenNote(n.id);
        }}
      />
    );
  }
  if (tool === "rename") {
    if (!note) return null;
    return (
      <RenameDialog
        noteId={note.id}
        api={api}
        onClose={onClose}
        onConflict={() => undefined}
        onRenamed={(r: RenameResult) => props.onRelocated(r.note)}
        onMoved={props.onRelocated}
      />
    );
  }
  if (tool === "new-note") {
    if (!libraryId) return null;
    return (
      <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <NewNoteDialog
          libraryId={libraryId}
          api={api}
          initialTitle={props.newNoteTitle}
          onClose={onClose}
          onCreated={(n) => {
            props.onTreeChanged();
            open(n.id);
          }}
          onImported={() => props.onTreeChanged()}
        />
      </div>
    );
  }

  const needsNote = NOTE_TOOLS.includes(tool);
  if (needsNote && !note) return null;
  if (!needsNote && !libraryId) return null;

  return (
    <Frame tool={tool} onClose={onClose} notice={notice}>
      {tool === "history" && note && (
        <HistoryPanel
          noteId={note.id}
          currentRevision={note.current_revision}
          api={api}
          onRestored={props.onNoteChanged}
          onUnarchived={props.onNoteChanged}
          onConflict={onConflict}
        />
      )}
      {tool === "backlinks" && note && <BacklinksPanel noteId={note.id} noteTitle={note.title} api={api} onOpenNote={open} onLinked={(n) => n.id === note.id && props.onNoteChanged(n)} />}
      {tool === "properties" && note && <PropertiesPanel noteId={note.id} api={api} onSaved={props.onNoteChanged} onConflict={onConflict} />}
      {tool === "deliveries" && libraryId && (
        <DeliveriesView
          libraryId={libraryId}
          api={api}
          onOpenNote={open}
          onUndone={(n) => {
            if (note && n.id === note.id) props.onNoteChanged(n);
          }}
        />
      )}
      {tool === "graph" && libraryId && <GlobalGraph api={api} initialLibraryId={libraryId} onOpenNote={open} />}
      {tool === "tags" && libraryId && <TagsPanel api={api} libraryId={libraryId} onOpenNote={open} onSelectTag={props.onSelectTag} />}
      {tool === "attachments" && libraryId && <AttachmentsView api={api} libraryId={libraryId} onOpenNote={open} />}
      {tool === "health" && libraryId && <HealthView api={api} initialLibraryId={libraryId} onOpenNote={open} />}
      {tool === "trash" && libraryId && <TrashView api={api} initialLibraryId={libraryId} onOpenNote={open} onRestored={props.onTreeChanged} />}
    </Frame>
  );
}
