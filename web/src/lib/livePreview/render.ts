/**
 * Renderização segura das notas (modo leitura, transclusão e células de tabela do live preview).
 *
 * § 9 / CA9: markdown de terceiros é hostil. `html: false` (HTML do autor nunca vira DOM), links só com `safeHref`
 * (sem `javascript:`, `data:`, `//host`), imagens externas viram um botão (só carregam com clique) e o resultado
 * passa por uma instância própria do DOMPurify. Embeds `![[…]]` e imagens da biblioteca saem como marcadores
 * (`.md-embed`) que o componente resolve pelo cliente v1.
 */
import DOMPurify from "dompurify";
import MarkdownIt, { type Token } from "markdown-it";

import { findWikilinks, isExternalHref, safeHref, wikilinkLabel } from "../wikilinks";
import { highlightToHtml } from "./codeHighlight";

export interface RenderOptions {
  /** Linhas do frontmatter removido, para os checklists apontarem a linha certa da fonte. */
  lineOffset?: number;
  /**
   * Sem resolvedor de anexos (cliente de arquivos antigo): URL da imagem relativa. Com o cliente v1 fica nulo e a
   * imagem vira um marcador `.md-embed` resolvido pelo componente.
   */
  assetUrl?: (relativePath: string) => string;
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CALLOUT_RE = /^\[!([A-Za-z][\w-]*)\][+-]?[ \t]*/;

/** "nota" → "Nota", "pergunta-aberta" → "Pergunta aberta". */
export function calloutLabel(type: string): string {
  const t = type.replace(/[-_]+/g, " ").trim();
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function html(state: { Token: new (type: string, tag: string, nesting: 0) => Token }, content: string): Token {
  const t = new state.Token("html_inline", "", 0);
  t.content = content;
  return t;
}

function createRenderer(): MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: false,
    highlight: (code, lang) =>
      `<pre class="md-code"><code class="language-${escapeHtml(lang || "text")}">${highlightToHtml(code, lang || "")}</code></pre>`,
  });
  // Link inseguro não vira link: o texto fica literal.
  md.validateLink = (url) => safeHref(url) !== null;

  // Wikilinks e embeds (fora de código: o inline code já é um token próprio).
  md.core.ruler.after("inline", "biblo_wikilinks", (state) => {
    for (const block of state.tokens) {
      if (block.type !== "inline" || !block.children) continue;
      const out: Token[] = [];
      for (const token of block.children) {
        if (token.type !== "text" || !token.content.includes("[[")) {
          out.push(token);
          continue;
        }
        let last = 0;
        for (const m of findWikilinks(token.content)) {
          if (m.from > last) {
            const t = new state.Token("text", "", 0);
            t.content = token.content.slice(last, m.from);
            out.push(t);
          }
          const target = escapeHtml(m.target);
          const section = m.section ? ` data-section="${escapeHtml(m.section)}"` : "";
          out.push(
            html(
              state,
              m.embed
                ? `<span class="md-embed" data-embed="${target}"${section}>${escapeHtml(wikilinkLabel(m))}</span>`
                : `<a class="wikilink" href="#" data-wikilink="${target}"${section}>${escapeHtml(wikilinkLabel(m))}</a>`,
            ),
          );
          last = m.to;
        }
        if (last < token.content.length) {
          const t = new state.Token("text", "", 0);
          t.content = token.content.slice(last);
          out.push(t);
        }
      }
      block.children = out;
    }
  });

  // Checklists: caixa clicável que aponta para a linha da fonte.
  md.core.ruler.after("inline", "biblo_tasks", (state) => {
    const offset = (state.env as { lineOffset?: number }).lineOffset ?? 0;
    state.tokens.forEach((block, i) => {
      if (block.type !== "inline" || !block.map || state.tokens[i - 2]?.type !== "list_item_open") return;
      const first = block.children?.[0];
      const m = first?.type === "text" ? /^\[([ xX])\]\s+/.exec(first.content) : null;
      if (!first || !m) return;
      const checked = m[1] !== " ";
      first.content = first.content.slice(m[0].length);
      block.children!.unshift(
        html(
          state,
          `<span class="task-box" role="checkbox" tabindex="0" aria-checked="${checked}" ` +
            `data-task-line="${block.map[0] + offset}">${checked ? "☑" : "☐"}</span> `,
        ),
      );
    });
  });

  // Callouts `> [!tipo] Título`.
  md.core.ruler.after("inline", "biblo_callouts", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 2; i++) {
      if (tokens[i].type !== "blockquote_open" || tokens[i + 1].type !== "paragraph_open") continue;
      const inline = tokens[i + 2];
      const first = inline.children?.[0];
      const m = first?.type === "text" ? CALLOUT_RE.exec(first.content) : null;
      if (!inline.children || !first || !m) continue;
      const type = m[1].toLowerCase();
      tokens[i].attrJoin("class", `callout callout-${type}`);
      tokens[i].attrSet("data-callout", type);
      first.content = first.content.slice(m[0].length);
      const brk = inline.children.findIndex((t) => t.type === "softbreak" || t.type === "hardbreak");
      const titleEnd = brk < 0 ? inline.children.length : brk;
      const title = inline.children.slice(0, titleEnd);
      const body = brk < 0 ? [] : inline.children.slice(brk + 1);
      inline.children = [
        html(state, `<span class="callout-title"><span class="callout-type">${escapeHtml(calloutLabel(type))}</span> `),
        ...title,
        html(state, "</span>"),
        ...(body.length ? [html(state, "<br>"), ...body] : []),
      ];
    }
  });

  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (token.info.trim() === "mermaid") {
      return `<div class="mermaid-block"><pre class="mermaid-source" hidden>${escapeHtml(token.content)}</pre></div>`;
    }
    return fence(tokens, idx, options, env, self);
  };

  // Imagens: externas só com clique; da biblioteca, marcador para o resolvedor (ou URL do cliente antigo).
  md.renderer.rules.image = (tokens, idx, _options, env: RenderOptions) => {
    const token = tokens[idx];
    const src = token.attrGet("src") ?? "";
    const alt = token.children?.map((c) => c.content).join("") ?? "";
    if (isExternalHref(src)) {
      return (
        `<button type="button" class="external-image" data-external-src="${escapeHtml(src)}" data-alt="${escapeHtml(alt)}">` +
        `Carregar imagem externa (${escapeHtml(hostOf(src))})</button>`
      );
    }
    if (safeHref(src) === null || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
      return `<span class="blocked-image">[imagem bloqueada]</span>`;
    }
    let relative = src.replace(/^\.?\//, "");
    try {
      relative = decodeURIComponent(relative);
    } catch {
      /* mantém como veio */
    }
    if (env.assetUrl) return `<img src="${escapeHtml(env.assetUrl(relative))}" alt="${escapeHtml(alt)}">`;
    const name = relative.split("/").pop() ?? relative;
    return `<span class="md-embed" data-embed="${escapeHtml(name)}" data-embed-kind="image">${escapeHtml(alt || name)}</span>`;
  };

  md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
    const href = tokens[idx].attrGet("href") ?? "";
    if (isExternalHref(href)) {
      tokens[idx].attrSet("target", "_blank");
      tokens[idx].attrSet("rel", "noopener noreferrer");
    }
    return self.renderToken(tokens, idx, options);
  };
  return md;
}

let renderer: MarkdownIt | null = null;
let purifier: ReturnType<typeof DOMPurify> | null = null;

/** Instância própria: não herda nem polui os hooks do `lib/markdown.ts`. */
function purify(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  const p = DOMPurify(window);
  p.addHook("afterSanitizeAttributes", (node) => {
    const el = node as Element;
    if (el.tagName === "A" && el.hasAttribute("href")) {
      const href = el.getAttribute("href") ?? "";
      if (safeHref(href) === null) el.removeAttribute("href");
    }
    if (el.tagName === "IMG") {
      const src = el.getAttribute("src") ?? "";
      // Só imagem servida pelo próprio Biblo; as externas chegam como botão.
      if (!/^\/api\//.test(src)) el.remove();
    }
  });
  return (purifier = p);
}

const PURIFY_CONFIG = {
  ADD_ATTR: ["target", "tabindex"],
  FORBID_TAGS: ["style", "form", "input", "iframe", "object", "embed", "svg", "math", "script", "link", "meta", "base"],
  FORBID_ATTR: ["style", "srcset", "formaction", "action"],
  ALLOW_DATA_ATTR: true,
};

function sanitize(raw: string): string {
  return purify().sanitize(raw, PURIFY_CONFIG) as unknown as string;
}

/** Separa o frontmatter YAML (só exibido no painel de propriedades). */
export function stripFrontmatter(source: string): { body: string; lineOffset: number } {
  const fm = /^---\n[\s\S]*?\n(---|\.\.\.)\n/.exec(source)?.[0] ?? "";
  return { body: source.slice(fm.length), lineOffset: fm ? fm.split("\n").length - 1 : 0 };
}

/** Markdown da nota → HTML sanitizado. */
export function renderNoteHtml(source: string, options: RenderOptions = {}): string {
  renderer ??= createRenderer();
  const { body, lineOffset } = stripFrontmatter(source);
  return sanitize(renderer.render(body, { lineOffset: (options.lineOffset ?? 0) + lineOffset, assetUrl: options.assetUrl }));
}

/** Uma linha de markdown (célula de tabela) → HTML sanitizado, sem `<p>`. */
export function renderInlineHtml(source: string): string {
  renderer ??= createRenderer();
  return sanitize(renderer.renderInline(source, {}));
}
