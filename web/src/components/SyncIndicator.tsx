import type { SaveStatus } from "../hooks/useSave";
import type { IndexStatus, SaveState } from "../types";

interface SyncIndicatorProps {
  index: IndexStatus | null;
  saveState: SaveState | null;
  /** Estado do salvamento da nota pela API v1 (`useSave`); quando presente, substitui o `saveState` legado. */
  noteStatus?: SaveStatus | null;
  autosave?: boolean;
}

type Described = { tone: string; text: string; title: string };

/** Estado do salvamento da nota (API v1, § 3.3): salvo, autosalvo, alterado, salvando, conflito, erro. */
export function describeSaveStatus(status: SaveStatus, autosave: boolean): Described {
  switch (status) {
    case "salvo":
      return { tone: "", text: "Salvo", title: "Todas as alterações estão gravadas." };
    case "autosalvo":
      return { tone: "", text: "Autosalvo", title: "Gravado pelo autosave. Salvar (Ctrl+S) cria uma revisão manual." };
    case "alterado":
      return {
        tone: "syncing",
        text: "Alterado",
        title: autosave ? "Alterações não gravadas: o autosave grava após 5 s sem editar." : "Alterações não gravadas: autosave desligado, use Salvar (Ctrl+S).",
      };
    case "salvando":
      return { tone: "syncing", text: "Salvando…", title: "Gravando uma revisão." };
    case "conflito":
      return { tone: "error", text: "Conflito de versões", title: "A nota mudou em outro lugar. O autosave está pausado até você escolher." };
    case "erro":
      return { tone: "error", text: "Falha ao salvar", title: "A última gravação falhou. As alterações continuam no editor." };
    default:
      return { tone: "offline", text: "Carregando…", title: "" };
  }
}

/** Estado real do disco e do índice: nunca mostra "sincronizado" quando não está. */
export function describeSync(
  index: IndexStatus | null,
  saveState: SaveState | null,
  noteStatus?: SaveStatus | null,
  autosave = true,
): Described {
  // A nota salva (ou ainda carregando) deixa o índice falar; qualquer outro estado da nota tem prioridade.
  if (noteStatus && noteStatus !== "salvo" && noteStatus !== "carregando") return describeSaveStatus(noteStatus, autosave);
  if (noteStatus) saveState = null;
  if (saveState === "conflict") return { tone: "error", text: "Conflito com o disco", title: "O arquivo mudou fora do Biblo." };
  if (saveState === "error") return { tone: "error", text: "Falha ao gravar", title: "A última gravação em disco falhou." };
  if (saveState === "saving" || saveState === "dirty") return { tone: "syncing", text: "Salvando…", title: "Autosave a cada 1,5 s." };
  if (!index) return { tone: "offline", text: "Conectando…", title: "" };
  if (!index.db_connected || index.status === "offline") {
    return { tone: "offline", text: "Índice offline", title: index.last_error ?? "Banco indisponível: edição funciona, busca e chat não." };
  }
  if (index.status === "indexing" || index.status === "starting" || (index.pending ?? 0) > 0) {
    return { tone: "syncing", text: "Indexando…", title: `${index.pending ?? 0} alteração(ões) na fila` };
  }
  const docs = `${index.total_documents ?? 0} docs`;
  if (index.embeddings_error || (index.chunks_without_embedding ?? 0) > 0) {
    return {
      tone: "syncing",
      text: `Sincronizado · ${docs} · só texto`,
      title: `Busca semântica pendente: ${index.embeddings_error ?? `${index.chunks_without_embedding} trechos sem vetor`}`,
    };
  }
  return { tone: "", text: `Sincronizado · ${docs}`, title: `Watcher: ${index.watcher_mode} · ${index.embedding_model}` };
}

export function SyncIndicator({ index, saveState, noteStatus, autosave }: SyncIndicatorProps) {
  const { tone, text, title } = describeSync(index, saveState, noteStatus, autosave);
  return (
    <div className={`sync-indicator ${tone}`} role="status" aria-live="polite" title={title}>
      <span className="sync-dot" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

/** Indicador só do salvamento da nota (usado na `SaveBar`). */
export function SaveStatusIndicator({ status, autosave }: { status: SaveStatus; autosave: boolean }) {
  const { tone, text, title } = describeSaveStatus(status, autosave);
  return (
    <div className={`sync-indicator ${tone}`} role="status" aria-live="polite" title={title}>
      <span className="sync-dot" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}
