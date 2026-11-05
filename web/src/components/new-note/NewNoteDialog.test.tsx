import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { NewNoteDialog } from "./NewNoteDialog";

afterEach(() => {
  cleanup();
});

describe("NewNoteDialog (ED-T06 — CA12)", () => {
  it("abre com o título inicial vindo de um link para nota inexistente", async () => {
    const api = createApiV1({ fetch: createMockApi().fetch });
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} api={api} initialTitle="Grafos de Conhecimento" />);
    const titleInput = (await screen.findByLabelText(/título da nota/i)) as HTMLInputElement;
    expect(titleInput.value).toBe("Grafos de Conhecimento");
  });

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
    await waitFor(() => expect((screen.getByLabelText(/pasta de destino/i) as HTMLSelectElement).value).toBe(FIXTURE_IDS.folderTecIa));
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
    await waitFor(() => expect((screen.getByLabelText(/pasta de destino/i) as HTMLSelectElement).value).toBe(FIXTURE_IDS.folderTecIa));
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

  const folderSelect = () => screen.getByLabelText(/pasta de destino/i) as HTMLSelectElement;
  const waitLoaded = async () => {
    await waitFor(() => {
      expect(folderSelect().value).not.toBe("");
      // o botão só habilita depois de pastas e biblioteca carregarem (loaded)
      expect((screen.getByRole("button", { name: /criar nota/i }) as HTMLButtonElement).disabled).toBe(false);
    });
    // o efeito que define folderId roda depois do commit de `loaded`: deixa assentar
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it("biblioteca com CONTRATO: só oferece pastas knowledge/ÁREA/SUBÁREA da área escolhida e acompanha a troca (K3)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} api={api} />);
    await waitLoaded();
    const paths = () => Array.from(folderSelect().options).map((o) => o.textContent);
    expect(paths().some((t) => /Raiz/.test(t ?? ""))).toBe(false);
    expect(folderSelect().value).toBe(FIXTURE_IDS.folderTecIa);
    expect(paths()).toEqual(["knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"]);
    fireEvent.change(screen.getByLabelText(/grande área/i), { target: { value: "ADM" } });
    fireEvent.change(screen.getByLabelText(/subárea/i), { target: { value: "FIN" } });
    await waitFor(() => expect(folderSelect().value).toBe(FIXTURE_IDS.folderAdmFin));
  });

  it("sem pasta do CONTRATO para a área/subárea, recusa criar e explica", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onCreated = vi.fn();
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} api={api} onCreated={onCreated} />);
    await waitLoaded();
    fireEvent.change(screen.getByLabelText(/grande área/i), { target: { value: "AGR" } });
    fireEvent.change(screen.getByLabelText(/título da nota/i), { target: { value: "Solo" } });
    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));
    expect(await screen.findByText(/pasta do CONTRATO/i)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("a importância escolhida entra no slug e no cabeçalho do modelo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onCreated = vi.fn();
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} api={api} onCreated={onCreated} />);
    await waitLoaded();
    fireEvent.change(screen.getByLabelText(/título da nota/i), { target: { value: "Conceito Suporte" } });
    fireEvent.change(screen.getByLabelText(/importância/i), { target: { value: "SUPPORT" } });
    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const note = onCreated.mock.calls[0][0];
    expect(note.slug).toMatch(/^\d{4}-\d{2}-\d{2}_TEC_IA_SUPPORT_conceito-suporte_v01$/);
    expect(note.body).toContain("> **Tipo:** SUPPORT");
    expect(note.body).toContain("## 📊 Resumo Executivo");
  });

  it("colar markdown usa o parser real: listas em bloco e título do conteúdo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onCreated = vi.fn();
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} initialTab="paste" api={api} onCreated={onCreated} />);
    await waitLoaded();
    fireEvent.change(screen.getByLabelText(/markdown colado/i), {
      target: { value: "---\r\nid_criacao: 202611041000\r\ntipo: moc\r\nfontes:\r\n  - https://x.org\r\ntags:\r\n  - ia\r\n  - grafos\r\n---\r\n# Mapa de IA\r\ncorpo" },
    });
    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const note = onCreated.mock.calls[0][0];
    expect(note.title).toBe("Mapa de IA");
    expect(note.frontmatter).toMatchObject({ id_criacao: 202611041000, tipo: "moc", fontes: ["https://x.org"], tags: ["ia", "grafos"] });
    expect(note.body).not.toContain("---");
  });

  it("colar com texto vazio não chama a API", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} initialTab="paste" api={api} />);
    await waitLoaded();
    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));
    expect(await screen.findByText(/cole o markdown/i)).toBeTruthy();
    expect(mock.calls.some((c) => c.method === "POST" && /\/notes$/.test(c.path))).toBe(false);
  });

  it("422 em campo sem input (ex.: frontmatter) aparece no alerta", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<NewNoteDialog libraryId={FIXTURE_IDS.secondBrain} api={api} />);
    await waitLoaded();
    mock.failNext({
      method: "POST",
      path: "/notes",
      status: 422,
      detail: [{ loc: ["body", "frontmatter", "fontes"], msg: "Fontes inválidas.", type: "contrato.frontmatter" }],
    });
    fireEvent.click(screen.getByRole("button", { name: /criar nota/i }));
    expect(await screen.findByText(/Fontes inválidas\./)).toBeTruthy();
  });

  it("biblioteca sem CONTRATO aceita a raiz e qualquer pasta", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<NewNoteDialog libraryId={FIXTURE_IDS.rascunhos} api={api} />);
    await waitFor(() => expect(Array.from(folderSelect().options).some((o) => /Raiz/.test(o.textContent ?? ""))).toBe(true));
  });
});
