import type { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LinkResolver } from "../wikilinks";
import { livePreview, markdownSyntax, type LivePreviewHandlers } from "./index";
import { fire, lineDom, mountEditor, placeCursor } from "./testing";

const DOC = [
  "# Título principal", // 1
  "Texto com **negrito**, *itálico* e [link](https://example.org/a).", // 2
  "Veja [[nota-alvo|o apelido]], [[outra#Seção]] e [[nota-inexistente]].", // 3
  "- [ ] tarefa aberta", // 4
  "- item comum", // 5
  "> [!nota] Atenção", // 6
  "> corpo do callout", // 7
  "", // 8
  "> citação simples", // 9
  "", // 10
  "| a | b |", // 11
  "| --- | --- |", // 12
  "| 1 | **2** |", // 13
  "", // 14
  "```ts", // 15
  "const x = 1; // comentário", // 16
  "```", // 17
  "", // 18
  "![[embutida#Parte]]", // 19
  "![externa](https://example.org/rastreio.png)", // 20
  "[ruim](javascript:alert(1))", // 21
  "fim", // 22
].join("\n");

function fakeResolver(): LinkResolver {
  const ids: Record<string, string | null> = { "nota-alvo": "n1", outra: "n2", "nota-inexistente": null, embutida: "n3" };
  return {
    resolve: vi.fn(async (t: string) => ids[t] ?? null),
    peek: (t: string) => ids[t],
    suggest: vi.fn(async () => []),
    embed: vi.fn(async (target: string) =>
      target === "embutida"
        ? { kind: "note" as const, noteId: "n3", title: "Embutida", markdown: "## Parte\nconteúdo **transcluído** <script>alert(1)</script>" }
        : { kind: "missing" as const, target },
    ),
  };
}

let views: EditorView[] = [];
afterEach(() => {
  views.forEach((v) => (v.destroy(), v.dom.parentElement?.remove()));
  views = [];
});

function setup(cursor?: number) {
  const handlers: { current: LivePreviewHandlers } = {
    current: { resolver: fakeResolver(), onOpenLink: vi.fn(), onCreateFromLink: vi.fn(), onOpenExternal: vi.fn() },
  };
  const view = mountEditor(DOC, [markdownSyntax(), livePreview(handlers)], cursor);
  views.push(view);
  return { view, handlers: handlers.current };
}

const lineStart = (view: EditorView, n: number) => view.state.doc.line(n).from;

describe("live preview (CA11): renderizado fora da linha do cursor", () => {
  it("título sem os # e com estilo de título", () => {
    const { view } = setup();
    const l1 = lineDom(view, 1);
    expect(l1.classList).toContain("cm-lp-h1");
    expect(l1.textContent).toBe("Título principal");
  });

  it("negrito, itálico e link sem a sintaxe; link com href seguro", () => {
    const { view, handlers } = setup();
    const l2 = lineDom(view, 2);
    expect(l2.textContent).toBe("Texto com negrito, itálico e link.");
    expect(l2.querySelector(".cm-lp-strong")?.textContent).toBe("negrito");
    expect(l2.querySelector(".cm-lp-em")?.textContent).toBe("itálico");
    const link = l2.querySelector<HTMLElement>(".cm-lp-link")!;
    expect(link.textContent).toBe("link");
    expect(link.dataset.href).toBe("https://example.org/a");
    fire(link, "mousedown");
    expect(handlers.onOpenExternal).toHaveBeenCalledWith("https://example.org/a");
  });

  it("wikilinks mostram apelido e nota > seção; o quebrado fica marcado", async () => {
    const { view } = setup();
    const links = [...lineDom(view, 3).querySelectorAll<HTMLElement>(".cm-lp-wikilink")];
    expect(links.map((a) => a.textContent)).toEqual(["o apelido", "outra > Seção", "nota-inexistente"]);
    expect(lineDom(view, 3).textContent).not.toContain("[[");
    await vi.waitFor(() =>
      expect(lineDom(view, 3).querySelector(".cm-lp-wikilink.is-unresolved")?.textContent).toBe("nota-inexistente"),
    );
  });

  it("clicar no wikilink abre a nota; no inexistente oferece criar (CA1)", async () => {
    const { view, handlers } = setup();
    const [alvo, outra, quebrado] = lineDom(view, 3).querySelectorAll<HTMLElement>(".cm-lp-wikilink");
    fire(alvo, "mousedown");
    fire(outra, "mousedown");
    await vi.waitFor(() => expect(handlers.onOpenLink).toHaveBeenCalledTimes(2));
    expect(handlers.onOpenLink).toHaveBeenCalledWith("nota-alvo", null);
    expect(handlers.onOpenLink).toHaveBeenCalledWith("outra", "Seção");
    fire(quebrado, "mousedown");
    await vi.waitFor(() => expect(handlers.onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
  });

  it("checklist vira caixa clicável que alterna a fonte", () => {
    const { view } = setup();
    const box = lineDom(view, 4).querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    expect(lineDom(view, 4).textContent).toBe("tarefa aberta");
    fire(box, "mousedown");
    expect(view.state.doc.line(4).text).toBe("- [x] tarefa aberta");
    expect(lineDom(view, 4).querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
  });

  it("lista com marcador renderizado", () => {
    const { view } = setup();
    const l5 = lineDom(view, 5);
    expect(l5.querySelector(".cm-lp-bullet")).not.toBeNull();
    expect(l5.textContent).toBe("•item comum");
  });

  it("callout com tipo e corpo; citação sem o >", () => {
    const { view } = setup();
    const l6 = lineDom(view, 6);
    expect(l6.classList).toContain("cm-lp-callout");
    expect(l6.dataset.callout).toBe("nota");
    expect(l6.querySelector(".cm-lp-callout-type")?.textContent).toBe("Nota");
    expect(l6.textContent).not.toContain("[!nota]");
    expect(lineDom(view, 7).classList).toContain("cm-lp-callout");
    expect(lineDom(view, 7).textContent).toBe("corpo do callout");
    expect(lineDom(view, 9).classList).toContain("cm-lp-quote");
    expect(lineDom(view, 9).textContent).toBe("citação simples");
  });

  it("tabela vira tabela (com o markdown das células renderizado)", () => {
    const { view } = setup();
    const table = view.dom.querySelector("table.cm-lp-table")!;
    expect(table).not.toBeNull();
    expect([...table.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["a", "b"]);
    expect(table.querySelector("td strong")?.textContent).toBe("2");
  });

  it("bloco de código com destaque e sem as cercas", () => {
    const { view } = setup();
    const code = lineDom(view, 16);
    expect(code.classList).toContain("cm-lp-codeblock");
    expect(code.querySelector(".cm-lp-tok-keyword")?.textContent).toBe("const");
    expect(code.querySelector(".cm-lp-tok-comment")?.textContent).toBe("// comentário");
    expect(lineDom(view, 15).textContent).toBe("");
    expect(lineDom(view, 17).textContent).toBe("");
  });

  it("embed de nota é transcluído e sanitizado", async () => {
    const { view } = setup();
    await vi.waitFor(() => expect(lineDom(view, 19).querySelector(".cm-lp-embed strong")?.textContent).toBe("transcluído"));
    expect(lineDom(view, 19).querySelector("script")).toBeNull();
  });

  it("imagem externa só carrega com clique (CA9)", () => {
    const { view } = setup();
    const l20 = lineDom(view, 20);
    expect(l20.querySelector("img:not(.cm-widgetBuffer)")).toBeNull();
    const btn = l20.querySelector<HTMLButtonElement>("button.cm-lp-external-image")!;
    expect(btn.textContent).toContain("example.org");
    fire(btn, "mousedown");
    expect(lineDom(view, 20).querySelector("img:not(.cm-widgetBuffer)")?.getAttribute("src")).toBe("https://example.org/rastreio.png");
  });

  it("link javascript: não vira link (CA9)", () => {
    const { view, handlers } = setup();
    const l21 = lineDom(view, 21);
    expect(l21.querySelector(".cm-lp-link[data-href]")).toBeNull();
    const bad = l21.querySelector<HTMLElement>(".cm-lp-link-unsafe")!;
    expect(bad).not.toBeNull();
    fire(bad, "mousedown");
    expect(handlers.onOpenExternal).not.toHaveBeenCalled();
  });
});

describe("live preview (CA11): sintaxe visível na linha do cursor", () => {
  it("na linha do cursor a fonte aparece crua; as outras continuam renderizadas", () => {
    const { view } = setup();
    placeCursor(view, lineStart(view, 2) + 3);
    expect(lineDom(view, 2).textContent).toBe("Texto com **negrito**, *itálico* e [link](https://example.org/a).");
    expect(lineDom(view, 1).textContent).toBe("Título principal");

    placeCursor(view, lineStart(view, 1) + 2);
    expect(lineDom(view, 1).textContent).toBe("# Título principal");
    expect(lineDom(view, 2).textContent).toBe("Texto com negrito, itálico e link.");

    placeCursor(view, lineStart(view, 3) + 1);
    expect(lineDom(view, 3).textContent).toBe(DOC.split("\n")[2]);
    placeCursor(view, lineStart(view, 4) + 1);
    expect(lineDom(view, 4).textContent).toBe("- [ ] tarefa aberta");
    placeCursor(view, lineStart(view, 6) + 1);
    expect(lineDom(view, 6).textContent).toBe("> [!nota] Atenção");
  });

  it("cursor dentro da tabela mostra a tabela em markdown", () => {
    const { view } = setup();
    placeCursor(view, lineStart(view, 12) + 1);
    expect(view.dom.querySelector("table.cm-lp-table")).toBeNull();
    expect(lineDom(view, 11).textContent).toBe("| a | b |");
  });
});

describe("live preview: link markdown para outra nota", () => {
  it("[texto](nota.md#Seção) segue como wikilink, não abre aba externa", async () => {
    const handlers = { current: { resolver: fakeResolver(), onOpenLink: vi.fn(), onCreateFromLink: vi.fn(), onOpenExternal: vi.fn() } };
    const view = mountEditor("[ver](nota-alvo.md#Parte)\nfim", [markdownSyntax(), livePreview(handlers)]);
    views.push(view);
    fire(lineDom(view, 1).querySelector(".cm-lp-link")!, "mousedown");
    await vi.waitFor(() => expect(handlers.current.onOpenLink).toHaveBeenCalledWith("nota-alvo", "Parte"));
    expect(handlers.current.onOpenExternal).not.toHaveBeenCalled();
  });
});
