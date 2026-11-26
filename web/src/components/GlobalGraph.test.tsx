import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { AttachmentsView } from "./AttachmentsView";
import { GlobalGraph } from "./GlobalGraph";
import { suggestTags, TagsPanel } from "./TagsPanel";

afterEach(() => {
  cleanup();
});

describe("ED-T09 — GlobalGraph, TagsPanel e AttachmentsView", () => {
  it("GlobalGraph carrega o grafo global e filtra por biblioteca, área e tag", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();

    render(<GlobalGraph api={api} onOpenNote={onOpenNote} />);

    const nodesList = await screen.findByRole("list", { name: /nós do grafo global/i });
    expect(within(nodesList).getByText("Arquitetura Transformer")).toBeTruthy();
    expect(within(nodesList).getByText("Fluxo de caixa")).toBeTruthy();

    // Filtra pela área ADM
    const areaSelect = screen.getByLabelText(/filtrar por área/i);
    fireEvent.change(areaSelect, { target: { value: "ADM" } });

    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "GET" && c.path.includes("/graph?area=ADM"))).toBe(true);
    });

    await waitFor(() => {
      const updatedList = screen.getByRole("list", { name: /nós do grafo global/i });
      expect(within(updatedList).queryByText("Arquitetura Transformer")).toBeNull();
      expect(within(updatedList).getByText("Fluxo de caixa")).toBeTruthy();
    });

    // Clicar em um nó abre a nota correspondente
    const updatedList = screen.getByRole("list", { name: /nós do grafo global/i });
    fireEvent.click(within(updatedList).getByRole("button", { name: /Fluxo de caixa/i }));
    expect(onOpenNote).toHaveBeenCalledWith(FIXTURE_IDS.cashFlow);
  });

  it("TagsPanel lista tags com contagem, filtra e sugere autocomplete de #tag", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onSelectTag = vi.fn();

    render(<TagsPanel api={api} libraryId={FIXTURE_IDS.secondBrain} onSelectTag={onSelectTag} />);

    const tagList = await screen.findByRole("list", { name: /lista de tags/i });
    expect(within(tagList).getByText("#ia")).toBeTruthy();
    expect(within(tagList).getByText("#rag")).toBeTruthy();

    // Filtra por "rag"
    const filterInput = screen.getByLabelText(/filtrar tags/i);
    fireEvent.change(filterInput, { target: { value: "rag" } });

    expect(within(tagList).getByText("#rag")).toBeTruthy();
    expect(within(tagList).queryByText("#financas")).toBeNull();

    // Clicar na tag #rag seleciona a tag e carrega as notas associadas
    fireEvent.click(within(tagList).getByRole("button", { name: /#rag/i }));
    expect(onSelectTag).toHaveBeenCalledWith("rag");
    expect(await screen.findByText("Retrieval-Augmented Generation")).toBeTruthy();

    // Função de autocomplete de #tag
    const suggestions = suggestTags(
      [
        { name: "ia", count: 5 },
        { name: "ingles", count: 1 },
        { name: "rag", count: 2 },
      ],
      "#i",
    );
    expect(suggestions.map((s) => s.name)).toEqual(["ia", "ingles"]);
  });

  it("AttachmentsView busca anexos, mostra pré-visualização e lista onde cada anexo é usado", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();

    render(<AttachmentsView api={api} libraryId={FIXTURE_IDS.secondBrain} onOpenNote={onOpenNote} />);

    const attList = await screen.findByRole("list", { name: /lista de anexos/i });
    expect(within(attList).getByText("diagrama-transformers.png")).toBeTruthy();
    expect(within(attList).getByText("artigo-attention.pdf")).toBeTruthy();

    // Mostra onde diagrama-transformers.png é usado (Arquitetura Transformer)
    expect(within(attList).getByText("Arquitetura Transformer")).toBeTruthy();

    // Seleciona diagrama-transformers.png para ver pré-visualização
    fireEvent.click(within(attList).getByRole("button", { name: /pré-visualizar diagrama-transformers\.png/i }));
    const previewImg = await screen.findByRole("img", { name: /diagrama-transformers\.png/i });
    expect(previewImg.getAttribute("src")).toContain(`/attachments/${FIXTURE_IDS.attachmentPng}`);

    // Busca por "attention"
    const searchInput = screen.getByLabelText(/buscar anexos/i);
    fireEvent.change(searchInput, { target: { value: "attention" } });

    await waitFor(() => {
      const updatedAttList = screen.getByRole("list", { name: /lista de anexos/i });
      expect(within(updatedAttList).queryByText("diagrama-transformers.png")).toBeNull();
      expect(within(updatedAttList).getByText("artigo-attention.pdf")).toBeTruthy();
    });
  });
});

describe("ED-T09 — correções da revisão", () => {
  it("GlobalGraph limita o número de nós renderizados", async () => {
    const { MAX_GRAPH_NODES } = await import("./GlobalGraph");
    const nodes = Array.from({ length: MAX_GRAPH_NODES + 50 }, (_, i) => ({
      id: `n${i}`, title: `Nó ${i}`, note_id: `n${i}`, unresolved: false, area: null,
    }));
    const api = {
      libraries: { list: async () => [] },
      taxonomy: { get: async () => ({ areas: [] }) },
      tags: { list: async () => [] },
      graph: { global: async () => ({ nodes, edges: [], center: null, depth: null }) },
    } as never;
    render(<GlobalGraph api={api} />);
    const list = await screen.findByRole("list", { name: /nós do grafo global/i });
    expect(within(list).getAllByRole("listitem").length).toBe(MAX_GRAPH_NODES);
    expect(screen.getByRole("status").textContent).toContain("Mostrando");
  });

  it("pede ao servidor só as notas mais ligadas e avisa o corte do servidor (D7)", async () => {
    const { MAX_GRAPH_NODES } = await import("./GlobalGraph");
    const global = vi.fn(async () => ({
      nodes: [{ id: "note:a", title: "A", note_id: "a", unresolved: false, area: null }],
      edges: [],
      center: null,
      depth: null,
      total_notes: 4000,
      truncated: true,
    }));
    const api = {
      libraries: { list: async () => [] },
      taxonomy: { get: async () => ({ areas: [] }) },
      tags: { list: async () => [] },
      graph: { global },
    } as never;
    render(<GlobalGraph api={api} />);
    await screen.findByRole("list", { name: /nós do grafo global/i });
    expect(global).toHaveBeenCalledWith(expect.objectContaining({ limit: MAX_GRAPH_NODES }));
    expect(screen.getByRole("status").textContent).toContain("de 4000");
  });

  it("AttachmentsView recusa upload acima de 50 MB e mostra erro de falha no upload", async () => {
    const upload = vi.fn().mockRejectedValue(new Error("falhou"));
    const api = { attachments: { list: async () => [], upload, url: (id: string) => `/a/${id}` } } as never;
    render(<AttachmentsView api={api} libraryId="l" />);
    await screen.findByRole("list", { name: /lista de anexos/i });
    const input = screen.getByLabelText("Enviar anexo", { selector: "input" });
    const big = new File(["x"], "grande.bin");
    Object.defineProperty(big, "size", { value: 50 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [big] } });
    expect((await screen.findByRole("alert")).textContent).toContain("50 MB");
    expect(upload).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File(["x"], "ok.png")] } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("falhou"));
  });

  it("AttachmentsView não abre tipos ativos (HTML/SVG)", async () => {
    const att = (id: string, name: string, mime: string) => ({ id, name, mime, size: 10, used_by: [] });
    const items = [att("1", "a.svg", "image/svg+xml"), att("2", "b.html", "text/html")];
    const api = { attachments: { list: async () => items, upload: vi.fn(), url: (id: string) => `/a/${id}` } } as never;
    render(<AttachmentsView api={api} libraryId="l" />);
    for (const n of ["a.svg", "b.html"]) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(`pré-visualizar ${n.replace(".", "\\.")}`, "i") }));
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByText(/não pode ser aberto/i)).toBeTruthy();
    }
  });
});
