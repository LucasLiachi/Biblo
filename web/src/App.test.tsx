import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { forgetSession } from "./api/client";
import { apiV1 } from "./api/v1/instance";
import { signalNeedsLogin } from "./api/v1/client";
import { createMockApi, type MockApi } from "./api/v1/mock";

// O CodeMirror não roda bem no jsdom: um textarea faz o papel do editor (mesmas props que o App usa).
vi.mock("./components/MarkdownEditor", () => ({
  MarkdownEditor: ({ doc, onChange }: { doc: { path: string; content: string }; onChange: (p: string, c: string) => void }) => (
    <textarea aria-label="Editor" value={doc.content} onChange={(e) => onChange(doc.path, e.target.value)} />
  ),
}));

type Override = (method: string, url: string) => Response | undefined;

let mock: MockApi;
let calls: Array<[string, string]>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stub(authenticated: boolean, override?: Override) {
  forgetSession();
  apiV1.reset();
  mock = createMockApi({ authenticated, token: "certo" });
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push([init.method ?? "GET", url]);
    const custom = override?.(init.method ?? "GET", url);
    if (custom) return custom;
    if (url === "/api/session" || url.startsWith("/api/v1/")) return mock.fetch(url, init);
    if (!mock.session.authenticated) return jsonRes({ detail: "Sessão inválida." }, 401);
    if (url.startsWith("/api/index/status")) return jsonRes({ status: "idle", db_connected: true, total_documents: 0 });
    if (url.startsWith("/api/models")) return jsonRes({ models: [] });
    return jsonRes({});
  });
}

beforeEach(() => {
  localStorage.clear();
  // jsdom não implementa scrollIntoView (o ChatPanel rola até a última mensagem).
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App: guarda de sessão", () => {
  it("sem sessão mostra só o login (o estúdio não chama a API)", async () => {
    stub(false);
    render(<App />);
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sair" })).toBeNull();
    expect(calls.every(([, u]) => u === "/api/session")).toBe(true);
  });

  it("login com o token certo abre o estúdio; Sair chama DELETE e volta ao login", async () => {
    stub(false);
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Token de acesso"), { target: { value: "certo" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Entrar no Biblo" })).toBeNull());
    expect(mock.session.authenticated).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(calls).toContainEqual(["DELETE", "/api/session"]);
    expect(mock.session.authenticated).toBe(false);
    expect(screen.queryByRole("button", { name: "Sair" })).toBeNull();
  });

  it("401 depois do login mostra o login por cima, sem desmontar o estúdio", async () => {
    stub(true);
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    signalNeedsLogin();
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(screen.getByText(/sessão expirou/i)).toBeTruthy();
    // continua montado, só escondido da árvore acessível sob o login
    expect(screen.getAllByRole("button", { name: "Sair", hidden: true }).length).toBeGreaterThan(0);
  });
});

/** Abre a nota transformers e digita no editor (textarea do mock), sem esperar o autosave. */
async function editNote(text: string) {
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
  const tree = await screen.findByRole("tree", { name: "Bibliotecas" });
  for (const name of ["Second Brain", "knowledge", "TEC_Tecnologia", "IA_Inteligencia-Artificial"]) fireEvent.click(await within(tree).findByText(name));
  fireEvent.click(await within(tree).findByText("2026-06-12_TEC_IA_CORE_transformers-arquitetura_v01.md"));
  await screen.findByRole("group", { name: "Salvamento da nota" });
  await waitFor(() => expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).not.toBe(""));
  fireEvent.change(screen.getByLabelText("Editor"), { target: { value: text } });
}

const saveFails = (status: number): Override => (method, url) =>
  method === "PATCH" && url.startsWith("/api/v1/notes/") ? jsonRes({ detail: "falhou" }, status) : undefined;

describe("App: Sair sem perder texto", () => {
  it("gravação falha (500): pede confirmação; Cancelar mantém a sessão e o texto", async () => {
    stub(true, saveFails(500));
    render(<App />);
    await editNote("texto novo");
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "Sair" });
    expect(dialog.textContent).toContain("Há alterações não gravadas. Sair mesmo assim?");
    expect(calls).not.toContainEqual(["DELETE", "/api/session"]);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sair" })).toBeNull());
    expect(calls).not.toContainEqual(["DELETE", "/api/session"]);
    expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).toBe("texto novo");
    expect(mock.session.authenticated).toBe(true);
  });

  it("gravação falha (500): confirmar sai (DELETE) e volta ao login", async () => {
    stub(true, saveFails(500));
    render(<App />);
    await editNote("texto novo");
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Sair mesmo assim" }));
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(calls).toContainEqual(["DELETE", "/api/session"]);
  });

  it("sessão já expirada (401 ao gravar): também pede confirmação e não chama DELETE", async () => {
    stub(true, saveFails(401));
    render(<App />);
    await editNote("texto novo");
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    // o 401 traz o login por cima; a confirmação fica no estúdio (bloqueado) e o texto continua lá
    expect(await screen.findByRole("dialog", { name: "Sair", hidden: true })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(calls).not.toContainEqual(["DELETE", "/api/session"]);
    // depois de entrar de novo, a pergunta fica acessível
    fireEvent.change(screen.getByLabelText("Token de acesso"), { target: { value: "certo" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    expect(await screen.findByRole("dialog", { name: "Sair" })).toBeTruthy();
    expect((screen.getByLabelText("Editor") as HTMLTextAreaElement).value).toBe("texto novo");
  });

  it("digitou e saiu sem Ctrl+S: grava no Sair e, com o PATCH ok, sai sem perguntar (D5)", async () => {
    stub(true);
    render(<App />);
    await editNote("texto novo");
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(calls.some(([m, u]) => m === "PATCH" && u.startsWith("/api/v1/notes/"))).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Sair" })).toBeNull();
  });

  it("tudo gravado: sai sem perguntar", async () => {
    stub(true);
    render(<App />);
    await editNote("texto novo");
    fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });
    await waitFor(() => expect(calls.some(([m, u]) => m === "PATCH" && u.startsWith("/api/v1/notes/"))).toBe(true));
    await waitFor(() => expect(screen.getByRole("group", { name: "Salvamento da nota" }).textContent).toMatch(/salv|gravad/i));
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    expect(await screen.findByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    expect(calls.some(([m, u]) => m === "PATCH" && u.startsWith("/api/v1/notes/"))).toBe(true);
  });
});

describe("App: falha ao sair", () => {
  it("DELETE com 502: avisa e continua no estúdio (sem rejeição solta)", async () => {
    stub(true, (method, url) => (method === "DELETE" && url === "/api/session" ? new Response("x", { status: 502 }) : undefined));
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole("button", { name: "Sair" })[0]);
    await waitFor(() =>
      expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("Não foi possível encerrar a sessão"))).toBe(true),
    );
    expect(screen.queryByRole("dialog", { name: "Entrar no Biblo" })).toBeNull();
  });
});

describe("App: estúdio bloqueado sob o login", () => {
  it("needsLogin: o estúdio fica inert e aria-hidden, e os atalhos não disparam", async () => {
    stub(true);
    const { container } = render(<App />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0));
    const studio = container.querySelector(".studio")!;
    expect(studio.hasAttribute("inert")).toBe(false);
    signalNeedsLogin();
    await screen.findByRole("dialog", { name: "Entrar no Biblo" });
    expect(studio.hasAttribute("inert")).toBe(true);
    expect(studio.getAttribute("aria-hidden")).toBe("true");
    fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "Busca e comandos" })).toBeNull();
  });
});

describe("App: renomear biblioteca (item 8)", () => {
  it("F2 na biblioteca abre o prompt, grava o nome e a árvore mostra o nome novo", async () => {
    stub(true);
    render(<App />);
    const tree = await screen.findByRole("tree", { name: "Bibliotecas" });
    const lib = await within(tree).findByText("Rascunhos");
    fireEvent.keyDown(lib.closest(".tree-row") ?? lib, { key: "F2" });
    const dialog = await screen.findByRole("dialog", { name: "Renomear biblioteca" });
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Leituras 2026" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Renomear" }));
    expect(await within(tree).findByText("Leituras 2026")).toBeTruthy();
    expect(calls.some(([m, u]) => m === "PATCH" && u.startsWith("/api/v1/libraries/"))).toBe(true);
  });
});
