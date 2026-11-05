import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConflictError, createApiV1, createMockApi, FIXTURE_IDS, type ApiV1 } from "../api/v1";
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
  it("faz dry_run com debounce e trava a confirmação até a prévia do slug atual chegar", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const rename = vi.spyOn(api.notes, "rename");
    render(<RenameDialog noteId={FIXTURE_IDS.attention} api={api} onClose={vi.fn()} />);
    const slugInput = (await screen.findByLabelText(/novo slug/i)) as HTMLInputElement;
    await screen.findByText(/links? (serão|será) atualizados?/i);
    rename.mockClear();

    for (const v of ["a", "ab", "2026-06-10_TEC_IA_CORE_novo-slug_v01"]) {
      fireEvent.change(slugInput, { target: { value: v } });
    }
    const confirm = screen.getByRole("button", { name: /confirmar renomeação/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(rename).not.toHaveBeenCalled();
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename.mock.calls[0][1]).toMatchObject({ dry_run: true, slug: "2026-06-10_TEC_IA_CORE_novo-slug_v01" });
  });

  it("no 409 adota a revisão current, avisa e permite confirmar de novo", async () => {
    const mock = createMockApi();
    const real = createApiV1({ fetch: mock.fetch });
    const calls: Array<{ dry: boolean; rev: number | undefined }> = [];
    let failed = false;
    const api = {
      ...real,
      notes: {
        ...real.notes,
        rename: async (id: string, body: { dry_run?: boolean }, rev?: number) => {
          calls.push({ dry: Boolean(body.dry_run), rev });
          if (!body.dry_run && !failed) {
            failed = true;
            throw new ConflictError("Conflito de revisão.", { number: 42 } as never, rev);
          }
          const fresh = await real.notes.get(id);
          return real.notes.rename(id, body as never, fresh.current_revision);
        },
      },
    } as unknown as ApiV1;
    render(<RenameDialog noteId={FIXTURE_IDS.attention} api={api} onClose={vi.fn()} onRenamed={vi.fn()} />);
    await screen.findByText(/links? (serão|será) atualizados?/i);
    fireEvent.click(screen.getByRole("button", { name: /confirmar renomeação/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/revisão 42/i);
    await waitFor(() => expect(calls.some((c) => c.rev === 42)).toBe(true));
  });

  it("409 com a mesma revisão não entra em laço de dry_run e mantém a confirmação travada", async () => {
    const mock = createMockApi();
    const real = createApiV1({ fetch: mock.fetch });
    const cur = (await real.notes.get(FIXTURE_IDS.attention)).current_revision;
    let dry = 0;
    const api = {
      ...real,
      notes: {
        ...real.notes,
        rename: async (_id: string, body: { dry_run?: boolean }, rev?: number) => {
          if (body.dry_run) dry += 1;
          throw new ConflictError("Conflito de revisão.", { number: cur } as never, rev);
        },
      },
    } as unknown as ApiV1;
    render(<RenameDialog noteId={FIXTURE_IDS.attention} api={api} onClose={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/já é a atual/i);
    await new Promise((r) => setTimeout(r, 1000));
    expect(dry).toBe(1);
    expect((screen.getByRole("button", { name: /confirmar renomeação/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("409 sem current e falha ao recarregar mostra erro e invalida a prévia", async () => {
    const mock = createMockApi();
    const real = createApiV1({ fetch: mock.fetch });
    let gets = 0;
    const api = {
      ...real,
      notes: {
        ...real.notes,
        get: async (id: string, o?: never) => {
          gets += 1;
          if (gets > 1) throw new Error("rede caiu");
          return real.notes.get(id, o);
        },
        rename: async (_id: string, _b: unknown, rev?: number) => {
          throw new ConflictError("Conflito de revisão.", undefined as never, rev);
        },
      },
    } as unknown as ApiV1;
    render(<RenameDialog noteId={FIXTURE_IDS.attention} api={api} onClose={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/recarregá-la/i);
    expect((screen.getByRole("button", { name: /confirmar renomeação/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("QuickSwitcher mostra erro quando a busca falha", async () => {
    const mock = createMockApi();
    const real = createApiV1({ fetch: mock.fetch });
    const api = { ...real, notes: { ...real.notes, list: async () => { throw new Error("rede fora"); } } } as unknown as ApiV1;
    render(<QuickSwitcher api={api} onSelectNote={vi.fn()} onClose={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/rede fora/);
  });

  it("CommandPalette esconde comandos sem handler", () => {
    render(
      <CommandPalette entries={[]} onClose={vi.fn()} onOpenPath={vi.fn()} onNewNote={vi.fn()} onNewDiagram={vi.fn()}
        onNewLibrary={vi.fn()} onToggleTheme={vi.fn()} onQuickSwitcher={vi.fn()} />,
    );
    const list = screen.getByRole("listbox");
    expect(within(list).getByText(/Quick Switcher/i)).toBeTruthy();
    expect(within(list).queryByText(/Renomear ou mover/i)).toBeNull();
    expect(within(list).queryByText(/Entregas do Vegapunk/i)).toBeNull();
  });

  it("SplitView controlado segue a prop mode e notifica a mudança", () => {
    const onModeChange = vi.fn();
    const props = { primaryTitle: "N", primaryEditor: <div>Ed</div>, primaryPreview: <div>Prev</div>, onModeChange };
    const { rerender } = render(<SplitView {...props} mode="single" />);
    expect(screen.queryByText("Prev")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /edição \+ preview/i }));
    expect(onModeChange).toHaveBeenCalledWith("editor-preview");
    expect(screen.queryByText("Prev")).toBeNull(); // controlado: só muda quando o pai muda
    rerender(<SplitView {...props} mode="editor-preview" />);
    expect(screen.getByText("Prev")).toBeTruthy();
  });
});

