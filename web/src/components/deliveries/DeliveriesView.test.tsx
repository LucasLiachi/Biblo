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
});
