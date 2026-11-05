import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../api/v1";
import { CommandPalette } from "./CommandPalette";
import { QuickSwitcher } from "./QuickSwitcher";
import { RenameDialog } from "./RenameDialog";
import { SplitView } from "./SplitView";

afterEach(() => {
  cleanup();
});

describe("ED-T07 — RenameDialog (CA5), QuickSwitcher, SplitView e CommandPalette", () => {
  it("mostra a contagem de links afetados via dry_run e só renomeia depois de confirmar (CA5)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onRenamed = vi.fn();
    const onClose = vi.fn();

    // A nota 'attention' é referenciada por 'transformers' e 'rag' (2 links em 2 notas)
    render(
      <RenameDialog
        noteId={FIXTURE_IDS.attention}
        api={api}
        onRenamed={onRenamed}
        onClose={onClose}
      />,
    );

    const titleInput = (await screen.findByLabelText(/novo título/i)) as HTMLInputElement;
    const slugInput = screen.getByLabelText(/novo slug/i) as HTMLInputElement;

    fireEvent.change(titleInput, { target: { value: "Atenção Multi-Cabeça" } });
    fireEvent.change(slugInput, {
      target: { value: "2026-06-10_TEC_IA_CORE_atencao-multi-cabeca_v01" },
    });

    // Deve exibir a prévia de impacto (dry_run) com 2 links em 2 notas afetadas
    expect(await screen.findByText(/2 links serão atualizados/i)).toBeTruthy();
    expect(screen.getByText(/Arquitetura Transformer/i)).toBeTruthy();
    expect(screen.getByText(/Retrieval-Augmented Generation/i)).toBeTruthy();

    // Antes de confirmar, a nota no banco NÃO foi alterada (só dry_run rodou)
    const noteBefore = mock.db.notes.find((n) => n.id === FIXTURE_IDS.attention)!;
    expect(noteBefore.title).toBe("Mecanismo de atenção");
    expect(onRenamed).not.toHaveBeenCalled();

    // Agora confirma a renomeação
    fireEvent.click(screen.getByRole("button", { name: /confirmar renomeação/i }));

    await waitFor(() => {
      expect(onRenamed).toHaveBeenCalledTimes(1);
    });

    const noteAfter = mock.db.notes.find((n) => n.id === FIXTURE_IDS.attention)!;
    expect(noteAfter.title).toBe("Atenção Multi-Cabeça");
    expect(noteAfter.slug).toBe("2026-06-10_TEC_IA_CORE_atencao-multi-cabeca_v01");
  });

  it("QuickSwitcher busca notas por título e abre a selecionada", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onSelectNote = vi.fn();
    const onClose = vi.fn();

    render(<QuickSwitcher api={api} onSelectNote={onSelectNote} onClose={onClose} />);

    const searchInput = screen.getByLabelText(/buscar nota por título/i);
    fireEvent.change(searchInput, { target: { value: "Transformer" } });

    const option = await screen.findByRole("option", { name: /Arquitetura Transformer/i });
    fireEvent.click(option);

    expect(onSelectNote).toHaveBeenCalledWith(
      expect.objectContaining({ id: FIXTURE_IDS.transformers, title: "Arquitetura Transformer" }),
    );
  });

  it("SplitView alterna entre edição + preview e duas notas lado a lado", () => {
    render(
      <SplitView
        primaryTitle="Nota Principal"
        primaryEditor={<div>Editor Principal</div>}
        primaryPreview={<div>Preview Principal</div>}
        secondaryTitle="Nota Secundária"
        secondaryContent={<div>Conteúdo da Segunda Nota</div>}
        initialMode="editor-preview"
      />,
    );

    expect(screen.getByText("Editor Principal")).toBeTruthy();
    expect(screen.getByText("Preview Principal")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /duas notas/i }));
    expect(screen.getByText("Editor Principal")).toBeTruthy();
    expect(screen.getByText("Conteúdo da Segunda Nota")).toBeTruthy();
  });

  it("CommandPalette inclui os novos comandos de gestão do conhecimento", () => {
    const onQuickSwitcher = vi.fn();
    const onRenameNote = vi.fn();
    const onToggleSplit = vi.fn();

    render(
      <CommandPalette
        entries={[]}
        onClose={vi.fn()}
        onOpenPath={vi.fn()}
        onNewNote={vi.fn()}
        onNewDiagram={vi.fn()}
        onNewLibrary={vi.fn()}
        onToggleTheme={vi.fn()}
        onQuickSwitcher={onQuickSwitcher}
        onRenameNote={onRenameNote}
        onToggleSplit={onToggleSplit}
      />,
    );

    const list = screen.getByRole("listbox");
    expect(within(list).getByText(/Quick Switcher/i)).toBeTruthy();
    expect(within(list).getByText(/Renomear ou mover nota/i)).toBeTruthy();
    expect(within(list).getByText(/Alternar divisão lado a lado/i)).toBeTruthy();
  });
});
