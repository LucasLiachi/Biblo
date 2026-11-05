import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { HistoryPanel } from "./HistoryPanel";

afterEach(() => {
  cleanup();
});

describe("HistoryPanel (ED-T03 — CA4)", () => {
  it("lista a linha do tempo de revisões com autor, tipo e rótulo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });

    render(<HistoryPanel noteId={FIXTURE_IDS.transformers} currentRevision={6} api={api} />);

    // Aguarda carregar as 6 revisões da fixture transformers
    const timeline = await screen.findByRole("list", { name: /linha do tempo/i });
    const items = within(timeline).getAllByRole("listitem");
    expect(items).toHaveLength(6);

    // Verifica autores, tipos e rótulos presentes na fixture
    expect(within(timeline).getByText("Revisada para a prova")).toBeTruthy();
    expect(within(timeline).getByText("Restaurada da v3")).toBeTruthy();
    expect(within(timeline).getAllByText(/importação/i).length).toBeGreaterThan(0);
    expect(within(timeline).getAllByText(/nomeada/i).length).toBeGreaterThan(0);
    expect(within(timeline).getAllByText(/restauração/i).length).toBeGreaterThan(0);
  });

  it("exibe o diff lado a lado entre duas revisões selecionadas (CA4)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });

    render(
      <HistoryPanel
        noteId={FIXTURE_IDS.transformers}
        currentRevision={6}
        initialFrom={1}
        initialTo={4}
        api={api}
      />,
    );

    // Deve chamar /notes/note-transformers/diff?from=1&to=4
    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "GET" && c.path === `/notes/${FIXTURE_IDS.transformers}/diff?from=1&to=4`)).toBe(true);
    });

    // Verifica que linhas adicionadas na v4 aparecem no diff
    expect(await screen.findByText(/Resumo Executivo/)).toBeTruthy();
    expect(screen.getByText(/Paralelizável, escala bem/)).toBeTruthy();

    // Troca a revisão inicial para 3 e a final para 6
    const fromSelect = screen.getByLabelText(/revisão anterior/i);
    const toSelect = screen.getByLabelText(/revisão comparada/i);
    fireEvent.change(fromSelect, { target: { value: "3" } });
    fireEvent.change(toSelect, { target: { value: "6" } });

    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "GET" && c.path === `/notes/${FIXTURE_IDS.transformers}/diff?from=3&to=6`)).toBe(true);
    });
    expect(await screen.findByText(/\(rascunho em edição\)/)).toBeTruthy();
  });

  it("restaura uma revisão criando uma nova revisão de restauração sem reescrever o histórico (CA4)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onRestored = vi.fn();

    render(
      <HistoryPanel
        noteId={FIXTURE_IDS.transformers}
        currentRevision={6}
        api={api}
        onRestored={onRestored}
      />,
    );

    await screen.findByRole("list", { name: /linha do tempo/i });

    // Clica em restaurar a v4 ("Revisada para a prova")
    const restoreBtn = screen.getByRole("button", { name: /restaurar v4/i });
    fireEvent.click(restoreBtn);

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });

    const restoredNote = onRestored.mock.calls[0][0];
    expect(restoredNote.current_revision).toBe(7);
    expect(restoredNote.body).toContain("Resumo Executivo");

    // Confere no banco do mock que as 6 revisões anteriores continuam intactas e a 7ª é do tipo 'restauracao'
    const revisions = mock.db.revisions.filter((r) => r.note_id === FIXTURE_IDS.transformers);
    expect(revisions).toHaveLength(7);
    expect(revisions[6]).toMatchObject({
      number: 7,
      type: "restauracao",
      author: "humano",
      label: "Restaurada da v4",
    });

    // A linha do tempo na tela passa a listar 7 revisões
    const timeline = screen.getByRole("list", { name: /linha do tempo/i });
    await waitFor(() => {
      expect(within(timeline).getAllByRole("listitem")).toHaveLength(7);
    });
  });

  it("renderiza conteúdo hostil de revisão como texto puro sem executar HTML (CA9 / § 9)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });

    const { container } = render(
      <HistoryPanel noteId={FIXTURE_IDS.hostile} currentRevision={1} api={api} />,
    );

    await screen.findByRole("list", { name: /linha do tempo/i });
    const matches = await screen.findAllByText(/<script>alert\('xss'\)<\/script>/);
    expect(matches.length).toBeGreaterThan(0);
    expect(container.querySelector("script")).toBeNull();
  });
});
