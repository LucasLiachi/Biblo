/**
 * Atalhos e colagem do editor iguais aos do Obsidian (§ 3.0): Ctrl+B/I/K, Ctrl+Enter (checklist), Tab/Shift+Tab em
 * listas, Alt+↑/↓ move linha; colar URL sobre seleção vira link; colar imagem chama `onPasteImage`.
 * Ctrl+E (fonte/leitura) é do componente, porque também vale no modo leitura, onde não há CodeMirror.
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { indentLess, indentMore, moveLineDown, moveLineUp } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";

import { isExternalHref, safeHref, type LinkResolver } from "../wikilinks";

/** Envolve a seleção com `mark` ou, se ela já está envolvida, tira as marcas (como o Obsidian). */
export function toggleWrap(mark: string): Command {
  return (view) => {
    const { state } = view;
    view.dispatch(
      state.changeByRange((range) => {
        const before = state.sliceDoc(range.from - mark.length, range.from);
        const after = state.sliceDoc(range.to, range.to + mark.length);
        const inner = state.sliceDoc(range.from, range.to);
        if (before === mark && after === mark) {
          return {
            changes: [
              { from: range.from - mark.length, to: range.from },
              { from: range.to, to: range.to + mark.length },
            ],
            range: EditorSelection.range(range.from - mark.length, range.to - mark.length),
          };
        }
        if (inner.length >= 2 * mark.length && inner.startsWith(mark) && inner.endsWith(mark)) {
          return {
            changes: { from: range.from, to: range.to, insert: inner.slice(mark.length, -mark.length) },
            range: EditorSelection.range(range.from, range.to - 2 * mark.length),
          };
        }
        return {
          changes: [
            { from: range.from, insert: mark },
            { from: range.to, insert: mark },
          ],
          range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
        };
      }),
    );
    return true;
  };
}

/** Ctrl+K: `[seleção]()` com o cursor no endereço; se a seleção é uma URL, `[](url)` com o cursor no texto. */
export const insertLink: Command = (view) => {
  const { state } = view;
  view.dispatch(
    state.changeByRange((range) => {
      const inner = state.sliceDoc(range.from, range.to);
      if (inner && isExternalHref(inner.trim()) && !/\s/.test(inner.trim())) {
        const insert = `[](${inner.trim()})`;
        return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + 1) };
      }
      const insert = `[${inner}]()`;
      const cursor = inner ? range.from + inner.length + 3 : range.from + 1;
      return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(cursor) };
    }),
  );
  return true;
};

const LIST_RE = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s)?/;

/** Ctrl+Enter: texto → `- [ ] `, item → item com caixa, caixa aberta ↔ fechada. */
export const toggleChecklist: Command = (view) => {
  const { state } = view;
  const changes: Array<{ from: number; to?: number; insert: string }> = [];
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      const m = LIST_RE.exec(line.text);
      if (!m) {
        const indent = /^\s*/.exec(line.text)![0].length;
        changes.push({ from: line.from + indent, insert: "- [ ] " });
      } else if (!m[4]) {
        changes.push({ from: line.from + m[1].length + m[2].length + m[3].length, insert: "[ ] " });
      } else {
        const at = line.from + m[1].length + m[2].length + m[3].length + 1;
        changes.push({ from: at, to: at + 1, insert: m[4][1] === " " ? "x" : " " });
      }
    }
  }
  view.dispatch(state.update({ changes, scrollIntoView: true }));
  return true;
};

/** Teclas do editor (prioridade alta: vencem as do `defaultKeymap`). */
export function editingKeymap(): Extension {
  return [
    indentUnit.of("\t"),
    Prec.high(
      keymap.of([
        { key: "Mod-b", run: toggleWrap("**") },
        { key: "Mod-i", run: toggleWrap("*") },
        { key: "Mod-k", run: insertLink, preventDefault: true },
        { key: "Mod-Enter", run: toggleChecklist },
        { key: "Tab", run: indentMore, shift: indentLess },
        { key: "Alt-ArrowUp", run: moveLineUp },
        { key: "Alt-ArrowDown", run: moveLineDown },
      ]),
    ),
    // Ctrl+K é do editor (inserir link); a paleta é Ctrl+P. Não deixa o Ctrl+K subir para atalhos globais.
    EditorView.domEventHandlers({
      keydown(event) {
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.code === "KeyK") event.stopPropagation();
        return false;
      },
    }),
  ];
}

export interface PasteHandlers {
  /**
   * Imagem colada. O upload real é ligado no ED-T11; devolva o markdown a inserir (ex.: `![[nome.png]]`) ou nada.
   */
  onPasteImage?: (file: File) => void | string | null | Promise<void | string | null>;
}

export function pasteHandler(ref: { current: PasteHandlers }): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const data = event.clipboardData;
      if (!data) return false;
      const image = Array.from(data.files ?? []).find((f) => f.type.startsWith("image/"));
      if (image && ref.current.onPasteImage) {
        event.preventDefault();
        void Promise.resolve(ref.current.onPasteImage(image)).then((md) => {
          if (!md) return;
          const { from, to } = view.state.selection.main;
          view.dispatch({ changes: { from, to, insert: md }, selection: EditorSelection.cursor(from + md.length) });
        });
        return true;
      }
      const pasted = data.getData("text/plain").trim();
      const { main } = view.state.selection;
      if (main.empty || /\s/.test(pasted) || !isExternalHref(pasted) || !safeHref(pasted)) return false;
      const label = view.state.sliceDoc(main.from, main.to);
      if (label.includes("\n")) return false;
      event.preventDefault();
      const insert = `[${label}](${pasted})`;
      view.dispatch({ changes: { from: main.from, to: main.to, insert }, selection: EditorSelection.cursor(main.from + insert.length) });
      return true;
    },
  });
}

/** Autocomplete de `[[`: títulos (e aliases) da mesma biblioteca, pelo cliente v1. */
export function wikilinkCompletionSource(getResolver: () => LinkResolver | null | undefined) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const match = ctx.matchBefore(/\[\[[^[\]\n|#]*/);
    const resolver = getResolver();
    if (!match || !resolver) return null;
    const query = match.text.slice(2);
    let items;
    try {
      items = await resolver.suggest(query);
    } catch {
      return null;
    }
    if (ctx.aborted) return null;
    const options: Completion[] = items.map((item) => ({
      label: item.alias ?? item.title,
      detail: item.alias ? `alias de ${item.title}` : item.key,
      type: "text",
      apply: (view: EditorView, _c: Completion, from: number, to: number) => {
        const closed = view.state.sliceDoc(to, to + 2) === "]]";
        const insert = `${item.key}${item.alias ? `|${item.alias}` : ""}${closed ? "" : "]]"}`;
        const end = from + insert.length + (closed ? 2 : 0);
        view.dispatch({ changes: { from, to, insert }, selection: EditorSelection.cursor(end) });
      },
    }));
    return { from: match.from + 2, options, filter: false };
  };
}
