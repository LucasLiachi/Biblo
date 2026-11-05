import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { BacklinksPanel } from "./BacklinksPanel";

afterEach(() => {
  cleanup();
});

describe("BacklinksPanel (ED-T05 — CA2)", () => {
  it("lista quem linka (backlinks) e as menções sem link da nota aberta", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();

    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} onOpenNote={onOpenNote} />);

    // Backlinks da nota Embeddings vetoriais: Arquitetura Transformer e Índices vetoriais (pgvector)
    const backlinksList = await screen.findByRole("list", { name: /links recebidos/i });
    expect(within(backlinksList).getByText("Arquitetura Transformer")).toBeTruthy();
    expect(within(backlinksList).getByText("Índices vetoriais (pgvector)")).toBeTruthy();

    // Menções não linkadas: Retrieval-Augmented Generation cita "embeddings vetoriais"
    const mentionsList = await screen.findByRole("list", { name: /menções sem link/i });
    expect(within(mentionsList).getByText("Retrieval-Augmented Generation")).toBeTruthy();
    expect(within(mentionsList).getByText(/Recupera trechos por embeddings vetoriais/i)).toBeTruthy();

    // Clicar em um backlink navega para a nota
    fireEvent.click(within(backlinksList).getByRole("button", { name: /Arquitetura Transformer/i }));
    expect(onOpenNote).toHaveBeenCalledWith(FIXTURE_IDS.transformers);
  });

  it("clicar em 'Linkar' numa menção cria o wikilink, salva uma revisão manual e move para backlinks (CA2)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onLinked = vi.fn();

    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} onLinked={onLinked} />);

    const mentionsList = await screen.findByRole("list", { name: /menções sem link/i });
    const linkBtn = within(mentionsList).getByRole("button", { name: /linkar/i });
    fireEvent.click(linkBtn);

    // Deve ter chamado PATCH /notes/note-rag salvando uma revisão manual
    await waitFor(() => {
      const patchCalls = mock.calls.filter((c) => c.method === "PATCH" && c.path === `/notes/${FIXTURE_IDS.rag}`);
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0].body.save.type).toBe("manual");
      expect(patchCalls[0].body.body).toMatch(/\[\[Embeddings vetoriais(\|embeddings vetoriais)?\]\]/);
    });

    expect(onLinked).toHaveBeenCalledTimes(1);

    // Agora Retrieval-Augmented Generation aparece na lista de backlinks e não mais em menções
    const backlinksList = await screen.findByRole("list", { name: /links recebidos/i });
    await waitFor(() => {
      expect(within(backlinksList).getByText("Retrieval-Augmented Generation")).toBeTruthy();
    });
    expect(screen.queryByRole("list", { name: /menções sem link/i })).toBeNull();
  });
});
