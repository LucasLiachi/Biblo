import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { fire, renderReact } from "../lib/livePreview/testing";
import { createV1LinkResolver, type LinkResolver } from "../lib/wikilinks";
import { MarkdownPreview } from "./MarkdownPreview";

vi.mock("../lib/mermaid", () => ({ renderMermaid: vi.fn(async () => "<svg></svg>") }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(note: string | { source: string }, opts: { resolver?: LinkResolver | null } = {}) {
  const mock = createMockApi();
  const api = createApiV1({ fetch: mock.fetch, sessionUrl: null });
  const resolver = opts.resolver === undefined ? createV1LinkResolver(api, FIXTURE_IDS.secondBrain) : opts.resolver;
  const source = typeof note === "string" ? (await api.notes.get(note)).body : note.source;
  const onOpenLink = vi.fn();
  const onCreateFromLink = vi.fn();
  const onToggleTask = vi.fn();
  const r = await renderReact(
    <MarkdownPreview
      source={source}
      library=""
      theme="dark"
      resolver={resolver}
      onOpenLink={onOpenLink}
      onCreateFromLink={onCreateFromLink}
      onToggleTask={onToggleTask}
    />,
  );
  cleanups.push(r.unmount);
  const article = r.container.querySelector("article")!;
  return { ...r, article, mock, onOpenLink, onCreateFromLink, onToggleTask };
}

describe("MarkdownPreview: renderização segura (CA9) com a nota hostil das fixtures", () => {
  for (const mode of ["v1", "cliente antigo"] as const) {
    it(`HTML, javascript: e data: não executam nem viram link (${mode})`, async () => {
      const { article } = await setup(FIXTURE_IDS.hostile, mode === "v1" ? {} : { resolver: null });
      expect(article.querySelector("script")).toBeNull();
      expect(article.querySelector("[onerror], [onclick], [onload]")).toBeNull();
      expect(article.innerHTML).not.toMatch(/<img[^>]*onerror/i);
      const hrefs = [...article.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");
      expect(hrefs.filter((h) => /^\s*(javascript|data|vbscript):/i.test(h))).toEqual([]);
      const anchors = [...article.querySelectorAll("a")].map((a) => a.textContent);
      expect(anchors).not.toContain("clique aqui");
      expect(anchors).not.toContain("dados");
      // O HTML do autor aparece como texto, não como elemento.
      expect(article.textContent).toContain("<script>alert('xss')</script>");
    });

    it(`imagem externa só carrega com clique (${mode})`, async () => {
      const { article } = await setup(FIXTURE_IDS.hostile, mode === "v1" ? {} : { resolver: null });
      expect(article.querySelector('img[src^="https://"]')).toBeNull();
      expect(article.innerHTML).not.toContain('src="https://example.org/rastreio.png"');
      const btn = article.querySelector<HTMLButtonElement>("button.external-image")!;
      expect(btn.textContent).toContain("example.org");
      fire(btn, "click");
      const img = article.querySelector<HTMLImageElement>('img[src="https://example.org/rastreio.png"]')!;
      expect(img).not.toBeNull();
      expect(img.referrerPolicy).toBe("no-referrer");
    });
  }

  it("transclusão de nota hostil também é sanitizada", async () => {
    const resolver: LinkResolver = {
      resolve: async () => "x",
      peek: () => "x",
      suggest: async () => [],
      embed: async () => ({ kind: "note", noteId: "x", title: "X", markdown: "<script>alert(1)</script>\n[a](javascript:alert(1))" }),
    };
    const { article } = await setup({ source: "![[X]]" }, { resolver });
    await vi.waitFor(() => expect(article.querySelector(".md-embed .embed-body")).not.toBeNull());
    expect(article.querySelector("script")).toBeNull();
    expect(article.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

describe("MarkdownPreview: wikilinks e embeds (CA1)", () => {
  it("apelido e #seção no preview; abrir leva a seção", async () => {
    const { article, onOpenLink } = await setup(FIXTURE_IDS.transformers);
    const links = [...article.querySelectorAll<HTMLAnchorElement>("a.wikilink")];
    const alias = links.find((a) => a.textContent === "mecanismo de atenção")!;
    expect(alias).toBeDefined();
    const sec = links.find((a) => a.textContent === "embeddings")!;
    expect(sec.dataset.section).toBe("Definição");
    fire(sec, "click");
    await vi.waitFor(() => expect(onOpenLink).toHaveBeenCalledWith("2026-06-11_TEC_IA_CORE_embeddings-vetoriais_v01", "Definição"));
  });

  it("link para nota inexistente fica marcado e oferece criar", async () => {
    const { article, onCreateFromLink, onOpenLink } = await setup(FIXTURE_IDS.transformers);
    const broken = [...article.querySelectorAll<HTMLAnchorElement>("a.wikilink")].find((a) => a.textContent === "nota-inexistente")!;
    await vi.waitFor(() => expect(broken.classList).toContain("is-unresolved"));
    fire(broken, "click");
    await vi.waitFor(() => expect(onCreateFromLink).toHaveBeenCalledWith("nota-inexistente"));
    expect(onOpenLink).not.toHaveBeenCalled();
  });

  it("embute a imagem anexada pelo cliente v1", async () => {
    const { article } = await setup(FIXTURE_IDS.transformers);
    await vi.waitFor(() =>
      expect(article.querySelector<HTMLImageElement>(".md-embed img")?.getAttribute("src")).toBe(`/api/v1/attachments/${FIXTURE_IDS.attachmentPng}/content`),
    );
  });

  it("transclusão ![[nota#seção]] busca a nota pelo cliente", async () => {
    const { article, mock } = await setup({ source: "Antes\n\n![[Embeddings vetoriais#Definição]]" });
    await vi.waitFor(() => expect(article.querySelector(".md-embed .embed-body")?.textContent).toContain("Um embedding mapeia tokens"));
    expect(article.querySelector(".md-embed .embed-body h2")?.textContent).toBe("Definição");
    expect(mock.calls.some((c) => c.path === `/notes/${FIXTURE_IDS.embeddings}`)).toBe(true);
  });

  it("transclusão que embute a si mesma não entra em laço", async () => {
    const embed = vi.fn(async () => ({ kind: "note" as const, noteId: "self", title: "Eu", markdown: "texto\n\n![[Eu]]" }));
    const resolver: LinkResolver = { resolve: async () => "self", peek: () => "self", suggest: async () => [], embed };
    const { article } = await setup({ source: "![[Eu]]" }, { resolver });
    await vi.waitFor(() => expect(article.querySelectorAll(".embed-body").length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(embed.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

describe("MarkdownPreview: leitura igual ao live preview", () => {
  it("callout, código com destaque e checklist clicável", async () => {
    const { article, onToggleTask } = await setup({ source: "> [!dica] Lembrete\n> corpo\n\n```ts\nconst a = 1;\n```\n\n- [ ] tarefa" }, { resolver: null });
    const callout = article.querySelector<HTMLElement>("blockquote.callout")!;
    expect(callout.dataset.callout).toBe("dica");
    expect(callout.querySelector(".callout-type")?.textContent).toBe("Dica");
    expect(callout.textContent).not.toContain("[!dica]");
    expect(article.querySelector("pre code .tok-keyword")?.textContent).toBe("const");
    fire(article.querySelector("[data-task-line]")!, "click");
    expect(onToggleTask).toHaveBeenCalledWith(7); // linha base 0 da fonte
  });
});
