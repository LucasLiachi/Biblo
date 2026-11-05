import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { PropertiesPanel } from "./PropertiesPanel";

afterEach(() => {
  cleanup();
});

describe("PropertiesPanel (ED-T06 — CA7)", () => {
  it("restringe área e subárea à taxonomia e salva propriedades válidas", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onSaved = vi.fn();

    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} onSaved={onSaved} />);

    const areaSelect = (await screen.findByLabelText(/grande área/i)) as HTMLSelectElement;
    const subareaSelect = screen.getByLabelText(/subárea/i) as HTMLSelectElement;

    expect(areaSelect.value).toBe("TEC");
    expect(subareaSelect.value).toBe("IA");

    // Ao trocar a área para ADM, as subáreas mudam para as de ADM (GEST, MKT, FIN, RH, ESTR)
    fireEvent.change(areaSelect, { target: { value: "ADM" } });
    const subareaOptions = Array.from(subareaSelect.options).map((o) => o.value).filter(Boolean);
    expect(subareaOptions).toEqual(["GEST", "MKT", "FIN", "RH", "ESTR"]);
    expect(subareaOptions).not.toContain("IA");

    fireEvent.change(subareaSelect, { target: { value: "FIN" } });
    fireEvent.click(screen.getByRole("button", { name: /salvar propriedades/i }));

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1);
    });
    expect(onSaved.mock.calls[0][0]).toMatchObject({ area: "ADM", subarea: "FIN" });
  });

  it("exibe erro 422 da API diretamente no campo correspondente (CA7)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });

    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} />);

    await screen.findByLabelText(/grande área/i);

    // Simula resposta 422 da API para o campo subarea e frontmatter.tipo
    mock.failNext({
      method: "PATCH",
      path: `/notes/${FIXTURE_IDS.transformers}`,
      status: 422,
      detail: [
        { loc: ["body", "subarea"], msg: "Subárea 'XYZ' não pertence à área 'TEC'.", type: "contrato.subarea" },
        { loc: ["body", "frontmatter", "tipo"], msg: "Tipo 'invalido' inválido: use literatura, permanente, moc, rascunho.", type: "contrato.frontmatter" },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: /salvar propriedades/i }));

    expect(await screen.findByText(/Subárea 'XYZ' não pertence à área 'TEC'\./)).toBeTruthy();
    expect(await screen.findByText(/Tipo 'invalido' inválido/)).toBeTruthy();
  });

  it("422 em campo sem input próprio aparece como alerta geral, nunca some", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} />);
    await screen.findByLabelText(/grande área/i);
    mock.failNext({
      method: "PATCH",
      path: `/notes/${FIXTURE_IDS.transformers}`,
      status: 422,
      detail: [{ loc: ["body", "frontmatter", "campo_estranho"], msg: "Campo estranho recusado.", type: "contrato.frontmatter" }],
    });
    fireEvent.click(screen.getByRole("button", { name: /salvar propriedades/i }));
    expect(await screen.findByText(/Campo estranho recusado\./)).toBeTruthy();
  });

  it("id_criacao inválido é recusado no campo, sem trocar por valor fixo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onSaved = vi.fn();
    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText("ID de criação"), { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: /salvar propriedades/i }));
    expect(await screen.findByText(/12 dígitos/)).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("mais de 5 tags é recusado (CONTRATO § 6)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onSaved = vi.fn();
    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText("Tags"), { target: { value: "a,b,c,d,e,f" } });
    fireEvent.click(screen.getByRole("button", { name: /salvar propriedades/i }));
    expect(await screen.findByText(/no máximo 5 tags/i)).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("nota arquivada não é editável: campos e botão desabilitados", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const n = await api.notes.get(FIXTURE_IDS.transformers);
    await api.notes.archive(n.id, n.current_revision);
    render(<PropertiesPanel noteId={FIXTURE_IDS.transformers} api={api} />);
    expect(await screen.findByText(/nota arquivada/i)).toBeTruthy();
    expect((screen.getByLabelText("Título") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/grande área/i) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /salvar propriedades/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
