/**
 * Apoio para testar o CodeMirror em jsdom (só testes). O jsdom não mede layout: o CodeMirror pede
 * retângulos de `Range` e de elementos, que aqui devolvem zero.
 */
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

let patched = false;
export function patchJsdomForCodeMirror() {
  if (patched || typeof document === "undefined") return;
  patched = true;
  const zero = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
  const rects = () => Object.assign([zero], { item: () => zero }) as unknown as DOMRectList;
  const proto = Range.prototype as unknown as Record<string, unknown>;
  proto.getBoundingClientRect ??= () => zero;
  proto.getClientRects ??= rects;
  if (!("getClientRects" in Element.prototype)) (Element.prototype as unknown as Record<string, unknown>).getClientRects = rects;
}

/** Cria um EditorView montado no documento com o cursor em `cursor` (padrão: fim). */
export function mountEditor(doc: string, extensions: Extension, cursor = doc.length): EditorView {
  patchJsdomForCodeMirror();
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({ doc, extensions, selection: EditorSelection.cursor(cursor) }),
    parent,
  });
  return view;
}

/** Texto visível de uma linha (1-based) do editor, como o usuário a vê. */
export function lineDom(view: EditorView, line: number): HTMLElement {
  const pos = view.state.doc.line(line).from;
  const { node } = view.domAtPos(pos);
  const el = (node.nodeType === 1 ? (node as HTMLElement) : node.parentElement)!;
  return el.closest(".cm-line") as HTMLElement;
}

export function placeCursor(view: EditorView, pos: number) {
  view.dispatch({ selection: EditorSelection.cursor(pos) });
}

/** Dispara um evento de mouse/teclado nativo (o projeto não tem `@testing-library/dom`). */
export function fire(el: Element, type: "mousedown" | "click", init: MouseEventInit = {}) {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
}

export function key(el: Element, keyName: string, init: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(ev);
  return ev;
}

/** Renderiza um elemento React num contêiner do documento (sem `@testing-library/dom`). */
export async function renderReact(element: import("react").ReactElement) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    container,
    rerender: (next: import("react").ReactElement) => act(async () => root.render(next)),
    act,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
