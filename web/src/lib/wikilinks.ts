/**
 * Wikilinks, embeds e links seguros do editor (spec FEAT_BIBLO_EDITOR_E_GESTAO_DO_CONHECIMENTO § 3.1, § 9).
 *
 * Funções puras + um resolvedor sobre o cliente v1. Wikilinks resolvem **só dentro da mesma biblioteca**
 * (contrato fixado pelo ED-T01): o resolvedor sempre leva o `libraryId`.
 */
import type { ApiV1 } from "../api/v1";

export interface WikilinkParts {
  target: string;
  section: string | null;
  alias: string | null;
}

export interface WikilinkMatch extends WikilinkParts {
  /** Posição no texto, incluindo o `!` do embed. */
  from: number;
  to: number;
  embed: boolean;
}

/** `[[alvo#seção|apelido]]`, opcionalmente precedido de `!` (embed). Não atravessa linhas. */
export const WIKILINK_RE = /(!?)\[\[([^[\]\n|#]*)(?:#([^[\]\n|]*))?(?:\|([^[\]\n]*))?\]\]/g;

export function parseWikilink(inner: string): WikilinkParts {
  const pipe = inner.indexOf("|");
  const head = pipe >= 0 ? inner.slice(0, pipe) : inner;
  const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() || null : null;
  const hash = head.indexOf("#");
  const target = (hash >= 0 ? head.slice(0, hash) : head).trim();
  const section = hash >= 0 ? head.slice(hash + 1).trim() || null : null;
  return { target, section, alias };
}

/** Rótulo como o Obsidian mostra: apelido, senão `nota > seção`, senão a nota. */
export function wikilinkLabel(parts: WikilinkParts): string {
  if (parts.alias) return parts.alias;
  return parts.section ? `${parts.target} > ${parts.section}` : parts.target;
}

/** Faixas de código inline (`` `x` ``) numa linha, para não interpretar wikilink dentro delas. */
function codeSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const re = /(`+)[^`\n]*?\1/g;
  for (const m of text.matchAll(re)) spans.push([m.index!, m.index! + m[0].length]);
  return spans;
}

/** Wikilinks e embeds de um texto (posições relativas ao texto), fora de código inline. */
export function findWikilinks(text: string): WikilinkMatch[] {
  const code = codeSpans(text);
  const out: WikilinkMatch[] = [];
  for (const m of text.matchAll(WIKILINK_RE)) {
    const from = m.index!;
    const to = from + m[0].length;
    if (code.some(([a, b]) => from < b && to > a)) continue;
    const target = m[2].trim();
    if (!target) continue;
    out.push({
      from,
      to,
      embed: m[1] === "!",
      target,
      section: m[3]?.trim() || null,
      alias: m[4]?.trim() || null,
    });
  }
  return out;
}

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Href seguro ou `null` (CA9). Aceita http(s), mailto, âncoras e caminhos relativos. Recusa qualquer outro
 * esquema (`javascript:`, `data:`, `vbscript:`, `file:`…), mesmo ofuscado com espaços, controles ou entidades,
 * e URLs relativas ao protocolo (`//host`, `\\host`, `/\host`), que saem do Biblo sem parecer.
 */
export function safeHref(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  // Normaliza o que o navegador ignoraria ao ler o esquema: entidades, espaços e controles.
  const probe = url
    .replace(/&#x?[0-9a-f]+;?/gi, "")
    .replace(/&(tab|newline|colon);?/gi, (_m, n: string) => (n.toLowerCase() === "colon" ? ":" : ""))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000- \u007f-\u009f]/g, "")
    .toLowerCase();
  if (/^[\\/]{2}/.test(probe) || /^\/\\/.test(probe)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(probe);
  if (scheme) return SAFE_SCHEMES.has(`${scheme[1]}:`) && /^[a-z]+:/i.test(url) ? url : null;
  return url;
}

export function isExternalHref(href: string): boolean {
  return /^https?:/i.test(href);
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const FILE_EXT = /\.[a-z0-9]{1,8}$/i;

export function isImageName(name: string): boolean {
  return IMAGE_EXT.test(name);
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Trecho de uma seção: do título até o próximo título de nível igual ou maior (como a transclusão do Obsidian).
 * `section` nulo devolve o corpo inteiro; seção inexistente devolve `null`.
 */
export function extractSection(body: string, section: string | null): string | null {
  if (!section) return body;
  const lines = body.split("\n");
  let inFence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (!m) continue;
    if (start < 0) {
      if (norm(m[2]) === norm(section)) {
        start = i;
        level = m[1].length;
      }
    } else if (m[1].length <= level) {
      return lines.slice(start, i).join("\n").replace(/\n+$/, "");
    }
  }
  return start < 0 ? null : lines.slice(start).join("\n").replace(/\n+$/, "");
}

// --- Resolvedor sobre o cliente v1 ------------------------------------------------------

export interface LinkSuggestion {
  /** Texto escrito no link (o slug, como no Obsidian o nome do arquivo). */
  key: string;
  title: string;
  /** Preenchido quando a sugestão vem de um alias: o link usa `[[slug|alias]]`. */
  alias?: string;
}

export type EmbedResult =
  | { kind: "image"; src: string; alt: string }
  | { kind: "note"; noteId: string; title: string; markdown: string }
  | { kind: "file"; name: string; href: string }
  | { kind: "missing"; target: string };

export interface LinkResolver {
  /** id da nota de destino na biblioteca, ou `null` (link quebrado). */
  resolve(target: string): Promise<string | null>;
  /** Último resultado conhecido, sem rede (`undefined` = ainda não resolvido). */
  peek(target: string): string | null | undefined;
  suggest(query: string): Promise<LinkSuggestion[]>;
  embed(target: string, section: string | null): Promise<EmbedResult>;
}

/** Aliases do frontmatter (`aliases` ou `alias`, lista ou texto), se o item os trouxer. */
function aliasesOf(item: unknown): string[] {
  const fm = (item as { frontmatter?: Record<string, unknown>; aliases?: unknown }) ?? {};
  const raw = fm.aliases ?? fm.frontmatter?.aliases ?? fm.frontmatter?.alias;
  if (Array.isArray(raw)) return raw.filter((a): a is string => typeof a === "string" && a.trim() !== "");
  return typeof raw === "string" && raw.trim() ? [raw.trim()] : [];
}

export function createV1LinkResolver(api: ApiV1, libraryId: string): LinkResolver {
  const cache = new Map<string, Promise<string | null>>();
  const known = new Map<string, string | null>();

  const resolve = (target: string) => {
    const key = norm(target);
    let hit = cache.get(key);
    if (!hit) {
      hit = api.links.resolve(libraryId, target.trim()).then(
        (r) => {
          known.set(key, r.note_id);
          return r.note_id;
        },
        (err) => {
          cache.delete(key); // falha de rede não fica em cache
          throw err;
        },
      );
      cache.set(key, hit);
    }
    return hit;
  };

  return {
    resolve,
    peek: (target) => known.get(norm(target)),
    async suggest(query) {
      // `outra-biblioteca/...`: sugere as notas dela com o prefixo (o servidor resolve o link pela mesma regra).
      const slash = query.indexOf("/");
      if (slash > 0) {
        const prefix = query.slice(0, slash).trim().toLowerCase();
        const other = (await api.libraries.list()).find((l) => l.slug === prefix && l.id !== libraryId);
        if (other) {
          const rest = query.slice(slash + 1).trim();
          const page = await api.notes.list({ library_id: other.id, q: rest || undefined, limit: 20 });
          return page.items.map((n) => ({ key: `${other.slug}/${n.slug}`, title: `${n.title} (${other.name || other.slug})` }));
        }
      }
      const page = await api.notes.list({ library_id: libraryId, q: query.trim() || undefined, limit: 20 });
      const out: LinkSuggestion[] = [];
      for (const n of page.items) {
        out.push({ key: n.slug, title: n.title });
        for (const alias of aliasesOf(n)) out.push({ key: n.slug, title: n.title, alias });
      }
      return out;
    },
    async embed(target, section) {
      const full = section ? `${target}#${section}` : target;
      if (FILE_EXT.test(target) && !/\.md$/i.test(target)) {
        const list = await api.attachments.list({ library_id: libraryId, q: target });
        const att = list.find((a) => norm(a.name) === norm(target));
        if (!att) return { kind: "missing", target: full };
        const src = api.attachments.url(att.id);
        return isImageName(att.name) || att.mime.startsWith("image/")
          ? { kind: "image", src, alt: att.name }
          : { kind: "file", name: att.name, href: src };
      }
      const id = await resolve(target.replace(/\.md$/i, ""));
      if (!id) return { kind: "missing", target: full };
      const note = await api.notes.get(id);
      const markdown = extractSection(note.body, section);
      if (markdown === null) return { kind: "missing", target: full };
      return { kind: "note", noteId: note.id, title: note.title, markdown };
    },
  };
}
