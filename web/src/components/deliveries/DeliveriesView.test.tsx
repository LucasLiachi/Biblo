import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { DeliveriesView } from "./DeliveriesView";

afterEach(() => {
  cleanup();
});

describe("DeliveriesView (ED-T08 — CA6)", () => {
  it("lista as entregas do Vegapunk com data, fonte, destino, tipo (criar/revisar) e links para a nota e revisão (CA6)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();
    const onOpenRevision = vi.fn();

    render(
      <DeliveriesView
        api={api}
        onOpenNote={onOpenNote}
        onOpenRevision={onOpenRevision}
      />,
    );

    const list = await screen.findByRole("list", { name: /entregas do vegapunk/i });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);

    // Verifica que exibe título da fonte, destino e tipo criar/revisar
    expect(within(list).getByText("pgvector na prática")).toBeTruthy();
    expect(within(list).getByText("XSS em markdown")).toBeTruthy();
    expect(within(list).getByText(/knowledge\/TEC_Tecnologia\/DADOS_Dados/)).toBeTruthy();
    expect(within(list).getByText(/knowledge\/TEC_Tecnologia\/SEG_Seguranca/)).toBeTruthy();

    // Clicar no link da nota abre a nota
    fireEvent.click(within(list).getByRole("button", { name: /abrir nota Índices vetoriais \(pgvector\)/i }));
    expect(onOpenNote).toHaveBeenCalledWith(FIXTURE_IDS.pgvector);

    // Clicar no link da revisão abre a revisão
    fireEvent.click(within(list).getByRole("button", { name: /ver revisão v2 de Índices vetoriais \(pgvector\)/i }));
    expect(onOpenRevision).toHaveBeenCalledWith(FIXTURE_IDS.pgvector, `${FIXTURE_IDS.pgvector}-r2`, 2);
  });

  it("desfazer uma entrega 'revisar' restaura a revisão anterior criando uma revisão 'restauracao' (CA6)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onUndone = vi.fn();

    render(<DeliveriesView api={api} onUndone={onUndone} />);

    await screen.findByRole("list", { name: /entregas do vegapunk/i });

    // Clica em Desfazer na entrega de revisão (dlv-revisar -> note-pgvector)
    const undoRevisarBtn = screen.getByRole("button", { name: /desfazer entrega pgvector na prática/i });
    fireEvent.click(undoRevisarBtn);

    await waitFor(() => {
      expect(onUndone).toHaveBeenCalledTimes(1);
    });

    // Verifica no mock.db que foi criada uma revisão #3 do tipo 'restauracao' em note-pgvector
    const pgvRevs = mock.db.revisions.filter((r) => r.note_id === FIXTURE_IDS.pgvector);
    expect(pgvRevs).toHaveLength(3);
    expect(pgvRevs[2]).toMatchObject({
      number: 3,
      type: "restauracao",
      author: "humano",
      label: "Restaurada da v1",
    });
  });

  it("desfazer uma entrega 'criar' pede confirmação antes de arquivar a nota", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onUndone = vi.fn();

    render(<DeliveriesView api={api} onUndone={onUndone} />);

    await screen.findByRole("list", { name: /entregas do vegapunk/i });

    const undoCriarBtn = screen.getByRole("button", { name: /desfazer entrega XSS em markdown/i });
    fireEvent.click(undoCriarBtn);

    // Antes de confirmar, a nota continua ativa
    expect(mock.db.notes.find((n) => n.id === FIXTURE_IDS.hostile)?.status).toBe("ativa");

    const confirmBtn = await screen.findByRole("button", { name: /confirmar arquivamento/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(onUndone).toHaveBeenCalledTimes(1);
    });
    expect(mock.db.notes.find((n) => n.id === FIXTURE_IDS.hostile)?.status).toBe("arquivada");
  });

  it("mostra o diff da entrega 'revisar'", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<DeliveriesView api={api} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });
    fireEvent.click(screen.getByRole("button", { name: /ver diff da entrega pgvector na prática/i }));
    const region = await screen.findByRole("region", { name: /diff da entrega pgvector na prática/i });
    await waitFor(() => {
      expect(region.querySelector("[data-op]")).not.toBeNull();
    });
    // entrega 'criar' não tem versão anterior: sem botão de diff
    expect(screen.queryByRole("button", { name: /diff da entrega XSS/i })).toBeNull();
  });

  it("Desfazer envia o If-Match da revisão mostrada na lista (409 se a nota mudou)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onUndone = vi.fn();
    render(<DeliveriesView api={api} onUndone={onUndone} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });

    // a nota muda depois do carregamento da lista
    const n = mock.db.notes.find((x) => x.id === FIXTURE_IDS.pgvector)!;
    n.current_revision += 1;

    fireEvent.click(screen.getByRole("button", { name: /desfazer entrega pgvector na prática/i }));
    const alert = await screen.findByText(/a nota mudou depois que a lista foi carregada/i);
    expect(alert).toBeTruthy();
    expect(onUndone).not.toHaveBeenCalled();
  });

  it("entrega desfeita fica marcada e sem botão Desfazer ativo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<DeliveriesView api={api} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });

    fireEvent.click(screen.getByRole("button", { name: /desfazer entrega XSS em markdown/i }));
    fireEvent.click(await screen.findByRole("button", { name: /confirmar arquivamento/i }));

    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: /desfazer entrega XSS em markdown/i }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });
    expect(await screen.findAllByText("Desfeita")).toHaveLength(1);
    // título da nota arquivada continua resolvido
    expect(screen.queryByRole("button", { name: new RegExp(`abrir nota ${FIXTURE_IDS.hostile}`) })).toBeNull();
  });

  it("pagina a lista de notas para resolver títulos além da primeira página", async () => {
    const mock = createMockApi();
    const real = createApiV1({ fetch: mock.fetch });
    const calls: Array<{ offset?: number; status?: string }> = [];
    const api = {
      ...real,
      notes: {
        ...real.notes,
        list: async (q: Parameters<typeof real.notes.list>[0], o: Parameters<typeof real.notes.list>[1]) => {
          calls.push({ offset: q?.offset, status: q?.status });
          const page = await real.notes.list({ ...q, limit: 1 }, o); // força páginas de 1 item
          return page;
        },
      },
    } as typeof real;
    render(<DeliveriesView api={api} />);
    const list = await screen.findByRole("list", { name: /entregas do vegapunk/i });
    expect(within(list).getByRole("button", { name: /abrir nota Índices vetoriais \(pgvector\)/i })).toBeTruthy();
    expect(calls.filter((c) => c.status === "ativa").length).toBeGreaterThan(1);
  });

  it("'revisar' só vira Desfeita se a restauração posterior veio da revisão anterior da entrega (sem falso positivo)", async () => {
    // restauração manual posterior, mas a partir de OUTRA versão (v2), não da previous_revision (v1)
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const n = mock.db.notes.find((x) => x.id === FIXTURE_IDS.pgvector)!;
    const rev2 = mock.db.revisions.find((r) => r.note_id === FIXTURE_IDS.pgvector && r.number === 2)!;
    const r3 = { ...rev2, id: `${FIXTURE_IDS.pgvector}-r3`, number: 3, type: "restauracao" as const, author: "humano" as const, label: "Restaurada da v2" };
    mock.db.revisions.push(r3);
    n.current_revision = 3;

    render(<DeliveriesView api={api} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });
    expect(screen.queryByText("Desfeita")).toBeNull();
    expect(
      (screen.getByRole("button", { name: /desfazer entrega pgvector na prática/i }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("'revisar' com restauração posterior da previous_revision aparece como Desfeita", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const n = mock.db.notes.find((x) => x.id === FIXTURE_IDS.pgvector)!;
    const rev2 = mock.db.revisions.find((r) => r.note_id === FIXTURE_IDS.pgvector && r.number === 2)!;
    mock.db.revisions.push({ ...rev2, id: `${FIXTURE_IDS.pgvector}-r3`, number: 3, type: "restauracao", author: "humano", label: "Restaurada da v1" });
    n.current_revision = 3;

    render(<DeliveriesView api={api} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });
    expect(await screen.findAllByText("Desfeita")).toHaveLength(1);
  });

  it("nota arquivada: Desfazer de 'revisar' fica desabilitado com aviso", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    mock.db.notes.find((x) => x.id === FIXTURE_IDS.pgvector)!.status = "arquivada";

    render(<DeliveriesView api={api} />);
    await screen.findByRole("list", { name: /entregas do vegapunk/i });
    expect(
      (screen.getByRole("button", { name: /desfazer entrega pgvector na prática/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("Nota arquivada")).toBeTruthy();
  });
});
