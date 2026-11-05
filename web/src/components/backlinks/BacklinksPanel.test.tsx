import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "../../api/v1";
import { BacklinksPanel, linkMentionInBody } from "./BacklinksPanel";

afterEach(() => {
  cleanup();
});

describe("BacklinksPanel (ED-T05 — CA2)", () => {
  it("lista quem linka (backlinks) e as menções sem link da nota aberta", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onOpenNote = vi.fn();

    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} onOpenNote={onOpenNote} />);

    // Backlinks da nota Embeddings vetoriais: Arquitetura Transformer e Índices vetoriais (pgvector)
    const backlinksList = await screen.findByRole("list", { name: /links recebidos/i });
    expect(within(backlinksList).getByText("Arquitetura Transformer")).toBeTruthy();
    expect(within(backlinksList).getByText("Índices vetoriais (pgvector)")).toBeTruthy();

    // Menções não linkadas: Retrieval-Augmented Generation cita "embeddings vetoriais"
    const mentionsList = await screen.findByRole("list", { name: /menções sem link/i });
    expect(within(mentionsList).getByText("Retrieval-Augmented Generation")).toBeTruthy();
    expect(within(mentionsList).getByText(/Recupera trechos por embeddings vetoriais/i)).toBeTruthy();

    // Clicar em um backlink navega para a nota
    fireEvent.click(within(backlinksList).getByRole("button", { name: /Arquitetura Transformer/i }));
    expect(onOpenNote).toHaveBeenCalledWith(FIXTURE_IDS.transformers);
  });

  it("clicar em 'Linkar' numa menção cria o wikilink, salva uma revisão manual e move para backlinks (CA2)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const onLinked = vi.fn();

    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} onLinked={onLinked} />);

    const mentionsList = await screen.findByRole("list", { name: /menções sem link/i });
    const linkBtn = within(mentionsList).getByRole("button", { name: /linkar/i });
    fireEvent.click(linkBtn);

    // Deve ter chamado PATCH /notes/note-rag salvando uma revisão manual
    await waitFor(() => {
      const patchCalls = mock.calls.filter((c) => c.method === "PATCH" && c.path === `/notes/${FIXTURE_IDS.rag}`);
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0].body.save.type).toBe("manual");
      expect(patchCalls[0].body.body).toMatch(/\[\[Embeddings vetoriais(\|embeddings vetoriais)?\]\]/);
    });

    expect(onLinked).toHaveBeenCalledTimes(1);

    // Agora Retrieval-Augmented Generation aparece na lista de backlinks e não mais em menções
    const backlinksList = await screen.findByRole("list", { name: /links recebidos/i });
    await waitFor(() => {
      expect(within(backlinksList).getByText("Retrieval-Augmented Generation")).toBeTruthy();
    });
    expect(screen.queryByRole("list", { name: /menções sem link/i })).toBeNull();
  });
});


describe("linkMentionInBody (achados da revisão)", () => {
  it("ignora código em bloco, código inline, links markdown, URLs e wikilinks", () => {
    const body = [
      "```",
      "Alfa dentro de bloco",
      "```",
      "`Alfa inline` e [Alfa](http://x/Alfa) e https://a.com/Alfa e [[Alfa]] e ![[Alfa]]",
      "Texto com Alfa solto.",
    ].join("\n");
    const out = linkMentionInBody(body, "Alfa");
    expect(out).toContain("Texto com [[Alfa]] solto.");
    expect(out.match(/\[\[Alfa\]\]/g)).toHaveLength(3);
    expect(out).toContain("```\nAlfa dentro de bloco\n```");
    expect(out).toContain("`Alfa inline`");
    expect(out).toContain("[Alfa](http://x/Alfa)");
  });

  it("devolve o corpo idêntico se só há ocorrências protegidas", () => {
    const body = "`Alfa` e [Alfa](u)";
    expect(linkMentionInBody(body, "Alfa")).toBe(body);
  });

  it("recusa títulos que quebram wikilink (], |, #, [)", () => {
    for (const t of ["A]B", "A|B", "A#B", "A[B"]) {
      expect(linkMentionInBody(`texto ${t} aqui`, t)).toBe(`texto ${t} aqui`);
    }
  });
});

describe("BacklinksPanel: erros ao linkar", () => {
  it("409 mostra mensagem de conflito, recarrega e não deixa o botão travado", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const real = api.notes.update;
    api.notes.update = async (...a) => {
      await real(a[0], { body: "mudou" }, a[2], { type: "manual" });
      return real(...a);
    };
    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} />);
    const list = await screen.findByRole("list", { name: /menções sem link/i });
    fireEvent.click(within(list).getByRole("button", { name: /linkar/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/mudou|conflito/i);
    // recarregou: a menção (que deixou de existir) saiu da lista e nada ficou travado
    await waitFor(() => expect(screen.queryByRole("button", { name: /linkar/i })).toBeNull());
  });

  it("422 mostra a mensagem do campo", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const { ValidationError } = await import("../../api/v1");
    api.notes.update = async () => {
      throw new ValidationError("x", [{ field: "body", message: "Corpo inválido." }]);
    };
    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} />);
    const list = await screen.findByRole("list", { name: /menções sem link/i });
    fireEvent.click(within(list).getByRole("button", { name: /linkar/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Corpo inválido/);
  });

  it("não grava revisão quando não há onde linkar (só código/links)", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    const realGet = api.notes.get;
    api.notes.get = async (id, o) => {
      const n = await realGet(id, o);
      return id === FIXTURE_IDS.rag ? { ...n, body: "`embeddings vetoriais`" } : n;
    };
    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} api={api} />);
    const list = await screen.findByRole("list", { name: /menções sem link/i });
    fireEvent.click(within(list).getByRole("button", { name: /linkar/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/não há|nenhum|nenhuma/i);
    expect(mock.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("não grava quando o título tem caractere inválido para wikilink", async () => {
    const mock = createMockApi();
    const api = createApiV1({ fetch: mock.fetch });
    render(<BacklinksPanel noteId={FIXTURE_IDS.embeddings} noteTitle="A|B" api={api} />);
    const list = await screen.findByRole("list", { name: /menções sem link/i });
    fireEvent.click(within(list).getByRole("button", { name: /linkar/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/\]|\||#|inválid/);
    expect(mock.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });
});
