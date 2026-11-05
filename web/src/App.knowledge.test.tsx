import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { forgetSession } from "./api/client";
import { FIXTURE_IDS } from "./api/v1";
import { apiV1 } from "./api/v1/instance";
import { createMockApi, type MockApi } from "./api/v1/mock";
import { clearPendingConflicts } from "./hooks/useSave";
import { SPLIT_MODE_KEY } from "./components/NoteWorkspace";

// O CodeMirror não roda bem no jsdom: um textarea faz o papel do editor.
vi.mock("./components/MarkdownEditor", () => ({
  MarkdownEditor: ({
    doc,
    onChange,
    onOpenLink,
    onCreateFromLink,
    jumpSection,
  }: {
    doc: { path: string; content: string };
    onChange: (p: string, c: string) => void;
    onOpenLink?: (t: string, s?: string | null) => void;
    onCreateFromLink?: (n: string) => void;
    jumpSection?: { section: string } | null;
  }) => (
    <>
      <textarea aria-label="Editor" value={doc.content} onChange={(e) => onChange(doc.path, e.target.value)} data-section={jumpSection?.section ?? ""} />
      <button type="button" onClick={() => onOpenLink?.("2026-06-11_TEC_IA_CORE_embeddings-vetoriais_v01", "Definição")}>
        link-com-secao
      </button>
      <button type="button" onClick={() => onCreateFromLink?.("Grafos de Conhecimento")}>
        link-inexistente
      </button>
    </>
  ),
}));

const SLUG = "2026-06-12_TEC_IA_CORE_transformers-arquitetura_v01";
const FILE = `second-brain/knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial/${SLUG}.md`;

let mock: MockApi;
let calls: Array<[string, string]>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stub(authenticated = true, files?: (method: string, url: string) => Response | undefined) {
  forgetSession();
  apiV1.reset();
  clearPendingConflicts();
  mock = createMockApi({ authenticated, token: "certo" });
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push([method, url]);
    const custom = files?.(method, url);
    if (custom) return custom;
    if (url === "/api/session" || url.startsWith("/api/v1/")) return mock.fetch(url, init);
    if (!mock.session.authenticated) return jsonRes({ detail: "Sessão inválida." }, 401);
    if (url.startsWith("/api/files/tree"))
      return jsonRes({
        tree: [
          { path: "second-brain", name: "second-brain", type: "library" },
          { path: FILE, name: `${SLUG}.md`, type: "file", kind: "markdown" },
        ],
      });
    if (url.startsWith("/api/index/status")) return jsonRes({ status: "idle", db_connected: true, total_documents: 0 });
    if (url.startsWith("/api/models")) return jsonRes({ models: [] });
    return jsonRes({});
  });
}

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openNote() {
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
  const tree = await screen.findByRole("tree", { name: "Bibliotecas" });
  fireEvent.click(await within(tree).findByText("second-brain"));
  fireEvent.click(await within(tree).findByText(`${SLUG}.md`));
  await screen.findByRole("group", { name: "Salvamento da nota" });
  await waitFor(() => expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).toContain("Arquitetura Transformer"));
}

const patches = () => calls.filter(([m, u]) => m === "PATCH" && u.startsWith(`/api/v1/notes/${FIXTURE_IDS.transformers}`));
const escape = (name: string) => fireEvent.keyDown(screen.getByRole("dialog", { name }).querySelector("input")!, { key: "Escape" });
const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);

describe("App: nota do banco (API v1)", () => {
  it("abre pela árvore, grava com um só Ctrl+S (uma revisão manual, sem PUT /api/files)", async () => {
    stub();
    render(<App />);
    await openNote();
    fireEvent.change(screen.getByLabelText("Editor"), { target: { value: "texto novo" } });
    key({ key: "s", code: "KeyS", ctrlKey: true });
    await waitFor(() => expect(patches().length).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(patches().length).toBe(1);
    expect(mock.db.notes.find((n) => n.id === FIXTURE_IDS.transformers)!.body).toBe("texto novo");
    expect(calls.some(([m, u]) => m === "PUT" && u.startsWith("/api/files"))).toBe(false);
  });

  it("sem nota no banco para o arquivo, cai no editor de arquivos", async () => {
    stub(true, (m, u) => (u.startsWith("/api/files?") && m === "GET" ? new Response("# Solto\n", { status: 200, headers: { ETag: '"e1"' } }) : undefined));
    mock.db.notes.length = 0;
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    const tree = await screen.findByRole("tree", { name: "Bibliotecas" });
    fireEvent.click(await within(tree).findByText("second-brain"));
    fireEvent.click(await within(tree).findByText(`${SLUG}.md`));
    expect(await screen.findByLabelText("Editor")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Salvamento da nota" })).toBeNull();
  });
});

describe("App: links com seção e criação (achados do ED-T04)", () => {
  it("[[nota#Seção]] abre a nota e repassa a seção ao editor", async () => {
    stub();
    render(<App />);
    await openNote();
    // O clique é idempotente e openNoteLink ignora o link enquanto a nota ativa ainda carrega: repete até a seção chegar.
    await waitFor(() => {
      fireEvent.click(screen.getByText("link-com-secao"));
      expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).dataset.section).toBe("Definição");
    });
  });

  it("link para nota inexistente abre Adicionar nota com o nome preenchido", async () => {
    stub();
    render(<App />);
    await openNote();
    fireEvent.click(screen.getByText("link-inexistente"));
    const title = (await screen.findByLabelText(/título da nota/i)) as HTMLInputElement;
    expect(title.value).toBe("Grafos de Conhecimento");
  });
});

describe("App: atalhos do Obsidian (D1)", () => {
  it("Ctrl+P abre a paleta, Ctrl+K não; Ctrl+O abre o quick switcher; F2 renomeia a nota aberta", async () => {
    stub();
    render(<App />);
    await openNote();

    key({ key: "k", code: "KeyK", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "Busca e comandos" })).toBeNull();

    key({ key: "p", code: "KeyP", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Busca e comandos" })).toBeTruthy();
    escape("Busca e comandos");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Busca e comandos" })).toBeNull());

    key({ key: "o", code: "KeyO", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Quick Switcher" })).toBeTruthy();
    escape("Quick Switcher");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quick Switcher" })).toBeNull());

    key({ key: "F2", code: "F2" });
    expect(await screen.findByRole("dialog", { name: "Renomear e Mover" })).toBeTruthy();
  });

  it("a dica do cabeçalho mostra Ctrl P", async () => {
    stub();
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    const search = screen.getByRole("button", { name: /Buscar nas bibliotecas/ });
    expect(search.textContent).toContain("Ctrl P");
  });
});

describe("App: menu do conhecimento e paleta", () => {
  it("o menu abre as telas das bibliotecas (entregas, grafo, tags, anexos, saúde)", async () => {
    stub();
    render(<App />);
    await openNote();
    const menu = screen.getByRole("button", { name: "Conhecimento" });
    for (const [item, dialog] of [
      ["Entregas do Vegapunk", "Entregas do Vegapunk"],
      ["Grafo global", "Grafo global"],
      ["Tags", "Tags"],
      ["Anexos", "Anexos"],
      ["Saúde do conhecimento", "Saúde do conhecimento"],
    ] as const) {
      fireEvent.click(menu);
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
      expect(await screen.findByRole("dialog", { name: dialog })).toBeTruthy();
      fireEvent.click(screen.getAllByRole("button", { name: "Fechar" }).at(-1)!);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: dialog })).toBeNull());
    }
  });

  it("as telas da nota (histórico, backlinks, propriedades) exigem nota aberta", async () => {
    stub();
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Conhecimento" }));
    const history = await screen.findByRole("menuitem", { name: "Histórico da nota" });
    expect(history.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
  });

  it("com nota aberta, o histórico e as propriedades abrem", async () => {
    stub();
    render(<App />);
    await openNote();
    for (const name of ["Histórico da nota", "Propriedades da nota", "Backlinks e menções"]) {
      fireEvent.click(screen.getByRole("button", { name: "Conhecimento" }));
      fireEvent.click(await screen.findByRole("menuitem", { name }));
      expect(await screen.findByRole("dialog", { name })).toBeTruthy();
      fireEvent.click(screen.getAllByRole("button", { name: "Fechar" }).at(-1)!);
      await waitFor(() => expect(screen.queryByRole("dialog", { name })).toBeNull());
    }
  });

  it("a paleta só mostra os comandos da nota quando há nota aberta, e a divisão fica salva no localStorage", async () => {
    stub();
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    key({ key: "p", code: "KeyP", ctrlKey: true });
    const palette = await screen.findByRole("dialog", { name: "Busca e comandos" });
    expect(within(palette).queryByText("Alternar divisão lado a lado")).toBeNull();
    expect(within(palette).queryByText("Renomear ou mover nota atual")).toBeNull();
    expect(within(palette).getByText("Entregas do Vegapunk")).toBeTruthy();
    escape("Busca e comandos");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Busca e comandos" })).toBeNull());

    const tree = await screen.findByRole("tree", { name: "Bibliotecas" });
    fireEvent.click(await within(tree).findByText("second-brain"));
    fireEvent.click(await within(tree).findByText(`${SLUG}.md`));
    await screen.findByRole("group", { name: "Salvamento da nota" });
    expect(screen.getByRole("button", { name: /Único/ }).className).toContain("active");

    key({ key: "p", code: "KeyP", ctrlKey: true });
    const palette2 = await screen.findByRole("dialog", { name: "Busca e comandos" });
    fireEvent.click(await within(palette2).findByText("Alternar divisão lado a lado"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Edição \+ Preview/ }).className).toContain("active"));
    expect(localStorage.getItem(SPLIT_MODE_KEY)).toBe("editor-preview");
  });

  it("a divisão salva volta quando a nota é aberta de novo", async () => {
    localStorage.setItem(SPLIT_MODE_KEY, "editor-preview");
    stub();
    render(<App />);
    await openNote();
    expect(screen.getByRole("button", { name: /Edição \+ Preview/ }).className).toContain("active");
  });
});

describe("App: sessão", () => {
  it("Sair esquece a sessão do cliente v1 e limpa os rascunhos não gravados", async () => {
    stub();
    const reset = vi.spyOn(apiV1, "reset");
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(reset).toHaveBeenCalled();
  });

  it("depois de entrar de novo, regrava o que falhou com 401 (flush)", async () => {
    let failing = true;
    stub(true, (m, u) => (failing && m === "PATCH" && u.startsWith("/api/v1/notes/") ? jsonRes({ detail: "Sessão inválida." }, 401) : undefined));
    render(<App />);
    await openNote();
    fireEvent.change(screen.getByLabelText("Editor"), { target: { value: "texto novo" } });
    key({ key: "s", code: "KeyS", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    failing = false;
    mock.session.authenticated = false;
    fireEvent.change(screen.getByLabelText("Token de acesso"), { target: { value: "certo" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    await waitFor(() => expect(mock.db.notes.find((n) => n.id === FIXTURE_IDS.transformers)!.body).toBe("texto novo"));
  });

  it("sessão expirada (401) mantém os rascunhos não gravados (só o logout limpa)", async () => {
    stub();
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    const { signalNeedsLogin } = await import("./api/v1/client");
    const hook = await import("./hooks/useSave");
    const spy = vi.spyOn(hook, "clearPendingConflicts");
    act(() => signalNeedsLogin());
    await screen.findByRole("dialog", { name: "Entrar no Biblo" });
    expect(spy).not.toHaveBeenCalled();
  });

  for (const [nome, status] of [["conflito", 409], ["erro", 500]] as const) {
    it(`Sair com a nota em ${nome} pede confirmação`, async () => {
      stub(true, (m, u) => (m === "PATCH" && u.startsWith("/api/v1/notes/") ? jsonRes({ detail: "falhou" }, status) : undefined));
      render(<App />);
      await openNote();
      fireEvent.change(screen.getByLabelText("Editor"), { target: { value: "texto novo" } });
      key({ key: "s", code: "KeyS", ctrlKey: true });
      await waitFor(() => expect(patches().length).toBeGreaterThan(0));
      await new Promise((r) => setTimeout(r, 50));
      fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
      expect(await screen.findByText("Há alterações não gravadas. Sair mesmo assim?")).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "Entrar no Biblo" })).toBeNull();
    });
  }
});
