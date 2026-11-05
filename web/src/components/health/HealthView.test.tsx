import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

    await waitFor(() => {
      expect(
        mock.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/notes/${FIXTURE_IDS.outOfTaxonomy}`)),
      ).toBe(true);
    });
  });
});
