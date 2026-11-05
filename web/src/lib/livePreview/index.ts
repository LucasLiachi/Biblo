/**
 * Live preview igual ao do Obsidian sobre o CodeMirror 6 (spec FEAT_BIBLO_EDITOR_E_GESTAO_DO_CONHECIMENTO § 3.0, D1).
 *
 * O markdown é renderizado na própria linha e a sintaxe só aparece nas linhas tocadas pela seleção (o cursor).
 * Blocos (tabela, código cercado, callout) mostram a fonte inteira quando o cursor está em qualquer linha deles.
 * As decorações vêm de um StateField (blocos substituídos não podem vir de plugin) e são recalculadas quando o
 * documento, a seleção, a árvore sintática ou a resolução dos wikilinks mudam.
 */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

import { findWikilinks, isExternalHref, safeHref } from "../wikilinks";
import { highlightCode } from "./codeHighlight";
import {
  BulletWidget,
  CalloutTypeWidget,
  CheckboxWidget,
  EmbedWidget,
  ImageWidget,
  TableWidget,
  WikilinkWidget,
  followWikilink,
  openExternal,
  type HandlersRef,
} from "./widgets";

export type { HandlersRef, LivePreviewHandlers } from "./widgets";
export { followWikilink };

/** Pede para recalcular as decorações (a resolução de um wikilink chegou). */
const refresh = StateEffect.define<null>();

const hidden = Decoration.replace({});
const FRONTMATTER = /^---\n[\s\S]*?\n(---|\.\.\.)(\n|$)/;
const CALLOUT_LINE = /^(\s*>\s?)\[!([A-Za-z][\w-]*)\][+-]?[ \t]*/;

function activeLines(state: EditorState): Set<number> {
  const set = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) set.add(n);
  }
  return set;
}

function build(state: EditorState, ref: HandlersRef): DecorationSet {
  const doc = state.doc;
  const active = activeLines(state);
  const out: Range<Decoration>[] = [];
  const replaced: Array<[number, number]> = [];
  const isActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const blockActive = (from: number, to: number) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let n = a; n <= b; n++) if (active.has(n)) return true;
    return false;
  };
  const overlaps = (from: number, to: number) => replaced.some(([a, b]) => from < b && to > a);
  const replace = (from: number, to: number, deco: Decoration = hidden) => {
    if (from >= to || overlaps(from, to)) return false;
    replaced.push([from, to]);
    out.push(deco.range(from, to));
    return true;
  };
  const mark = (from: number, to: number, cls: string, attributes?: Record<string, string>) => {
    if (from < to) out.push(Decoration.mark({ class: cls, attributes }).range(from, to));
  };
  const lineDeco = (pos: number, cls: string, attributes?: Record<string, string>) =>
    out.push(Decoration.line({ class: cls, attributes }).range(doc.lineAt(pos).from));

  // Frontmatter YAML: fica cru (o painel de propriedades cuida dele).
  const fm = FRONTMATTER.exec(doc.sliceString(0, Math.min(doc.length, 20_000)));
  const bodyStart = fm ? Math.min(fm[0].length, doc.length) : 0;
  if (fm) {
    for (let n = 1; n <= doc.lineAt(Math.max(bodyStart - 1, 0)).number; n++) lineDeco(doc.line(n).from, "cm-lp-frontmatter");
  }

  const tree = ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  const codeRanges: Array<[number, number]> = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "FencedCode" || n.name === "CodeBlock") codeRanges.push([n.from, n.to]);
    },
  });
  const inCode = (pos: number) => codeRanges.some(([a, b]) => pos >= a && pos < b);

  // Wikilinks e embeds primeiro: o que eles cobrem não é decorado pela árvore.
  const resolver = ref.current.resolver;
  for (let n = doc.lineAt(bodyStart).number; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (!line.text.includes("[[") || inCode(line.from)) continue;
    for (const m of findWikilinks(line.text)) {
      const from = line.from + m.from;
      const to = line.from + m.to;
      if (active.has(n)) {
        mark(from, to, "cm-wikilink");
        continue;
      }
      const known = resolver?.peek(m.target);
      const widget = m.embed
        ? new EmbedWidget(m.target, m.section, ref)
        : new WikilinkWidget(m, known === undefined ? undefined : known !== null, ref);
      replace(from, to, Decoration.replace({ widget }));
    }
  }

  const child = (node: SyntaxNode, name: string) => node.getChild(name);

  tree.iterate({
    from: bodyStart,
    enter: (ref_) => {
      const node = ref_.node;
      const { from, to, name } = ref_;
      if (overlaps(from, to) && !/^(Blockquote|BulletList|OrderedList|ListItem|Paragraph|Document|Table)$/.test(name)) return false;

      const heading = /^ATXHeading(\d)$/.exec(name);
      if (heading) {
        lineDeco(from, `cm-lp-h${heading[1]}`);
        if (!isActive(from)) {
          for (const markNode of node.getChildren("HeaderMark")) {
            const isOpen = markNode.from === from;
            const a = isOpen ? markNode.from : Math.max(from, markNode.from - 1);
            const b = isOpen ? Math.min(markNode.to + 1, to) : markNode.to;
            replace(a, b);
          }
        }
        return;
      }
      const setext = /^SetextHeading(\d)$/.exec(name);
      if (setext) {
        lineDeco(from, `cm-lp-h${setext[1]}`);
        const underline = doc.lineAt(to);
        if (!isActive(from) && !isActive(to) && underline.from > from) {
          lineDeco(underline.from, "cm-lp-setext-underline");
          replace(underline.from, underline.to);
        }
        return false;
      }

      switch (name) {
        case "StrongEmphasis":
          mark(from, to, "cm-lp-strong");
          return;
        case "Emphasis":
          mark(from, to, "cm-lp-em");
          return;
        case "Strikethrough":
          mark(from, to, "cm-lp-strike");
          return;
        case "EmphasisMark":
        case "StrikethroughMark":
          if (!isActive(from)) replace(from, to);
          return;
        case "InlineCode":
          mark(from, to, "cm-lp-code");
          if (!isActive(from)) for (const c of node.getChildren("CodeMark")) replace(c.from, c.to);
          return false;
        case "Link": {
          if (isActive(from)) return;
          const marks = node.getChildren("LinkMark");
          const url = child(node, "URL");
          if (marks.length < 2 || !url) return; // link de referência: fica como está
          const textFrom = marks[0].to;
          const textTo = marks[1].from;
          const href = safeHref(doc.sliceString(url.from, url.to));
          if (href) mark(textFrom, textTo, "cm-lp-link", { "data-href": href, title: href });
          else mark(textFrom, textTo, "cm-lp-link-unsafe", { title: "Link bloqueado: endereço inseguro" });
          replace(from, textFrom);
          replace(textTo, to);
          return;
        }
        case "Image": {
          if (isActive(from)) return false;
          const url = child(node, "URL");
          const marks = node.getChildren("LinkMark");
          const raw = url ? doc.sliceString(url.from, url.to) : "";
          const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : "";
          const href = safeHref(raw);
          const safe = !!href && !/^(mailto:|#)/i.test(href);
          replace(from, to, Decoration.replace({ widget: new ImageWidget(raw.trim(), alt, safe, ref) }));
          return false;
        }
        case "Blockquote": {
          const first = doc.lineAt(from);
          const callout = CALLOUT_LINE.exec(first.text);
          const raw = blockActive(from, to);
          const last = doc.lineAt(to).number;
          for (let n = first.number; n <= last; n++) {
            const line = doc.line(n);
            if (callout) lineDeco(line.from, `cm-lp-callout${n === first.number ? " cm-lp-callout-first" : ""}`, { "data-callout": callout[2].toLowerCase() });
            else lineDeco(line.from, "cm-lp-quote");
            if (raw || !line.text.trimStart().startsWith(">")) continue;
            if (callout && n === first.number) {
              replace(line.from, line.from + callout[0].length, Decoration.replace({ widget: new CalloutTypeWidget(callout[2].toLowerCase()) }));
            } else {
              const qm = /^\s*>\s?/.exec(line.text)!;
              replace(line.from, line.from + qm[0].length);
            }
          }
          return;
        }
        case "QuoteMark":
          return;
        case "ListMark": {
          if (isActive(from)) return;
          const item = node.parent;
          if (item && item.getChild("Task")) return; // a caixa assume
          const text = doc.sliceString(from, to);
          if (/^[-*+]$/.test(text)) {
            const end = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
            replace(from, end, Decoration.replace({ widget: new BulletWidget() }));
          }
          return;
        }
        case "TaskMarker": {
          const checked = /x/i.test(doc.sliceString(from, to));
          if (checked) lineDeco(from, "cm-lp-task-done");
          if (isActive(from)) return;
          const listMark = node.parent?.parent?.getChild("ListMark");
          if (listMark) replace(listMark.from, from);
          const end = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          replace(from, end, Decoration.replace({ widget: new CheckboxWidget(checked) }));
          return;
        }
        case "FencedCode": {
          const raw = blockActive(from, to);
          const firstLine = doc.lineAt(from);
          const lastLine = doc.lineAt(to);
          const info = child(node, "CodeInfo");
          const lang = info ? doc.sliceString(info.from, info.to) : "";
          for (let n = firstLine.number; n <= lastLine.number; n++) lineDeco(doc.line(n).from, "cm-lp-codeblock");
          lineDeco(firstLine.from, "cm-lp-fence");
          const closes = lastLine.number > firstLine.number && /^\s*(```|~~~)/.test(lastLine.text);
          if (closes) lineDeco(lastLine.from, "cm-lp-fence");
          if (!raw) {
            replace(firstLine.from, firstLine.to);
            if (closes) replace(lastLine.from, lastLine.to);
          }
          const text = child(node, "CodeText");
          if (text) {
            const code = doc.sliceString(text.from, text.to);
            for (const t of highlightCode(code, lang)) mark(text.from + t.from, text.from + t.to, `cm-lp-tok-${t.kind}`);
          }
          return false;
        }
        case "Table": {
          if (blockActive(from, to)) return false;
          const start = doc.lineAt(from).from;
          const end = doc.lineAt(to).to;
          replace(start, end, Decoration.replace({ widget: new TableWidget(doc.sliceString(start, end), ref), block: true }));
          return false;
        }
        case "HorizontalRule":
          lineDeco(from, "cm-lp-hr");
          if (!isActive(from)) replace(from, to);
          return;
      }
      return;
    },
  });

  return Decoration.set(out, true);
}

function decorationsField(ref: HandlersRef) {
  return StateField.define<DecorationSet>({
    create: (state) => build(state, ref),
    update(deco, tr) {
      if (
        tr.docChanged ||
        tr.selection ||
        tr.effects.some((e) => e.is(refresh)) ||
        syntaxTree(tr.state) !== syntaxTree(tr.startState)
      ) {
        return build(tr.state, ref);
      }
      return deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

/** Resolve os wikilinks visíveis em segundo plano e redesenha quando a resposta chega (link quebrado marcado). */
function resolutionPlugin(ref: HandlersRef) {
  return ViewPlugin.define((view) => {
    let destroyed = false;
    let pending = false;
    const scan = () => {
      const resolver = ref.current.resolver;
      if (!resolver) return;
      const targets = new Set<string>();
      for (const m of findWikilinks(view.state.doc.toString())) if (!m.embed && resolver.peek(m.target) === undefined) targets.add(m.target);
      for (const t of targets) {
        resolver.resolve(t).then(
          () => {
            if (destroyed || pending) return;
            pending = true;
            queueMicrotask(() => {
              pending = false;
              if (!destroyed) view.dispatch({ effects: refresh.of(null) });
            });
          },
          () => undefined,
        );
      }
    };
    queueMicrotask(scan);
    return {
      update(u) {
        if (u.docChanged) scan();
      },
      destroy() {
        destroyed = true;
      },
    };
  });
}

/** Clique em link externo renderizado (texto do link com `data-href` já validado). */
const linkClicks = (ref: HandlersRef) =>
  EditorView.domEventHandlers({
    mousedown(event) {
      const el = (event.target as HTMLElement | null)?.closest?.<HTMLElement>(".cm-lp-link, .cm-lp-link-unsafe");
      if (!el || event.button > 0) return false;
      event.preventDefault();
      const href = el.dataset.href;
      if (!href || !el.classList.contains("cm-lp-link")) return true;
      if (isExternalHref(href) || /^mailto:/i.test(href)) openExternal(ref.current, href);
      else if (!href.startsWith("#")) {
        // Link markdown para outra nota (`[texto](nota.md)`): segue como wikilink.
        let target = href.split(/[?#]/)[0];
        try {
          target = decodeURIComponent(target);
        } catch {
          /* mantém */
        }
        const section = href.includes("#") ? href.slice(href.indexOf("#") + 1) || null : null;
        void followWikilink(ref.current, { target: target.replace(/\.md$/i, ""), section, alias: null });
      }
      return true;
    },
  });

const theme = EditorView.baseTheme({
  // Live preview usa a fonte de leitura (como o Obsidian); o modo fonte segue monoespaçado.
  "&.cm-editor .cm-scroller": { fontFamily: "var(--font-sans)" },
  ".cm-lp-h1": { fontSize: "1.6em", fontWeight: "700", lineHeight: "1.4" },
  ".cm-lp-h2": { fontSize: "1.35em", fontWeight: "700", lineHeight: "1.4" },
  ".cm-lp-h3": { fontSize: "1.15em", fontWeight: "600" },
  ".cm-lp-h4, .cm-lp-h5, .cm-lp-h6": { fontWeight: "600" },
  ".cm-lp-strong": { fontWeight: "700" },
  ".cm-lp-em": { fontStyle: "italic" },
  ".cm-lp-strike": { textDecoration: "line-through" },
  ".cm-lp-code": { fontFamily: "var(--font-mono)", fontSize: "0.9em", background: "var(--input-bg)", borderRadius: "var(--radius-xs)" },
  ".cm-lp-link": { color: "var(--accent-wikilink-fg)", textDecoration: "underline", cursor: "pointer" },
  ".cm-lp-link-unsafe": { color: "var(--muted-foreground)", textDecoration: "line-through", cursor: "not-allowed" },
  ".cm-lp-wikilink": { color: "var(--accent-wikilink-fg)", textDecoration: "none", cursor: "pointer", borderRadius: "var(--radius-xs)" },
  ".cm-lp-wikilink:hover": { textDecoration: "underline" },
  ".cm-lp-wikilink.is-unresolved": { opacity: "0.7", textDecoration: "underline dashed" },
  ".cm-lp-bullet": { display: "inline-block", width: "1.2em", color: "var(--accent-primary-fg)" },
  ".cm-lp-task": { margin: "0 0.4em 0 0", verticalAlign: "middle", cursor: "pointer" },
  ".cm-lp-task-done": { color: "var(--muted-foreground)" },
  ".cm-lp-quote": { borderLeft: "3px solid var(--accent-primary)", paddingLeft: "0.8em", color: "var(--muted-foreground)" },
  ".cm-lp-callout": { borderLeft: "3px solid var(--accent-wikilink-fg)", background: "var(--accent-wikilink-bg)", paddingLeft: "0.8em" },
  ".cm-lp-callout-first": { fontWeight: "600" },
  ".cm-lp-callout-type": { fontWeight: "700", marginRight: "0.4em", textTransform: "capitalize" },
  ".cm-lp-codeblock": { fontFamily: "var(--font-mono)", fontSize: "0.9em", background: "var(--input-bg)" },
  ".cm-lp-fence": { color: "var(--muted-foreground)" },
  ".cm-lp-tok-keyword": { color: "var(--accent-primary-fg)", fontWeight: "600" },
  ".cm-lp-tok-string": { color: "var(--accent-canvas-fg)" },
  ".cm-lp-tok-number": { color: "var(--accent-wikilink-fg)" },
  ".cm-lp-tok-comment": { color: "var(--muted-foreground)", fontStyle: "italic" },
  ".cm-lp-table": { borderCollapse: "collapse", margin: "0.4em 0", cursor: "text" },
  ".cm-lp-table th, .cm-lp-table td": { border: "1px solid var(--border)", padding: "4px 10px" },
  ".cm-lp-table th": { background: "var(--panel-bg)" },
  ".cm-lp-embed": { display: "block", border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: "0.4em 0.8em", margin: "0.2em 0" },
  ".cm-lp-embed img": { maxWidth: "100%" },
  ".cm-lp-embed .embed-title": { fontWeight: "600", background: "none", border: "0", padding: "0", color: "var(--accent-wikilink-fg)", cursor: "pointer" },
  ".cm-lp-external-image": { border: "1px dashed var(--border)", background: "none", padding: "0.3em 0.6em", cursor: "pointer", color: "var(--muted-foreground)" },
  ".cm-lp-blocked-image": { color: "var(--muted-foreground)" },
  ".cm-lp-hr": { borderBottom: "1px solid var(--border)" },
  ".cm-lp-frontmatter": { color: "var(--muted-foreground)", fontFamily: "var(--font-mono)", fontSize: "0.85em" },
});

/**
 * Markdown GFM sem HTML: como no modo leitura (`html: false`), HTML do autor é texto. Sem isso, um `<img …>` abre
 * um bloco HTML que engole as linhas seguintes e o live preview divergiria da leitura.
 */
export function markdownSyntax(): Extension {
  return markdown({ base: markdownLanguage, extensions: [{ remove: ["HTMLBlock", "HTMLTag"] }] });
}

/** Extensão do live preview. Use com `markdownSyntax()` (GFM: tabelas e tarefas; sem HTML). */
export function livePreview(ref: HandlersRef): Extension {
  return [decorationsField(ref), resolutionPlugin(ref), linkClicks(ref), theme];
}
