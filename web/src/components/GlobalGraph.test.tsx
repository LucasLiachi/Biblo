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
