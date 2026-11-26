import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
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
  mock = createMockApi({ authenticated });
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
  it("API diz authenticated: true: mostra o estúdio direto, sem tela de login e sem Sair", async () => {
    stub(true);
    render(<App />);
    expect(await screen.findByRole("tree", { name: "Bibliotecas" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Entrar no Biblo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sair" })).toBeNull();
    expect(screen.queryByLabelText("Token de acesso")).toBeNull();
  });

  it("API diz authenticated: false: aviso fixo com o endereço certo, sem pedir token e sem chamar a API", async () => {
    stub(false);
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("Abra o Biblo por http://127.0.0.1:6110");
    expect(screen.queryByLabelText("Token de acesso")).toBeNull();
    expect(screen.queryByRole("tree", { name: "Bibliotecas" })).toBeNull();
    expect(calls.every(([, u]) => u === "/api/session")).toBe(true);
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
