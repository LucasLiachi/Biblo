import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { fire, key, patchJsdomForCodeMirror, renderReact } from "../lib/livePreview/testing";
import type { OpenDocument } from "../types";
import { MarkdownEditor, modeStorageKey } from "./MarkdownEditor";

// O cliente de arquivos antigo (backlinks, grafo, upload) não entra nestes testes: sem rede.
vi.mock("../api/client", () => ({
  api: {
    links: vi.fn(() => new Promise(() => undefined)),
    graphLocal: vi.fn(() => new Promise(() => undefined)),
    uploadAsset: vi.fn(async () => "acervo/assets/colada.png"),
    assetUrl: (p: string) => `/api/v1/attachments/${encodeURIComponent(p)}/content`,
  },
}));
vi.mock("../lib/mermaid", () => ({ renderMermaid: vi.fn(async () => "<svg></svg>") }));

patchJsdomForCodeMirror();

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => localStorage.clear());
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function doc(content: string, path = "acervo/nota.md"): OpenDocument {
  return { path, name: path.split("/").pop()!, kind: "markdown", content, savedContent: content, etag: "1", state: "saved", revision: 0 };
}

async function setup(content: string, extra: Partial<Parameters<typeof MarkdownEditor>[0]> = {}) {
  const props = {
    doc: doc(content),
    entries: [],
    theme: "dark" as const,
    onChange: vi.fn(),
    onOpenLink: vi.fn(),
    onOpenPath: vi.fn(),
    ...extra,
  };
  const r = await renderReact(<MarkdownEditor {...props} />);
  cleanups.push(r.unmount);
  return { ...r, props };
}

const radio = (c: HTMLElement, label: string) =>
  [...c.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.trim() === label)!;

describe("MarkdownEditor: modos (CA11)", () => {
  it("abre em live preview: o título fora do cursor aparece renderizado", async () => {
    const { container } = await setup("intro\n# Título");
    expect(radio(container, "Live preview").getAttribute("aria-checked")).toBe("true");
    const h1 = container.querySelector(".cm-lp-h1")!;
    expect(h1.textContent).toBe("Título");
  });

  it("modo fonte mostra o markdown cru", async () => {
    const { container, act } = await setup("intro\n# Título");
    await act(async () => fire(radio(container, "Fonte"), "click"));
    expect(container.querySelector(".cm-lp-h1")).toBeNull();
    expect(container.querySelector(".cm-content")?.textContent).toContain("# Título");
  });

  it("Ctrl+E alterna entre edição e leitura, nos dois sentidos", async () => {
    const { container, act } = await setup("intro\n# Título");
    await act(async () => void key(container.querySelector(".cm-content")!, "e", { ctrlKey: true }));
    expect(container.querySelector(".cm-editor")).toBeNull();
    expect(container.querySelector("article.md-preview h1")?.textContent).toBe("Título");
    expect(radio(container, "Leitura").getAttribute("aria-checked")).toBe("true");
    await act(async () => void key(container.querySelector("article.md-preview")!, "e", { ctrlKey: true }));
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    expect(radio(container, "Live preview").getAttribute("aria-checked")).toBe("true");
  });

  it("Ctrl+E volta para o modo de edição em uso (fonte)", async () => {
    const { container, act } = await setup("x");
    await act(async () => fire(radio(container, "Fonte"), "click"));
    await act(async () => void key(container.querySelector(".cm-content")!, "e", { ctrlKey: true }));
    await act(async () => void key(container.querySelector("article.md-preview")!, "e", { ctrlKey: true }));
    expect(radio(container, "Fonte").getAttribute("aria-checked")).toBe("true");
  });

  it("lembra o modo por nota no localStorage", async () => {
    const first = await setup("x", { noteKey: "nota-a" });
    await first.act(async () => fire(radio(first.container, "Leitura"), "click"));
    expect(localStorage.getItem(modeStorageKey("nota-a"))).toBe("reading");
    await first.unmount();
    cleanups.pop();

    const other = await setup("x", { noteKey: "nota-b" });
    expect(radio(other.container, "Live preview").getAttribute("aria-checked")).toBe("true");
    await other.unmount();
    cleanups.pop();

    const again = await setup("x", { noteKey: "nota-a" });
    expect(radio(again.container, "Leitura").getAttribute("aria-checked")).toBe("true");
  });
});

describe("MarkdownEditor com o cliente v1 (CA1, CA9)", () => {
  const v1 = () => {
    const mock = createMockApi();
    return { mock, apiV1: createApiV1({ fetch: mock.fetch, sessionUrl: null }) };
  };

  it("clicar num wikilink para nota inexistente chama onCreateFromLink", async () => {
    const { apiV1 } = v1();
    const onCreateFromLink = vi.fn();
    const { container, props } = await setup("intro\nVer [[Embeddings vetoriais]] e [[nota-inexistente]].", {
      apiV1,
      libraryId: FIXTURE_IDS.secondBrain,
      onCreateFromLink,
    });
    await vi.waitFor(() => expect(container.querySelector(".cm-lp-wikilink.is-unresolved")).not.toBeNull());
    fire(container.querySelector(".cm-lp-wikilink.is-unresolved")!, "mousedown");
    await vi.waitFor(() => expect(onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
    fire(container.querySelectorAll(".cm-lp-wikilink")[0], "mousedown");
    await vi.waitFor(() => expect(props.onOpenLink).toHaveBeenCalledWith("Embeddings vetoriais", null));
  });

  it("nota hostil em live preview: nada executa, nada vira link, imagem externa espera clique", async () => {
    const { apiV1 } = v1();
    const body = (await apiV1.notes.get(FIXTURE_IDS.hostile)).body;
    const { container } = await setup(`\n${body}`, { apiV1, libraryId: FIXTURE_IDS.secondBrain });
    const editor = container.querySelector(".cm-editor")!;
    expect(editor.querySelector("script")).toBeNull();
    expect(editor.querySelector("[onerror]")).toBeNull();
    expect([...editor.querySelectorAll("img")].filter((i) => !i.classList.contains("cm-widgetBuffer"))).toEqual([]);
    expect(editor.querySelector("button.cm-lp-external-image")).not.toBeNull();
    const linkTexts = [...editor.querySelectorAll<HTMLElement>(".cm-lp-link[data-href]")].map((a) => a.dataset.href ?? "");
    expect(linkTexts.filter((h) => /^(javascript|data):/i.test(h))).toEqual([]);
    expect(editor.querySelectorAll(".cm-lp-link-unsafe").length).toBe(2);
  });

  it("colar imagem chama onPasteImage", async () => {
    const onPasteImage = vi.fn(async () => "![[colada.png]]");
    const { container, props } = await setup("x", { onPasteImage });
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    const file = new File(["a"], "colada.png", { type: "image/png" });
    Object.defineProperty(ev, "clipboardData", { value: { files: [file], getData: () => "", types: ["Files"] } });
    container.querySelector(".cm-content")!.dispatchEvent(ev);
    expect(onPasteImage).toHaveBeenCalledWith(file);
    await vi.waitFor(() => expect(props.onChange).toHaveBeenCalledWith("acervo/nota.md", expect.stringContaining("![[colada.png]]")));
  });
});

describe("MarkdownEditor: integração (achados do ED-T04)", () => {
  it("alternar para a leitura e voltar preserva o histórico de desfazer", async () => {
    const { container, act, rerender, props } = await setup("original");
    let v = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    v.dispatch({ changes: { from: 8, insert: " editado" } });
    expect(v.state.doc.toString()).toBe("original editado");
    await rerender(<MarkdownEditor {...props} doc={doc("original editado")} />);
    await act(async () => void key(container.querySelector(".cm-content")!, "e", { ctrlKey: true }));
    await act(async () => void key(container.querySelector("article.md-preview")!, "e", { ctrlKey: true }));
    v = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    expect(v.state.doc.toString()).toBe("original editado");
    undo(v);
    expect(v.state.doc.toString()).toBe("original");
  });

  it("Ctrl+clique no modo fonte segue o link com a seção", async () => {
    const { container, act, props } = await setup("[[Outra#Seção 2]]");
    await act(async () => fire(radio(container, "Fonte"), "click"));
    const spy = vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(3);
    fire(container.querySelector(".cm-content")!, "mousedown", { ctrlKey: true });
    spy.mockRestore();
    await vi.waitFor(() => expect(props.onOpenLink).toHaveBeenCalledWith("Outra", "Seção 2"));
  });

  it("Ctrl+clique no modo fonte em nota inexistente chama onCreateFromLink", async () => {
    const mock = createMockApi();
    const apiV1 = createApiV1({ fetch: mock.fetch, sessionUrl: null });
    const onCreateFromLink = vi.fn();
    const { container, act } = await setup("[[nota-inexistente]]", { apiV1, libraryId: FIXTURE_IDS.secondBrain, onCreateFromLink });
    await act(async () => fire(radio(container, "Fonte"), "click"));
    const spy = vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(3);
    fire(container.querySelector(".cm-content")!, "mousedown", { ctrlKey: true });
    spy.mockRestore();
    await vi.waitFor(() => expect(onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
  });

  it("jumpSection rola o cursor até o cabeçalho cujo slug bate", async () => {
    const content = "# Topo\ntexto\n## Seção 2\nmais";
    const { container, rerender, props } = await setup(content);
    await rerender(<MarkdownEditor {...props} jumpSection={{ section: "secao-2", nonce: 1 }} />);
    const v = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
    expect(v.state.doc.lineAt(v.state.selection.main.head).number).toBe(3);
  });

  it("jumpSection na leitura rola até o título renderizado", async () => {
    const content = "# Topo\n\n## Seção 2\n\nmais";
    const { container, rerender, props, act } = await setup(content);
    await act(async () => fire(radio(container, "Leitura"), "click"));
    const h2 = container.querySelector("article.md-preview h2")!;
    const scroll = vi.fn();
    (h2 as HTMLElement).scrollIntoView = scroll;
    await rerender(<MarkdownEditor {...props} jumpSection={{ section: "Seção 2", nonce: 1 }} />);
    expect(scroll).toHaveBeenCalled();
  });
});
