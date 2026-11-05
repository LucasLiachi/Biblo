import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiV1, Note } from "../../api/v1";
import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { HealthView } from "./HealthView";

afterEach(() => {
  cleanup();
});

describe("ED-T10 — Saúde do conhecimento (HealthView)", () => {
  it("lista as 6 verificações de saúde na biblioteca second-brain com contagens e notas exatas", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();

    render(<HealthView api={api} initialLibraryId={FIXTURE_IDS.secondBrain} onOpenNote={onOpenNote} />);

    // 1. Notas órfãs: Epistemologia (mesmo que ideias-soltas em rascunhos aponte para [[Epistemologia]])
    const orphansSection = await screen.findByRole("region", { name: /notas órfãs/i });
    expect(within(orphansSection).getByText("Epistemologia")).toBeTruthy();

    // 2. Links quebrados: [[nota-inexistente]] em Arquitetura Transformer
    const brokenSection = screen.getByRole("region", { name: /links quebrados/i });
    expect(within(brokenSection).getByText(/Arquitetura Transformer/i)).toBeTruthy();
    expect(within(brokenSection).getByText(/nota-inexistente/i)).toBeTruthy();

    // 3. Possíveis duplicatas: Retrieval-Augmented Generation e Geração aumentada por recuperação
    const dupSection = screen.getByRole("region", { name: /possíveis duplicatas/i });
    expect(within(dupSection).getByText(/Retrieval-Augmented Generation/i)).toBeTruthy();
    expect(within(dupSection).getByText(/Geração aumentada por recuperação/i)).toBeTruthy();

    // 4. Sem fonte: Liderança situacional
    const missingSourceSection = screen.getByRole("region", { name: /sem fonte/i });
    expect(within(missingSourceSection).getByText("Liderança situacional")).toBeTruthy();

    // 5. Muito longas (> 800 palavras): Phrasal verbs
    const longNotesSection = screen.getByRole("region", { name: /muito longas/i });
    expect(within(longNotesSection).getByText("Phrasal verbs")).toBeTruthy();

    // Clicar em Epistemologia abre a nota correspondente
    fireEvent.click(within(orphansSection).getByRole("button", { name: /abrir Epistemologia/i }));
    expect(onOpenNote).toHaveBeenCalledWith(FIXTURE_IDS.orphan);
  });

  it("detecta notas fora da taxonomia em rascunhos e permite ação de correção (arquivar ou criar alvo)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });

    render(<HealthView api={api} initialLibraryId={FIXTURE_IDS.rascunhos} />);

    const taxonomySection = await screen.findByRole("region", { name: /fora da taxonomia/i });
    expect(within(taxonomySection).getByText("Fora da taxonomia")).toBeTruthy();

    // Ação de arquivar nota problemática
    const archiveBtn = within(taxonomySection).getByRole("button", { name: /arquivar Fora da taxonomia/i });
    fireEvent.click(archiveBtn);

    // Ação destrutiva: nada é enviado antes da confirmação explícita.
    const dialog = await screen.findByRole("dialog");
    expect(mock.calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: /^arquivar$/i }));

    await waitFor(() => {
      expect(
        mock.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/notes/${FIXTURE_IDS.outOfTaxonomy}`)),
      ).toBe(true);
    });
  });
});

function fakeNote(i: number, over: Partial<Note> = {}): Note {
  return {
    id: `n${i}`,
    library_id: "L",
    folder_id: null,
    folder_path: "",
    slug: `nota-${i}`,
    title: `Nota ${i}`,
    status: "ativa",
    area: "TEC",
    subarea: "IA",
    tags: [`t${i}`],
    current_revision: 1,
    content_hash: "h",
    updated_at: "2026-01-01T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    created_by: "humano",
    updated_by: "humano",
    body: "texto",
    frontmatter: { fontes: ["x"] },
    ...over,
  } as unknown as Note;
}

function stubApi(notes: Note[], outgoing: Record<string, unknown[]> = {}) {
  const listCalls: Array<{ offset?: number; limit?: number }> = [];
  const api = {
    libraries: { list: async () => [{ id: "L", name: "Lib" }] },
    taxonomy: { get: async () => ({ areas: [{ code: "TEC", subareas: [{ code: "IA" }] }] }) },
    notes: {
      list: async (q: { offset?: number; limit?: number }) => {
        listCalls.push(q);
        const o = q.offset ?? 0;
        return { items: notes.slice(o, o + (q.limit ?? notes.length)), total: notes.length };
      },
      get: async (id: string) => notes.find((n) => n.id === id)!,
      archive: vi.fn(),
    },
    links: { outgoing: async (id: string) => ({ note_id: id, outgoing: outgoing[id] ?? [] }) },
  } as unknown as ApiV1;
  return { api, listCalls };
}

describe("ED-T10 — correções da revisão", () => {
  it("pagina todas as notas, não só as 200 primeiras", async () => {
    const notes = Array.from({ length: 450 }, (_, i) => fakeNote(i, { frontmatter: i === 449 ? {} : { fontes: ["x"] } }));
    const { api, listCalls } = stubApi(notes);
    render(<HealthView api={api} initialLibraryId="L" />);
    const sec = await screen.findByRole("region", { name: /sem fonte/i });
    await waitFor(() => expect(within(sec).getByText("Nota 449")).toBeTruthy());
    expect(listCalls.map((c) => c.offset ?? 0)).toEqual([0, 200, 400]);
  });

  it("usa os links do servidor: wikilink em código não é link quebrado", async () => {
    const notes = [fakeNote(1, { body: "`[[fantasma]]`" }), fakeNote(2, { body: "[[real-quebrado]]" })];
    const { api } = stubApi(notes, {
      n2: [{ target_key: "real-quebrado", section: null, alias: null, target_note_id: null, target_title: null }],
    });
    render(<HealthView api={api} initialLibraryId="L" />);
    const sec = await screen.findByRole("region", { name: /links quebrados/i });
    await waitFor(() => expect(within(sec).getByText(/real-quebrado/)).toBeTruthy());
    expect(within(sec).queryByText(/fantasma/)).toBeNull();
  });

  it("agrupa duplicatas por chave (3 notas iguais geram 2 pares, não 3)", async () => {
    const notes = [1, 2, 3].map((i) => fakeNote(i, { tags: ["a", "b"] }));
    const { api } = stubApi(notes);
    render(<HealthView api={api} initialLibraryId="L" />);
    expect(await screen.findByText(/Possíveis duplicatas \(2\)/)).toBeTruthy();
  });
});
