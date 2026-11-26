import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConflictError, createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import type { ApiV1 } from "../../api/v1";
import { TrashView } from "./TrashView";

afterEach(() => {
  cleanup();
});

async function archived(api: ApiV1, ...ids: string[]) {
  for (const id of ids) {
    const n = await api.notes.get(id);
    await api.notes.archive(id, n.current_revision);
  }
}

describe("LIX-T01 — Lixeira (TrashView)", () => {
  it("lista as arquivadas, a mais recente primeiro, e restaura várias de uma vez", async () => {
    const api = createApiV1({ fetch: createMockApi().fetch });
    await archived(api, FIXTURE_IDS.tdd);
    await new Promise((r) => setTimeout(r, 5));
    await archived(api, FIXTURE_IDS.rag);
    const onRestored = vi.fn();
    render(<TrashView api={api} initialLibraryId={FIXTURE_IDS.secondBrain} onRestored={onRestored} />);

    const list = await screen.findByRole("list", { name: /notas arquivadas/i });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const rag = await api.notes.get(FIXTURE_IDS.rag);
    expect(rows[0].textContent).toContain(rag.title);
    expect(rows[0].textContent).toMatch(/arquivada em/);

    fireEvent.click(screen.getByLabelText(/selecionar todas/i));
    fireEvent.click(screen.getByRole("button", { name: /restaurar 2/i }));

    expect(await screen.findByRole("status")).toHaveProperty("textContent", "2 notas restauradas.");
    expect((await api.notes.get(FIXTURE_IDS.rag)).status).toBe("ativa");
    expect((await api.notes.get(FIXTURE_IDS.tdd)).status).toBe("ativa");
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("A lixeira está vazia.")).toBeTruthy();
  });

  it("uma falha não impede as outras e a que falhou continua na lista com o erro", async () => {
    const real = createApiV1({ fetch: createMockApi().fetch });
    await archived(real, FIXTURE_IDS.tdd, FIXTURE_IDS.rag);
    const api: ApiV1 = {
      ...real,
      notes: {
        ...real.notes,
        unarchive: (id, rev) =>
          id === FIXTURE_IDS.tdd ? Promise.reject(new ConflictError("A nota mudou no servidor.", null)) : real.notes.unarchive(id, rev),
      },
    };
    render(<TrashView api={api} initialLibraryId={FIXTURE_IDS.secondBrain} />);
    const list = await screen.findByRole("list", { name: /notas arquivadas/i });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);

    fireEvent.click(screen.getByLabelText(/selecionar todas/i));
    fireEvent.click(screen.getByRole("button", { name: /restaurar 2/i }));

    expect(await screen.findByRole("status")).toHaveProperty("textContent", "1 nota restaurada, 1 falhou.");
    const rows = within(screen.getByRole("list", { name: /notas arquivadas/i })).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByRole("alert").textContent).toMatch(/mudou no servidor/);
    expect((await real.notes.get(FIXTURE_IDS.rag)).status).toBe("ativa");
    expect((await real.notes.get(FIXTURE_IDS.tdd)).status).toBe("arquivada");
  });

  it("lixeira vazia avisa e o filtro reduz a lista", async () => {
    const api = createApiV1({ fetch: createMockApi().fetch });
    const { unmount } = render(<TrashView api={api} initialLibraryId={FIXTURE_IDS.secondBrain} />);
    expect(await screen.findByText("A lixeira está vazia.")).toBeTruthy();
    unmount();

    await archived(api, FIXTURE_IDS.tdd, FIXTURE_IDS.rag);
    render(<TrashView api={api} initialLibraryId={FIXTURE_IDS.secondBrain} />);
    await screen.findByRole("list", { name: /notas arquivadas/i });
    const tdd = await api.notes.get(FIXTURE_IDS.tdd);
    fireEvent.change(screen.getByLabelText(/filtrar a lixeira/i), { target: { value: tdd.slug } });
    await waitFor(() => expect(within(screen.getByRole("list", { name: /notas arquivadas/i })).getAllByRole("listitem")).toHaveLength(1));
  });
});
