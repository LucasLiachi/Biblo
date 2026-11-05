import { CompletionContext, type Completion } from "@codemirror/autocomplete";
import { markdownSyntax } from "./index";
import { EditorSelection } from "@codemirror/state";
import { runScopeHandlers, type EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { createV1LinkResolver } from "../wikilinks";
import { editingKeymap, pasteHandler, wikilinkCompletionSource, type PasteHandlers } from "./commands";
import { mountEditor } from "./testing";

let views: EditorView[] = [];
afterEach(() => {
  views.forEach((v) => (v.destroy(), v.dom.parentElement?.remove()));
  views = [];
});

function editor(doc: string, anchor: number, head = anchor, paste: PasteHandlers = {}) {
  const view = mountEditor(doc, [markdownSyntax(), editingKeymap(), pasteHandler({ current: paste })]);
  view.dispatch({ selection: EditorSelection.range(anchor, head) });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) {
  const ev = new KeyboardEvent("keydown", { key, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, bubbles: true, cancelable: true });
  return runScopeHandlers(view, ev, "editor");
}

const text = (v: EditorView) => v.state.doc.toString();
const sel = (v: EditorView) => v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);

describe("atalhos do Obsidian (CA11, § 3.0)", () => {
  it("Ctrl+B e Ctrl+I envolvem e, de novo, desfazem", () => {
    const v = editor("um texto", 3, 8);
    expect(press(v, "b", { ctrl: true })).toBe(true);
    expect(text(v)).toBe("um **texto**");
    expect(sel(v)).toBe("texto");
    press(v, "b", { ctrl: true });
    expect(text(v)).toBe("um texto");
    press(v, "i", { ctrl: true });
    expect(text(v)).toBe("um *texto*");
  });

  it("Ctrl+B sem seleção põe o cursor entre as marcas", () => {
    const v = editor("a ", 2);
    press(v, "b", { ctrl: true });
    expect(text(v)).toBe("a ****");
    expect(v.state.selection.main.head).toBe(4);
  });

  it("Ctrl+K cria link markdown com a seleção (ou com a URL selecionada)", () => {
    const v = editor("veja o site", 7, 11);
    press(v, "k", { ctrl: true });
    expect(text(v)).toBe("veja o [site]()");
    expect(v.state.selection.main.head).toBe(14);
    const w = editor("https://example.org", 0, 19);
    press(w, "k", { ctrl: true });
    expect(text(w)).toBe("[](https://example.org)");
    expect(w.state.selection.main.head).toBe(1);
  });

  it("Ctrl+Enter alterna o checklist da linha", () => {
    const v = editor("texto", 2);
    press(v, "Enter", { ctrl: true });
    expect(text(v)).toBe("- [ ] texto");
    press(v, "Enter", { ctrl: true });
    expect(text(v)).toBe("- [x] texto");
    press(v, "Enter", { ctrl: true });
    expect(text(v)).toBe("- [ ] texto");
    const w = editor("  * item", 5);
    press(w, "Enter", { ctrl: true });
    expect(text(w)).toBe("  * [ ] item");
  });

  it("Tab e Shift+Tab indentam e desindentam itens de lista", () => {
    const v = editor("- a\n- b", 6);
    expect(press(v, "Tab")).toBe(true);
    expect(text(v)).toBe("- a\n\t- b");
    press(v, "Tab", { shift: true });
    expect(text(v)).toBe("- a\n- b");
  });

  it("Alt+↑/↓ movem a linha", () => {
    const v = editor("um\ndois\ntrês", 4);
    press(v, "ArrowUp", { alt: true });
    expect(text(v)).toBe("dois\num\ntrês");
    press(v, "ArrowDown", { alt: true });
    press(v, "ArrowDown", { alt: true });
    expect(text(v)).toBe("um\ntrês\ndois");
  });
});

function pasteEvent(data: { text?: string; files?: File[] }) {
  const ev = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(ev, "clipboardData", {
    value: { getData: (t: string) => (t === "text/plain" ? data.text ?? "" : ""), files: data.files ?? [], types: data.text ? ["text/plain"] : ["Files"] },
  });
  return ev;
}

describe("colar", () => {
  it("URL sobre uma seleção vira link", () => {
    const v = editor("leia o artigo", 7, 13);
    v.contentDOM.dispatchEvent(pasteEvent({ text: "https://example.org/a" }));
    expect(text(v)).toBe("leia o [artigo](https://example.org/a)");
  });

  it("URL perigosa ou sem seleção segue o colar normal", () => {
    const v = editor("leia o artigo", 7, 13);
    const ev = pasteEvent({ text: "javascript:alert(1)" });
    v.contentDOM.dispatchEvent(ev);
    expect(text(v)).not.toContain("](javascript:");
  });

  it("imagem chama onPasteImage e insere o markdown devolvido", async () => {
    const onPasteImage = vi.fn(async () => "![[colada.png]]");
    const v = editor("x ", 2, 2, { onPasteImage });
    const file = new File(["abc"], "colada.png", { type: "image/png" });
    const ev = pasteEvent({ files: [file] });
    v.contentDOM.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(onPasteImage).toHaveBeenCalledWith(file);
    await vi.waitFor(() => expect(text(v)).toBe("x ![[colada.png]]"));
  });
});

describe("autocomplete de [[ (CA1)", () => {
  const resolver = () => {
    const mock = createMockApi();
    return createV1LinkResolver(createApiV1({ fetch: mock.fetch, sessionUrl: null }), FIXTURE_IDS.secondBrain);
  };

  it("sugere notas da biblioteca e completa com o slug e ]]", async () => {
    const v = editor("ver [[embed", 11);
    const source = wikilinkCompletionSource(() => resolver());
    const result = await source(new CompletionContext(v.state, 11, true));
    expect(result).not.toBeNull();
    expect(result!.from).toBe(6);
    const opt = result!.options.find((o) => o.label === "Embeddings vetoriais")!;
    expect(opt).toBeDefined();
    (opt.apply as (view: EditorView, c: Completion, from: number, to: number) => void)(v, opt, result!.from, 11);
    expect(text(v)).toBe("ver [[2026-06-11_TEC_IA_CORE_embeddings-vetoriais_v01]]");
    expect(v.state.selection.main.head).toBe(text(v).length);
  });

  it("não duplica ]] já fechado e ignora fora de [[", async () => {
    const v = editor("[[aten]]", 6);
    const result = await wikilinkCompletionSource(() => resolver())(new CompletionContext(v.state, 6, true));
    const opt = result!.options.find((o) => o.label === "Mecanismo de atenção")!;
    (opt.apply as (view: EditorView, c: Completion, from: number, to: number) => void)(v, opt, result!.from, 6);
    expect(text(v)).toMatch(/^\[\[[^\]]+_mecanismo-de-atencao_v01\]\]$/);
    const w = editor("texto", 5);
    expect(await wikilinkCompletionSource(() => resolver())(new CompletionContext(w.state, 5, true))).toBeNull();
  });
});
