import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  BookOpen,
  Bold,
  Code,
  Columns2,
  FileCode2,
  Heading2,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListChecks,
  ListTree,
  Network,
  PencilLine,
  Table,
  Workflow,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api/client";
import type { ApiV1 } from "../api/v1";
import { livePreview, markdownSyntax, type HandlersRef } from "../lib/livePreview";
import { editingKeymap, pasteHandler, wikilinkCompletionSource, type PasteHandlers } from "../lib/livePreview/commands";
import { extractOutline, toggleTask } from "../lib/markdown";
import { insideLibrary, libraryOf, stripExtension } from "../lib/paths";
import { followWikilink } from "../lib/livePreview/widgets";
import { createV1LinkResolver, parseWikilink, WIKILINK_RE as WIKILINK_FULL_RE, type WikilinkParts } from "../lib/wikilinks";
import type { LinksInfo, LocalGraphData, OpenDocument, LibraryEntry } from "../types";
import { Breadcrumb } from "./Breadcrumb";
import { LocalGraphView } from "./LocalGraphView";
import { MarkdownPreview } from "./MarkdownPreview";

/** Modos do Obsidian (§ 3.0): live preview (padrão), fonte e leitura; "dividido" é edição + leitura lado a lado. */
export type EditorMode = "live" | "source" | "split" | "reading";
type EditingMode = Exclude<EditorMode, "reading">;
const MODES: readonly EditorMode[] = ["live", "source", "split", "reading"];
/** Último modo usado (padrão para notas ainda sem escolha). */
const MODE_KEY = "biblo.editor.mode";
/** Modo lembrado por nota. */
export const modeStorageKey = (noteKey: string) => `${MODE_KEY}:${noteKey}`;

/** Valores antigos (edit/preview) continuam válidos. */
function parseMode(raw: string | null): EditorMode | null {
  if (raw === "edit") return "live";
  if (raw === "preview") return "reading";
  return MODES.includes(raw as EditorMode) ? (raw as EditorMode) : null;
}

function loadMode(noteKey: string): EditorMode {
  try {
    return parseMode(localStorage.getItem(modeStorageKey(noteKey))) ?? "live";
  } catch {
    return "live";
  }
}

interface MarkdownEditorProps {
  doc: OpenDocument;
  entries: LibraryEntry[];
  theme: "dark" | "light";
  jumpTo?: { line: number; nonce: number } | null;
  /** Rola até o cabeçalho cujo slug bate com `section` (de `[[nota#seção]]`); `nonce` refaz o salto. */
  jumpSection?: { section: string; nonce: number } | null;
  onChange: (path: string, content: string) => void;
  /** `section` vem de `[[nota#seção]]`. */
  onOpenLink: (target: string, section?: string | null) => void;
  onOpenPath: (path: string) => void;
  /** Cliente v1 e biblioteca da nota: autocomplete de `[[`, links quebrados, embeds e transclusão. */
  apiV1?: ApiV1;
  libraryId?: string;
  /** Chave para lembrar o modo por nota (id da nota no v1). Padrão: o caminho do documento. */
  noteKey?: string;
  /** Link para nota inexistente (CA1). A criação é ligada no ED-T06/T11. */
  onCreateFromLink?: (name: string) => void;
  /** Imagem colada; devolve o markdown a inserir. Sem ela, usa o upload do cliente de arquivos. */
  onPasteImage?: PasteHandlers["onPasteImage"];
}

const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: "700", fontSize: "1.35em", color: "var(--foreground)" },
  { tag: tags.heading2, fontWeight: "700", fontSize: "1.2em", color: "var(--foreground)" },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontWeight: "600", color: "var(--foreground)" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--accent-wikilink-fg)" },
  { tag: tags.monospace, color: "var(--accent-canvas-fg)" },
  { tag: tags.quote, color: "var(--muted-foreground)", fontStyle: "italic" },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], color: "var(--muted)" },
  { tag: tags.list, color: "var(--accent-primary-fg)" },
]);

const WIKILINK_RE = /\[\[([^[\]\n|#]+)(?:#[^[\]\n|]*)?(?:\|[^[\]\n]*)?\]\]/g;

const wikilinkDecorator = new MatchDecorator({
  regexp: WIKILINK_RE,
  decoration: () => Decoration.mark({ class: "cm-wikilink" }),
});

const wikilinkHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = wikilinkDecorator.createDeco(view);
    }
    update(update: ViewUpdate) {
      this.decorations = wikilinkDecorator.updateDeco(update, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);

function wikilinkAt(view: EditorView, pos: number): WikilinkParts | null {
  const line = view.state.doc.lineAt(pos);
  for (const m of line.text.matchAll(WIKILINK_FULL_RE)) {
    const from = line.from + m.index!;
    if (pos >= from && pos <= from + m[0].length) {
      const inner = `${m[2]}${m[3] != null ? `#${m[3]}` : ""}${m[4] != null ? `|${m[4]}` : ""}`;
      const parts = parseWikilink(inner);
      return parts.target ? parts : null;
    }
  }
  return null;
}

/** Slug de título para casar `[[nota#Seção]]` com o cabeçalho (sem acento, caixa ou pontuação). */
export function sectionSlug(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function wrapSelection(view: EditorView, before: string, after = before, fallback = "texto") {
  view.dispatch(
    view.state.changeByRange((range) => {
      const text = view.state.sliceDoc(range.from, range.to) || fallback;
      return {
        changes: { from: range.from, to: range.to, insert: `${before}${text}${after}` },
        range: EditorSelection.range(range.from + before.length, range.from + before.length + text.length),
      };
    }),
  );
  view.focus();
}

function prefixLines(view: EditorView, prefix: string) {
  const changes = [];
  const seen = new Set<number>();
  for (const range of view.state.selection.ranges) {
    for (let pos = range.from; pos <= range.to; ) {
      const line = view.state.doc.lineAt(pos);
      if (!seen.has(line.number)) {
        seen.add(line.number);
        changes.push({ from: line.from, insert: prefix });
      }
      pos = line.to + 1;
    }
  }
  view.dispatch({ changes });
  view.focus();
}

function insertBlock(view: EditorView, block: string) {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const prefix = line.text.trim() ? "\n\n" : "";
  view.dispatch({ changes: { from: line.to, insert: `${prefix}${block}\n` }, selection: { anchor: line.to + prefix.length + block.length } });
  view.focus();
}

const TABLE = "| Coluna | Coluna |\n| --- | --- |\n| valor | valor |";
const FLOWCHART = "```mermaid\nflowchart LR\n  A[Ideia] --> B{Decisão}\n  B -->|sim| C[Nota]\n  B -->|não| D[Diagrama]\n```";

export function MarkdownEditor({
  doc,
  entries,
  theme,
  jumpTo,
  jumpSection,
  onChange,
  onOpenLink,
  onOpenPath,
  apiV1,
  libraryId,
  noteKey,
  onCreateFromLink,
  onPasteImage,
}: MarkdownEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const modeKey = noteKey ?? doc.path;
  const [mode, setMode] = useState<EditorMode>(() => loadMode(modeKey));
  // Ctrl+E volta para o modo de edição que estava em uso.
  const lastEditing = useRef<EditingMode>(mode === "reading" ? "live" : mode);
  if (mode !== "reading") lastEditing.current = mode;
  const resolver = useMemo(() => (apiV1 && libraryId ? createV1LinkResolver(apiV1, libraryId) : null), [apiV1, libraryId]);
  const livePreviewSlot = useRef(new Compartment());
  const savedState = useRef<{ path: string; state: EditorState } | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [showSide, setShowSide] = useState(true);
  const [links, setLinks] = useState<LinksInfo | null>(null);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [sideTab, setSideTab] = useState<"outline" | "graph">("outline");
  const [graphDepth, setGraphDepth] = useState<number>(1);
  const [graphData, setGraphData] = useState<LocalGraphData | null>(null);
  const [graphLoading, setGraphLoading] = useState<boolean>(false);
  const [graphError, setGraphError] = useState<string | null>(null);

  // Refs para os callbacks não recriarem o editor a cada render.
  const latest = useRef({ onChange, onOpenLink, entries, path: doc.path, resolver });
  latest.current = { onChange, onOpenLink, entries, path: doc.path, resolver };

  const uploadImage = async (file: File) => {
    // A imagem fica em <biblioteca>/assets; a nota guarda o caminho relativo à biblioteca.
    const path = await api.uploadAsset(file, `${libraryOf(doc.path)}/assets`);
    return `![${stripExtension(file.name)}](${insideLibrary(path)})`;
  };

  // Handlers lidos pelo live preview e pela colagem a cada evento (o editor não é recriado quando mudam).
  const lpHandlers: HandlersRef = useRef({}).current as HandlersRef;
  lpHandlers.current = {
    resolver,
    onOpenLink: (t, s) => latest.current.onOpenLink(t, s),
    onCreateFromLink,
  };
  const pasteHandlers = useRef<PasteHandlers>({});
  pasteHandlers.current = { onPasteImage: onPasteImage ?? (apiV1 ? undefined : uploadImage) };

  const chooseMode = (next: EditorMode) => {
    setMode(next);
    try {
      localStorage.setItem(modeStorageKey(modeKey), next);
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* sem armazenamento: o modo volta ao padrão no próximo carregamento */
    }
  };
  const toggleReading = () => chooseMode(mode === "reading" ? lastEditing.current : "reading");

  // Ao entrar na leitura, o foco vai para ela (Ctrl+E continua funcionando); ao sair, volta ao editor.
  useEffect(() => {
    if (mode === "reading") readingRef.current?.focus();
    else view.current?.focus();
  }, [mode === "reading"]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live preview liga/desliga sem recriar o editor (fonte ↔ live).
  useEffect(() => {
    view.current?.dispatch({ effects: livePreviewSlot.current.reconfigure(mode === "source" ? [] : livePreview(lpHandlers)) });
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cria o editor por documento (path). Trocas externas de conteúdo chegam por `revision`.
  useEffect(() => {
    if (!host.current) return;
    const v1Completion = wikilinkCompletionSource(() => latest.current.resolver);
    const linkCompletion = (ctx: CompletionContext): CompletionResult | null | Promise<CompletionResult | null> => {
      if (latest.current.resolver) return v1Completion(ctx);
      const match = ctx.matchBefore(/\[\[[^\]\n]*/);
      if (!match) return null;
      const options = latest.current.entries
        .filter((e) => e.type === "file" && e.kind !== "asset" && libraryOf(e.path) === libraryOf(latest.current.path))
        .map((e) => ({
          label: stripExtension(e.name),
          detail: e.path,
          type: e.kind === "diagram" ? "class" : "text",
          apply: `${stripExtension(e.name)}]]`,
        }));
      return { from: match.from + 2, options, validFor: /^[^\]\n]*$/ };
    };

    // Voltando da leitura, reaproveita o estado (histórico de desfazer, seleção) do mesmo documento.
    const kept = savedState.current?.path === doc.path ? savedState.current.state : null;
    savedState.current = null;
    const fresh = EditorState.create({
      doc: doc.content,
      extensions: [
        lineNumbers(),
        history(),
        drawSelection(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        EditorView.lineWrapping,
        markdownSyntax(),
        syntaxHighlighting(highlight),
        wikilinkHighlighter,
        livePreviewSlot.current.of(mode === "source" ? [] : livePreview(lpHandlers)),
        autocompletion({ override: [linkCompletion], icons: false }),
        placeholder("Escreva em Markdown. Use [[ para ligar outra nota."),
        editingKeymap(),
        pasteHandler(pasteHandlers),
        keymap.of([
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.domEventHandlers({
          mousedown(event, v) {
            if (!(event.ctrlKey || event.metaKey)) return false;
            const pos = v.posAtCoords({ x: event.clientX, y: event.clientY });
            const target = pos === null ? null : wikilinkAt(v, pos);
            if (!target) return false;
            event.preventDefault();
            void followWikilink(lpHandlers.current, target);
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) latest.current.onChange(latest.current.path, update.state.doc.toString());
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            setCursor({ line: line.number, col: head - line.from + 1 });
          }
        }),
        EditorView.contentAttributes.of({ "aria-label": `Editor de ${doc.name}`, spellcheck: "true", lang: "pt-BR" }),
      ],
    });
    const state = kept
      ? kept.doc.toString() === doc.content
        ? kept
        : kept.update({ changes: { from: 0, to: kept.doc.length, insert: doc.content } }).state
      : fresh;
    const editor = new EditorView({ state, parent: host.current });
    editor.dispatch({ effects: livePreviewSlot.current.reconfigure(modeRef.current === "source" ? [] : livePreview(lpHandlers)) });
    view.current = editor;
    return () => {
      savedState.current = { path: doc.path, state: editor.state };
      editor.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.path, mode === "reading"]);

  // Conteúdo trocado por fora (disco, resolução de conflito).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== doc.content) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: doc.content } });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.revision]);

  useEffect(() => {
    const v = view.current;
    if (!jumpTo || !v) return;
    const line = v.state.doc.line(Math.min(Math.max(jumpTo.line, 1), v.state.doc.lines));
    v.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: 40 }) });
    v.focus();
  }, [jumpTo]);

  // [[nota#Seção]]: vai ao cabeçalho de mesmo slug (no editor, ou na leitura quando é o que está à vista).
  useEffect(() => {
    if (!jumpSection) return;
    const want = sectionSlug(jumpSection.section);
    if (!want) return;
    if (mode === "reading" || mode === "split") {
      const heading = [...(readingRef.current?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? [])].find((h) => sectionSlug(h.textContent ?? "") === want);
      heading?.scrollIntoView?.({ block: "start" });
      if (mode === "reading") return;
    }
    const v = view.current;
    const item = extractOutline(doc.content).find((o) => sectionSlug(o.text) === want);
    if (!v || !item) return;
    const line = v.state.doc.line(Math.min(item.line, v.state.doc.lines));
    v.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: 40 }) });
    v.focus();
  }, [jumpSection]); // eslint-disable-line react-hooks/exhaustive-deps

  // Backlinks: recarrega quando o documento troca ou acaba de ser gravado (o índice já atualizou).
  useEffect(() => {
    if (doc.state !== "saved") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .links(doc.path)
        .then((info) => !cancelled && (setLinks(info), setLinksError(null)))
        .catch((err) => !cancelled && setLinksError(err instanceof Error ? err.message : "Índice indisponível."));
    }, 1200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [doc.path, doc.state, doc.etag]);

  // Grafo local: recarrega quando a aba de grafo está ativa e a nota troca ou é gravada
  useEffect(() => {
    if (!showSide || sideTab !== "graph") return;
    let cancelled = false;
    setGraphLoading(true);
    setGraphError(null);
    api
      .graphLocal(doc.path, graphDepth)
      .then((data) => {
        if (!cancelled) {
          setGraphData(data);
          setGraphLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setGraphError(err instanceof Error ? err.message : "Falha ao carregar grafo.");
          setGraphLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showSide, sideTab, doc.path, graphDepth, doc.etag]);


  const outline = useMemo(() => extractOutline(doc.content), [doc.content]);
  const words = useMemo(() => (doc.content.match(/[\p{L}\p{N}]+/gu) ?? []).length, [doc.content]);

  const act = (fn: (v: EditorView) => void) => () => view.current && fn(view.current);

  const insertImage = async (file: File) => {
    const md = await uploadImage(file);
    if (view.current) insertBlock(view.current, md);
  };

  const stateLabel: Record<OpenDocument["state"], string> = {
    saved: "Gravado em disco",
    dirty: "Alterado…",
    saving: "Gravando…",
    conflict: "Conflito com o disco",
    error: doc.error ?? "Falha ao gravar",
  };

  return (
    <>
      <div className="doc-bar">
        <div className="doc-bar-left">
          <button type="button" className={`btn btn-ghost btn-icon ${showSide ? "active" : ""}`} title="Estrutura, backlinks e links de saída" aria-label="Mostrar ou ocultar estrutura e backlinks" aria-pressed={showSide} onClick={() => setShowSide((s) => !s)}>
            <ListTree size={15} />
          </button>
          <Breadcrumb path={doc.path} />
        </div>
        <div className="toolbar" role="toolbar" aria-label="Formatação">
          {mode !== "reading" && (
            <>
              <button type="button" className="btn btn-ghost btn-icon" title="Negrito (Ctrl+B)" aria-label="Negrito" onClick={act((v) => wrapSelection(v, "**"))}><Bold size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Itálico (Ctrl+I)" aria-label="Itálico" onClick={act((v) => wrapSelection(v, "*"))}><Italic size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Título" aria-label="Título" onClick={act((v) => prefixLines(v, "## "))}><Heading2 size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Lista" aria-label="Lista" onClick={act((v) => prefixLines(v, "- "))}><List size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Tarefa" aria-label="Tarefa" onClick={act((v) => prefixLines(v, "- [ ] "))}><ListChecks size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Código" aria-label="Código" onClick={act((v) => wrapSelection(v, "`"))}><Code size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Link para nota [[ ]]" aria-label="Wikilink" onClick={act((v) => wrapSelection(v, "[[", "]]", "nota"))}><Link2 size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Tabela" aria-label="Tabela" onClick={act((v) => insertBlock(v, TABLE))}><Table size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Fluxograma Mermaid" aria-label="Fluxograma" onClick={act((v) => insertBlock(v, FLOWCHART))}><Workflow size={15} /></button>
              <button type="button" className="btn btn-ghost btn-icon" title="Imagem da biblioteca" aria-label="Inserir imagem" onClick={() => fileInput.current?.click()}><ImagePlus size={15} /></button>
              <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void insertImage(f); }} />
              <span className="toolbar-separator" />
            </>
          )}
          <div className="view-mode-selector" role="radiogroup" aria-label="Modo de visualização">
            {([["live", PencilLine, "Live preview", "Live preview (Ctrl+E alterna com a leitura)"], ["source", FileCode2, "Fonte", "Markdown cru"], ["split", Columns2, "Dividido", "Edição e leitura lado a lado"], ["reading", BookOpen, "Leitura", "Só leitura (Ctrl+E)"]] as const).map(([id, Icon, label, title]) => (
              <button key={id} type="button" role="radio" aria-checked={mode === id} className={`view-mode-btn ${mode === id ? "active" : ""}`} onClick={() => chooseMode(id)} title={title}>
                <Icon size={13} aria-hidden="true" /> <span className="mode-label">{label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="editor-layout">
        {showSide && (
          <aside className="side-panel" aria-label="Estrutura e conexões" style={sideTab === "graph" ? { width: "300px" } : undefined}>
            <div className="view-mode-selector" role="tablist" aria-label="Abas de conexões" style={{ marginBottom: "var(--space-2)" }}>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "outline"}
                className={`view-mode-btn ${sideTab === "outline" ? "active" : ""}`}
                onClick={() => setSideTab("outline")}
                style={{ flex: 1, justifyContent: "center" }}
              >
                <ListTree size={12} aria-hidden="true" />
                <span className="mode-label">Estrutura</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "graph"}
                className={`view-mode-btn ${sideTab === "graph" ? "active" : ""}`}
                onClick={() => setSideTab("graph")}
                style={{ flex: 1, justifyContent: "center" }}
              >
                <Network size={12} aria-hidden="true" />
                <span className="mode-label">Grafo</span>
              </button>
            </div>

            {sideTab === "outline" ? (
              <>
                <section>
                  <h3>Estrutura</h3>
                  {outline.length ? (
                    <ul>
                      {outline.map((item) => (
                        <li key={`${item.line}-${item.text}`} style={{ paddingLeft: `${(item.level - 1) * 10}px` }}>
                          <button type="button" onClick={() => view.current && (view.current.dispatch({ selection: { anchor: view.current.state.doc.line(item.line).from }, effects: EditorView.scrollIntoView(view.current.state.doc.line(item.line).from, { y: "start" }) }), view.current.focus())}>
                            {item.text}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="empty">Sem títulos.</p>
                  )}
                </section>
                <section>
                  <h3>Backlinks</h3>
                  {linksError ? (
                    <p className="empty">{linksError}</p>
                  ) : links?.backlinks.length ? (
                    <ul>
                      {links.backlinks.map((b) => (
                        <li key={b.path}><button type="button" title={b.path} onClick={() => onOpenPath(b.path)}>{b.title}</button></li>
                      ))}
                    </ul>
                  ) : (
                    <p className="empty">Nenhuma nota aponta para esta.</p>
                  )}
                </section>
                <section>
                  <h3>Links de saída</h3>
                  {links?.outgoing.length ? (
                    <ul>
                      {links.outgoing.map((o) => (
                        <li key={o.target}>
                          <button type="button" className={o.path ? "" : "missing"} title={o.path ?? "Nota ainda não existe: clique para criar"} onClick={() => onOpenLink(o.target)}>
                            {o.target}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="empty">Sem [[wikilinks]].</p>
                  )}
                </section>
              </>
            ) : (
              <LocalGraphView
                data={graphData}
                loading={graphLoading}
                error={graphError}
                depth={graphDepth}
                onDepthChange={setGraphDepth}
                onOpenPath={onOpenPath}
                onOpenLink={onOpenLink}
              />
            )}
          </aside>
        )}
        <div
          className={`editor-main ${mode === "split" ? "split" : ""}`}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
              e.preventDefault();
              toggleReading();
            }
          }}
        >
          {mode !== "reading" && <div className="cm-host" ref={host} />}
          {(mode === "split" || mode === "reading") && (
            <div ref={readingRef} className="reading-host" tabIndex={mode === "reading" ? 0 : -1} aria-label="Leitura da nota" style={{ outline: "none" }}>
            <MarkdownPreview
              source={doc.content}
              library={libraryOf(doc.path)}
              theme={theme}
              resolver={resolver}
              onCreateFromLink={onCreateFromLink}
              onOpenLink={onOpenLink}
              onToggleTask={(line) => {
                const next = toggleTask(doc.content, line);
                const v = view.current;
                if (v) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: next } });
                else onChange(doc.path, next);
              }}
            />
            </div>
          )}
        </div>
      </div>

      <div className="doc-status" aria-live="polite">
        <span className={`state-${doc.state}`}>{stateLabel[doc.state]}</span>
        {mode !== "reading" && <span>Ln {cursor.line}, Col {cursor.col}</span>}
        <span>{words} palavras</span>
        <span>Markdown</span>
      </div>
    </>
  );
}
