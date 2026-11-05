import { ArrowUpRight, Link2, MessageSquareQuote, PlusCircle, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  createApiV1,
  type ApiV1,
  type Backlink,
  type Id,
  ConflictError,
  ValidationError,
  type Mention,
  type Note,
} from "../../api/v1";

export interface BacklinksPanelProps {
  noteId: Id;
  /** Título da nota atual (opcional; se omitido, o componente busca via api.notes.get). */
  noteTitle?: string;
  /** Instância da API v1 (injetável para testes). */
  api?: ApiV1;
  /** Chamado quando o usuário clica para abrir uma nota que linka ou menciona. */
  onOpenNote?: (noteId: Id) => void;
  /** Chamado após converter uma menção em wikilink e salvar a revisão. */
  onLinked?: (updatedSourceNote: Note) => void;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Caracteres que quebram a sintaxe de wikilink (`[[alvo|alias#âncora]]`). */
const INVALID_WIKILINK_CHARS = /[\[\]|#\n\r]/;

export function isValidWikilinkTitle(title: string): boolean {
  const t = title.trim();
  return t.length > 0 && !INVALID_WIKILINK_CHARS.test(t);
}

/** Trechos onde NÃO se deve linkar: código, links, URLs e wikilinks existentes. */
const PROTECTED_RE = new RegExp(
  [
    "^(?:```|~~~)[^\\n]*\\n[\\s\\S]*?(?:^(?:```|~~~)[^\\n]*$|(?![\\s\\S]))", // bloco cercado
    "`+[^`\\n]*`+", // código inline
    "!?\\[\\[[^\\]]*\\]\\]", // wikilink / embed
    "!?\\[[^\\]]*\\]\\([^)]*\\)", // link markdown
    "\\[[^\\]]*\\]\\[[^\\]]*\\]", // link por referência
    "<[a-z][^>\\s]*>", // autolink <...>
    "(?:https?|ftp)://[^\\s)>\\]]+", // URL nua
  ].join("|"),
  "gim",
);

/**
 * Converte a primeira ocorrência editável de `targetTitle` em `[[targetTitle]]`
 * (ou `[[targetTitle|textoOriginal]]` se a caixa diferir). Ignora código, links e wikilinks.
 * Devolve o corpo idêntico se não houver ocorrência editável ou se o título não puder virar wikilink.
 */
export function linkMentionInBody(body: string, targetTitle: string): string {
  const title = targetTitle.trim();
  if (!isValidWikilinkTitle(title)) return body;
  const word = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(title)}(?![\\p{L}\\p{N}_])`, "iu");

  let out = "";
  let last = 0;
  let done = false;
  const consumeFree = (text: string) => {
    if (done) return text;
    const m = word.exec(text);
    if (!m) return text;
    done = true;
    const found = m[0];
    const link = found === title ? `[[${title}]]` : `[[${title}|${found}]]`;
    return text.slice(0, m.index) + link + text.slice(m.index + found.length);
  };
  for (const m of body.matchAll(PROTECTED_RE)) {
    out += consumeFree(body.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  out += consumeFree(body.slice(last));
  return out;
}

export function BacklinksPanel({
  noteId,
  noteTitle: noteTitleProp,
  api: apiProp,
  onOpenNote,
  onLinked,
}: BacklinksPanelProps) {
  const api = useMemo(() => apiProp ?? createApiV1(), [apiProp]);

  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [targetTitle, setTargetTitle] = useState<string>(noteTitleProp ?? "");
  const [loading, setLoading] = useState(true);
  const [linkingNoteId, setLinkingNoteId] = useState<Id | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (noteTitleProp !== undefined) {
      setTargetTitle(noteTitleProp);
    }
  }, [noteTitleProp]);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [blData, noteData] = await Promise.all([
          api.links.backlinks(noteId, { signal }),
          noteTitleProp ? Promise.resolve(null) : api.notes.get(noteId, { signal }),
        ]);
        setBacklinks(blData.backlinks);
        setMentions(blData.mentions);
        if (noteData) {
          setTargetTitle(noteData.title);
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Não foi possível carregar os backlinks.");
      } finally {
        setLoading(false);
      }
    },
    [api, noteId, noteTitleProp],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    loadData(ctrl.signal);
    return () => ctrl.abort();
  }, [loadData]);

  const handleLinkMention = async (mention: Mention) => {
    setLinkingNoteId(mention.note.id);
    setError(null);
    try {
      const titleToLink = (targetTitle || (await api.notes.get(noteId)).title).trim();
      if (!isValidWikilinkTitle(titleToLink)) {
        setError("O título desta nota tem caracteres inválidos para wikilink (], [, | ou #); renomeie antes de linkar.");
        return;
      }
      const sourceNote = await api.notes.get(mention.note.id);
      const updatedBody = linkMentionInBody(sourceNote.body, titleToLink);
      if (updatedBody === sourceNote.body) {
        setError(`Não há menção editável em "${sourceNote.title}" (só aparece em código ou em links existentes).`);
        return;
      }
      const saved = await api.notes.update(
        sourceNote.id,
        { body: updatedBody },
        sourceNote.current_revision,
        { type: "manual", message: `Link para [[${titleToLink}]]` },
      );
      await loadData();
      onLinked?.(saved);
    } catch (err) {
      if (err instanceof ConflictError) {
        await loadData();
        setError(`A nota "${mention.note.title}" mudou ou está arquivada. A lista foi atualizada; tente linkar de novo.`);
      } else if (err instanceof ValidationError) {
        setError(`Dados inválidos: ${err.fields.map((f) => f.message).join("; ") || err.message}`);
      } else {
        setError(err instanceof Error ? err.message : "Não foi possível criar o link.");
      }
    } finally {
      setLinkingNoteId(null);
    }
  };

  return (
    <aside
      aria-label="Backlinks e menções"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-4)",
        padding: "var(--space-3)",
        background: "var(--panel-bg)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-lg)",
        fontSize: "var(--text-sm)",
      }}
    >
      {error && (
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
          <span>{error}</span>
        </div>
      )}

      {/* Seção 1: Links recebidos (Backlinks) */}
      <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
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
            <Link2 size={13} aria-hidden="true" />
            <span>Links recebidos ({backlinks.length})</span>
          </h3>
        </header>

        {loading ? (
          <p style={{ margin: 0, color: "var(--muted-foreground)", fontSize: "var(--text-xs)" }}>Carregando…</p>
        ) : backlinks.length === 0 ? (
          <p className="empty" style={{ margin: 0, color: "var(--muted-foreground)", fontSize: "var(--text-xs)" }}>
            Nenhuma nota aponta para esta ainda.
          </p>
        ) : (
          <ul
            aria-label="Links recebidos"
            style={{
              listStyle: "none",
              margin: 0,
              padding: 0,
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-2)",
            }}
          >
            {backlinks.map((bl) => (
              <li
                key={bl.note.id}
                style={{
                  padding: "var(--space-2) var(--space-2)",
                  background: "var(--card-bg)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-1)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{
                      padding: "2px 4px",
                      fontWeight: 600,
                      color: "var(--accent-wikilink-fg)",
                      fontSize: "var(--text-sm)",
                      justifyContent: "flex-start",
                    }}
                    onClick={() => onOpenNote?.(bl.note.id)}
                  >
                    <span>{bl.note.title}</span>
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </button>
                  {bl.note.area && (
                    <span className="canvas-autosave-badge">
                      {bl.note.area}
                      {bl.note.subarea ? `/${bl.note.subarea}` : ""}
                    </span>
                  )}
                </div>
                <div
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "var(--text-xs)",
                    color: "var(--muted-foreground)",
                    background: "var(--input-bg)",
                    padding: "4px 6px",
                    borderRadius: "var(--radius-xs)",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {bl.snippet}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Seção 2: Menções sem link */}
      <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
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
            <MessageSquareQuote size={13} aria-hidden="true" />
            <span>Menções sem link ({mentions.length})</span>
          </h3>
        </header>

        {!loading && mentions.length === 0 ? (
          <p className="empty" style={{ margin: 0, color: "var(--muted-foreground)", fontSize: "var(--text-xs)" }}>
            Nenhuma menção sem link encontrada.
          </p>
        ) : (
          !loading && (
            <ul
              aria-label="Menções sem link"
              style={{
                listStyle: "none",
                margin: 0,
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: "var(--space-2)",
              }}
            >
              {mentions.map((m) => (
                <li
                  key={m.note.id}
                  style={{
                    padding: "var(--space-2)",
                    background: "var(--card-bg)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-md)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "var(--space-1-5)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{
                        padding: "2px 4px",
                        fontWeight: 600,
                        color: "var(--foreground)",
                        fontSize: "var(--text-sm)",
                        justifyContent: "flex-start",
                      }}
                      onClick={() => onOpenNote?.(m.note.id)}
                    >
                      <span>{m.note.title}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: "3px 8px", fontSize: "var(--text-xs)" }}
                      aria-label={`Linkar menção em ${m.note.title}`}
                      disabled={linkingNoteId !== null}
                      onClick={() => handleLinkMention(m)}
                    >
                      <PlusCircle size={12} aria-hidden="true" />
                      <span>Linkar</span>
                    </button>
                  </div>
                  <div
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: "var(--text-xs)",
                      color: "var(--muted-foreground)",
                      background: "var(--input-bg)",
                      padding: "4px 6px",
                      borderRadius: "var(--radius-xs)",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                    }}
                  >
                    {m.snippet}
                  </div>
                </li>
              ))}
            </ul>
          )
        )}
      </section>
    </aside>
  );
}

