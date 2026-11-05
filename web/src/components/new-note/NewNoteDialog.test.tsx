import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { NewNoteDialog } from "./NewNoteDialog";

afterEach(() => {
  cleanup();
});

describe("NewNoteDialog (ED-T06 — CA12)", () => {
  it("cria uma nova nota na pasta escolhida com área e subárea válidas (CA12)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onCreated = vi.fn();

    render(
      <NewNoteDialog
        libraryId={FIXTURE_IDS.secondBrain}
        defaultFolderId={FIXTURE_IDS.folderTecIa}
        api={api}
        onCreated={onCreated}
      />,
    );

    const titleInput = await screen.findByLabelText(/título da nota/i);
    fireEvent.change(titleInput, { target: { value: "Grafos de Conhecimento" } });

    const areaSelect = screen.getByLabelText(/grande área/i) as HTMLSelectElement;
    const subareaSelect = screen.getByLabelText(/subárea/i) as HTMLSelectElement;
    fireEvent.change(areaSelect, { target: { value: "TEC" } });
    fireEvent.change(subareaSelect, { target: { value: "IA" } });

    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
    });

    const createdNote = onCreated.mock.calls[0][0];
    expect(createdNote.title).toBe("Grafos de Conhecimento");
    expect(createdNote.folder_id).toBe(FIXTURE_IDS.folderTecIa);
    expect(createdNote.area).toBe("TEC");
    expect(createdNote.subarea).toBe("IA");
  });

  it("importa dois arquivos .md com um anexo na pasta escolhida e resolve wikilinks entre eles (CA12)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onImported = vi.fn();

    render(
      <NewNoteDialog
        libraryId={FIXTURE_IDS.secondBrain}
        defaultFolderId={FIXTURE_IDS.folderTecIa}
        initialTab="import"
        api={api}
        onImported={onImported}
      />,
    );

    const mdA = new File(
      [
        [
          "---",
          "id_criacao: 202611041000",
          "tipo: permanente",
          "fontes: [https://example.org/a]",
          "tags: [ia]",
          "---",
          "# Conceito Alfa",
          "Conecta com [[Conceito Beta]] e usa ![[esquema-alfa.png]].",
        ].join("\n"),
      ],
      "2026-11-04_TEC_IA_CORE_conceito-alfa_v01.md",
      { type: "text/markdown" },
    );

    const mdB = new File(
      [
        [
          "---",
          "id_criacao: 202611041001",
          "tipo: permanente",
          "fontes: [https://example.org/b]",
          "tags: [ia]",
          "---",
          "# Conceito Beta",
          "Referencia [[Conceito Alfa]].",
        ].join("\n"),
      ],
      "2026-11-04_TEC_IA_CORE_conceito-beta_v01.md",
      { type: "text/markdown" },
    );

    const attachment = new File(["PNG-DATA"], "esquema-alfa.png", { type: "image/png" });

    const mdInput = await screen.findByLabelText(/arquivos markdown/i);
    const attInput = screen.getByLabelText(/anexos/i);

    fireEvent.change(mdInput, { target: { files: [mdA, mdB] } });
    fireEvent.change(attInput, { target: { files: [attachment] } });

    fireEvent.click(screen.getByRole("button", { name: /importar arquivos/i }));

    await waitFor(() => {
      expect(onImported).toHaveBeenCalledTimes(1);
    });

    const report = onImported.mock.calls[0][0];
    expect(report.created).toHaveLength(2);
    expect(report.attachments).toHaveLength(1);
    expect(report.broken_links).toHaveLength(0);
    expect(report.errors).toHaveLength(0);
    expect(report.attachments[0].used_by.map((n: { title: string }) => n.title)).toContain("Conceito Alfa");
  });
});
