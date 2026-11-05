/**
 * Área de uma nota markdown ligada ao banco (API v1): `useSave` + `SaveBar` + `MarkdownEditor`, com a divisão do
 * `SplitView` (editor + leitura, ou duas notas). É a integração do ED-T11: o editor continua o mesmo, mas quem grava é
 * a fila do `useSave` (revisões, If-Match, conflito), não o `PUT /api/files`.
 *
 * - Um só Ctrl+S: as `SaveBar` daqui usam `shortcut={false}`; o atalho global do App chama `save.save()` da primária.
 * - A lista de rascunhos não gravados é global; só a `SaveBar` primária a mostra.
 * - "Recuperar rascunho" devolve o texto ao editor (o `contentVersion` do hook não muda, então o `revision` ganha um
 *   contador local para o CodeMirror recarregar).
 */
import { useEffect, useMemo, useState } from "react";

import type { ApiV1, Note } from "../api/v1";
import { useSave, type UseSaveResult } from "../hooks/useSave";
import { createV1LinkResolver } from "../lib/wikilinks";
import { baseName } from "../lib/paths";
import type { LibraryEntry, OpenDocument, SaveState } from "../types";
import { MarkdownEditor } from "./MarkdownEditor";
import { MarkdownPreview } from "./MarkdownPreview";
import { SaveBar } from "./SaveBar";
import { SplitView, type SplitMode } from "./SplitView";

export const SPLIT_MODE_KEY = "biblo.split.mode";
const SPLIT_MODES: readonly SplitMode[] = ["single", "editor-preview", "two-notes"];

/** Preferência da divisão (localStorage). Padrão: uma nota só. */
export function readSplitMode(storage: Pick<Storage, "getItem"> | null = safeStorage()): SplitMode {
  try {
    const v = storage?.getItem(SPLIT_MODE_KEY);
    return SPLIT_MODES.includes(v as SplitMode) ? (v as SplitMode) : "single";
  } catch {
    return "single";
  }
}

export function writeSplitMode(mode: SplitMode, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try {
    storage?.setItem(SPLIT_MODE_KEY, mode);
  } catch {
    /* sem armazenamento: vale só nesta sessão */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function saveStateOf(status: UseSaveResult["status"]): SaveState {
  switch (status) {
    case "alterado":
      return "dirty";
    case "salvando":
      return "saving";
    case "conflito":
      return "conflict";
    case "erro":
      return "error";
    default:
      return "saved";
  }
}

export interface NoteWorkspaceProps {
  noteId: string;
  /** Caminho de arquivo da nota (abas e breadcrumb). */
  path: string;
  api: ApiV1;
  entries: LibraryEntry[];
  theme: "dark" | "light";
  jumpTo?: { line: number; nonce: number } | null;
  /** Seção de `[[nota#Seção]]` a mostrar ao abrir a nota. */
  jumpSection?: { section: string; nonce: number } | null;
  splitMode: SplitMode;
  onSplitModeChange: (mode: SplitMode) => void;
  /** Segunda nota do modo "duas notas". */
  secondNoteId?: string | null;
  onPickSecond?: () => void;
  onOpenLink: (target: string, section?: string | null) => void;
  onOpenPath: (path: string) => void;
  onCreateFromLink?: (name: string) => void;
  /** O App guarda a `UseSaveResult` da primária (Ctrl+S, flush ao sair, reload depois de mudanças externas). */
  registerSave?: (save: UseSaveResult | null) => void;
  /** Nota carregada ou regravada (o App usa para a biblioteca atual e as propriedades). */
  onNote?: (note: Note | null) => void;
  onState?: (state: SaveState) => void;
}

function toDoc(path: string, save: UseSaveResult, recoverNonce: number): OpenDocument {
  return {
    path,
    name: baseName(path),
    kind: "markdown",
    content: save.body,
    savedContent: save.note?.body ?? "",
    etag: "",
    state: saveStateOf(save.status),
    revision: save.contentVersion + recoverNonce,
  };
}

export function NoteWorkspace(props: NoteWorkspaceProps) {
  const { noteId, path, api, entries, theme, splitMode, registerSave, onNote, onState } = props;
  const [recoverNonce, setRecoverNonce] = useState(0);
  const save = useSave(noteId, { api });

  useEffect(() => registerSave?.(save)); // a cada render: o App sempre vê o `useSave` mais recente
  useEffect(() => () => registerSave?.(null), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onNote?.(save.note), [save.note]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onState?.(saveStateOf(save.status)), [save.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const libraryId = save.note?.library_id;
  const doc = useMemo(() => toDoc(path, save, recoverNonce), [path, save.body, save.note, save.status, save.contentVersion, recoverNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolver = useMemo(() => (libraryId ? createV1LinkResolver(api, libraryId) : null), [api, libraryId]);

  const editor = save.note ? (
    <MarkdownEditor
      key={noteId}
      doc={doc}
      entries={entries}
      theme={theme}
      jumpTo={props.jumpTo}
      jumpSection={props.jumpSection}
      onChange={(_p, content) => save.setBody(content)}
      onOpenLink={(t, sec) => props.onOpenLink(t, sec)}
      onOpenPath={props.onOpenPath}
      apiV1={api}
      libraryId={libraryId}
      noteKey={noteId}
      onCreateFromLink={props.onCreateFromLink}
    />
  ) : (
    <div className="workspace-empty" role="status">
      {save.status === "erro" ? (save.error ?? "Não foi possível abrir a nota.") : "Carregando a nota…"}
    </div>
  );

  const preview = (
    <MarkdownPreview
      source={save.body}
      library={path.split("/")[0] ?? ""}
      theme={theme}
      resolver={resolver}
      onOpenLink={(t, sec) => props.onOpenLink(t, sec)}
      onCreateFromLink={props.onCreateFromLink}
    />
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, height: "100%" }}>
      <SaveBar
        save={save}
        shortcut={false}
        onRecoverDraft={(item) => {
          save.change(item.patch);
          setRecoverNonce((n) => n + 1);
        }}
      />
      <SplitView
        primaryTitle={save.note?.title ?? baseName(path)}
        primaryEditor={editor}
        primaryPreview={preview}
        mode={splitMode}
        onModeChange={props.onSplitModeChange}
        secondaryTitle={props.secondNoteId ? undefined : "Segunda nota"}
        secondaryContent={
          props.secondNoteId ? (
            <SecondNote key={props.secondNoteId} noteId={props.secondNoteId} api={api} entries={entries} theme={theme} onOpenLink={props.onOpenLink} onCreateFromLink={props.onCreateFromLink} onOpenPath={props.onOpenPath} onPick={props.onPickSecond} />
          ) : (
            props.onPickSecond && (
              <div style={{ padding: "var(--space-4)" }}>
                <button type="button" className="btn btn-secondary" onClick={props.onPickSecond}>
                  Escolher a segunda nota
                </button>
              </div>
            )
          )
        }
      />
    </div>
  );
}

function SecondNote(props: {
  noteId: string;
  api: ApiV1;
  entries: LibraryEntry[];
  theme: "dark" | "light";
  onOpenLink: (target: string, section?: string | null) => void;
  onOpenPath: (path: string) => void;
  onCreateFromLink?: (name: string) => void;
  onPick?: () => void;
}) {
  const { api, noteId } = props;
  const save = useSave(noteId, { api });
  const [recoverNonce, setRecoverNonce] = useState(0);
  const path = save.note ? `${[save.note.folder_path, save.note.slug].filter(Boolean).join("/")}.md` : noteId;
  const doc = useMemo(() => toDoc(path, save, recoverNonce), [path, save.body, save.note, save.status, save.contentVersion, recoverNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!save.note) {
    return (
      <div className="workspace-empty" role="status">
        {save.status === "erro" ? (save.error ?? "Não foi possível abrir a nota.") : "Carregando a nota…"}
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <SaveBar save={save} shortcut={false} showPending={false} onRecoverDraft={(i) => { save.change(i.patch); setRecoverNonce((n) => n + 1); }} />
      {props.onPick && (
        <button type="button" className="btn btn-ghost" onClick={props.onPick}>
          Trocar a segunda nota
        </button>
      )}
      <MarkdownEditor
        key={noteId}
        doc={doc}
        entries={props.entries}
        theme={props.theme}
        onChange={(_p, content) => save.setBody(content)}
        onOpenLink={(t, sec) => props.onOpenLink(t, sec)}
        onOpenPath={props.onOpenPath}
        apiV1={api}
        libraryId={save.note.library_id}
        noteKey={noteId}
        onCreateFromLink={props.onCreateFromLink}
      />
    </div>
  );
}
