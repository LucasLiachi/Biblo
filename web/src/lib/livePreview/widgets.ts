/**
 * Widgets do live preview. Todo conteúdo vindo da nota entra por `textContent` ou pelo renderizador sanitizado
 * (`render.ts`); nada de HTML cru. Cada widget trata os próprios eventos (`ignoreEvent` = true).
 */
import { EditorSelection } from "@codemirror/state";
import { WidgetType, type EditorView } from "@codemirror/view";

import { isExternalHref, wikilinkLabel, type EmbedResult, type LinkResolver, type WikilinkParts } from "../wikilinks";
import { calloutLabel, renderInlineHtml, renderNoteHtml } from "./render";

export interface LivePreviewHandlers {
  /** Resolvedor da biblioteca da nota (cliente v1). Sem ele, os links vão direto para `onOpenLink`. */
  resolver?: LinkResolver | null;
  onOpenLink?: (target: string, section: string | null) => void;
  /** Link para nota inexistente: a criação é ligada por quem usa o editor (ED-T06/T11). */
  onCreateFromLink?: (name: string) => void;
  /** Link externo (http/https/mailto) já validado por `safeHref`. Padrão: nova aba sem referrer. */
  onOpenExternal?: (href: string) => void;
}

export type HandlersRef = { current: LivePreviewHandlers };

/** Abre o wikilink ou, se a nota não existe na biblioteca, oferece criá-la (CA1). */
export async function followWikilink(h: LivePreviewHandlers, parts: WikilinkParts): Promise<void> {
  let id: string | null | undefined = h.resolver?.peek(parts.target);
  if (id === undefined && h.resolver) {
    try {
      id = await h.resolver.resolve(parts.target);
    } catch {
      id = undefined; // sem índice: tenta abrir; quem abre decide
    }
  }
  if (id === null && h.onCreateFromLink) h.onCreateFromLink(parts.target);
  else h.onOpenLink?.(parts.target, parts.section);
}

export function openExternal(h: LivePreviewHandlers, href: string) {
  if (h.onOpenExternal) h.onOpenExternal(href);
  else window.open(href, "_blank", "noopener,noreferrer");
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Botão "carregar imagem externa": a imagem só é pedida ao servidor de fora depois do clique (CA9). */
export function externalImageButton(src: string, alt: string, className: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = `Carregar imagem externa (${hostOf(src)})`;
  btn.title = `A imagem vem de ${hostOf(src)}. Carregar avisa esse servidor que a nota foi aberta.`;
  const load = (e: Event) => {
    e.preventDefault();
    const img = document.createElement("img");
    img.referrerPolicy = "no-referrer";
    img.alt = alt;
    img.src = src;
    btn.replaceWith(img);
  };
  btn.addEventListener("mousedown", load);
  btn.addEventListener("click", load);
  return btn;
}

export class WikilinkWidget extends WidgetType {
  constructor(
    readonly parts: WikilinkParts,
    readonly resolved: boolean | undefined,
    readonly ref: HandlersRef,
  ) {
    super();
  }
  eq(o: WikilinkWidget) {
    return (
      o.parts.target === this.parts.target &&
      o.parts.section === this.parts.section &&
      o.parts.alias === this.parts.alias &&
      o.resolved === this.resolved
    );
  }
  toDOM() {
    const a = document.createElement("a");
    a.className = `cm-lp-wikilink${this.resolved === false ? " is-unresolved" : ""}`;
    a.href = "#";
    a.dataset.wikilink = this.parts.target;
    if (this.parts.section) a.dataset.section = this.parts.section;
    a.textContent = wikilinkLabel(this.parts);
    a.title = this.resolved === false ? `"${this.parts.target}" ainda não existe: clique para criar` : `Abrir ${this.parts.target}`;
    const go = (e: Event) => {
      e.preventDefault();
      void followWikilink(this.ref.current, this.parts);
    };
    a.addEventListener("mousedown", go);
    a.addEventListener("click", (e) => e.preventDefault());
    a.addEventListener("keydown", (e) => e.key === "Enter" && go(e));
    return a;
  }
  ignoreEvent() {
    return true;
  }
}

export class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-lp-task";
    box.checked = this.checked;
    box.setAttribute("aria-label", this.checked ? "Reabrir tarefa" : "Concluir tarefa");
    const toggle = (e: Event) => {
      e.preventDefault();
      let pos = view.posAtDOM(box);
      if (!/^\[[ xX]\]$/.test(view.state.sliceDoc(pos, pos + 3))) {
        const line = view.state.doc.lineAt(pos);
        const idx = line.text.search(/\[[ xX]\]/);
        if (idx < 0) return;
        pos = line.from + idx;
      }
      view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: this.checked ? " " : "x" } });
    };
    box.addEventListener("mousedown", toggle);
    box.addEventListener("click", (e) => e.preventDefault());
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

export class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-bullet";
    s.textContent = "•";
    s.setAttribute("aria-hidden", "true");
    return s;
  }
}

export class CalloutTypeWidget extends WidgetType {
  constructor(readonly type: string) {
    super();
  }
  eq(o: CalloutTypeWidget) {
    return o.type === this.type;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-callout-type";
    s.textContent = calloutLabel(this.type);
    return s;
  }
}

/** Cache de embeds por resolvedor: redesenhos não refazem a busca. */
const embedCache = new WeakMap<LinkResolver, Map<string, Promise<EmbedResult>>>();
export function cachedEmbed(resolver: LinkResolver, target: string, section: string | null): Promise<EmbedResult> {
  let map = embedCache.get(resolver);
  if (!map) embedCache.set(resolver, (map = new Map()));
  const key = `${target.toLowerCase()}#${section ?? ""}`;
  let hit = map.get(key);
  if (!hit) {
    hit = resolver.embed(target, section).catch((): EmbedResult => {
      map!.delete(key);
      return { kind: "missing", target };
    });
    map.set(key, hit);
  }
  return hit;
}

/** Monta o conteúdo de um embed já resolvido (também usado pelo modo leitura). */
export function fillEmbed(container: HTMLElement, result: EmbedResult, h: LivePreviewHandlers, label: string) {
  container.replaceChildren();
  container.dataset.state = result.kind;
  if (result.kind === "image") {
    if (!/^\/api\//.test(result.src)) return; // só anexo do próprio Biblo
    const img = document.createElement("img");
    img.alt = result.alt;
    img.src = result.src;
    container.append(img);
  } else if (result.kind === "note") {
    const head = document.createElement("button");
    head.type = "button";
    head.className = "embed-title";
    head.textContent = label;
    head.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const [target, section] = label.split(" > ");
      h.onOpenLink?.(target, section ?? null);
    });
    const body = document.createElement("div");
    body.className = "embed-body";
    body.innerHTML = renderNoteHtml(result.markdown); // sanitizado (render.ts)
    container.append(head, body);
  } else if (result.kind === "file") {
    const a = document.createElement("a");
    a.className = "embed-file";
    a.textContent = `📎 ${result.name}`;
    if (/^\/api\//.test(result.href)) {
      a.href = result.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    container.append(a);
  } else {
    const miss = document.createElement("span");
    miss.className = "is-unresolved";
    miss.textContent = `${label} (não encontrado)`;
    container.append(miss);
  }
}

export class EmbedWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly section: string | null,
    readonly ref: HandlersRef,
  ) {
    super();
  }
  eq(o: EmbedWidget) {
    return o.target === this.target && o.section === this.section;
  }
  toDOM() {
    const box = document.createElement("span");
    box.className = "cm-lp-embed";
    box.dataset.embed = this.target;
    const label = wikilinkLabel({ target: this.target, section: this.section, alias: null });
    box.textContent = `Carregando ${label}…`;
    const resolver = this.ref.current.resolver;
    if (!resolver) {
      box.textContent = label;
      return box;
    }
    void cachedEmbed(resolver, this.target, this.section).then((r) => {
      fillEmbed(box, r, this.ref.current, label);
      if (r.kind === "missing" && !/\.[a-z0-9]{1,8}$/i.test(this.target)) {
        box.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this.ref.current.onCreateFromLink?.(this.target);
        });
      }
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

export class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly safe: boolean,
    readonly ref: HandlersRef,
  ) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt && o.safe === this.safe;
  }
  toDOM() {
    if (!this.safe) {
      const s = document.createElement("span");
      s.className = "cm-lp-blocked-image";
      s.textContent = "[imagem bloqueada]";
      return s;
    }
    if (isExternalHref(this.src)) return externalImageButton(this.src, this.alt, "cm-lp-external-image");
    let name = this.src.split("/").pop() ?? this.src;
    try {
      name = decodeURIComponent(name);
    } catch {
      /* mantém */
    }
    return new EmbedWidget(name, null, this.ref).toDOM();
  }
  ignoreEvent() {
    return true;
  }
}

export interface TableData {
  header: string[];
  aligns: Array<"left" | "center" | "right" | null>;
  rows: string[][];
}

export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

export function parseTable(lines: string[]): TableData {
  const header = splitRow(lines[0] ?? "");
  const aligns = splitRow(lines[1] ?? "").map((c) =>
    /^:-+:$/.test(c) ? "center" : /^-+:$/.test(c) ? "right" : /^:-+$/.test(c) ? "left" : null,
  );
  return { header, aligns, rows: lines.slice(2).map(splitRow) };
}

export class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly ref: HandlersRef,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  toDOM(view: EditorView) {
    const data = parseTable(this.source.split("\n"));
    const table = document.createElement("table");
    table.className = "cm-lp-table";
    const cell = (tag: "th" | "td", text: string, i: number) => {
      const c = document.createElement(tag);
      c.innerHTML = renderInlineHtml(text); // sanitizado (render.ts)
      if (data.aligns[i]) c.style.textAlign = data.aligns[i]!;
      return c;
    };
    const thead = table.createTHead().insertRow();
    data.header.forEach((h, i) => thead.append(cell("th", h, i)));
    const tbody = table.createTBody();
    for (const row of data.rows) {
      const tr = tbody.insertRow();
      data.header.forEach((_h, i) => tr.append(cell("td", row[i] ?? "", i)));
    }
    // Clicar na tabela leva o cursor para ela (mostra o markdown para editar).
    table.addEventListener("mousedown", (e) => {
      const wiki = (e.target as HTMLElement).closest<HTMLElement>("a.wikilink");
      if (wiki) {
        e.preventDefault();
        void followWikilink(this.ref.current, { target: wiki.dataset.wikilink ?? "", section: wiki.dataset.section ?? null, alias: null });
        return;
      }
      if ((e.target as HTMLElement).closest("a")) return;
      e.preventDefault();
      view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(table)) });
      view.focus();
    });
    return table;
  }
  ignoreEvent() {
    return true;
  }
}
