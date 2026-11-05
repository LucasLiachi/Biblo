import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { forgetSession } from "./api/client";
import { signalNeedsLogin } from "./api/v1/client";
import { createMockApi, type MockApi } from "./api/v1/mock";

let mock: MockApi;
let calls: Array<[string, string]>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stub(authenticated: boolean) {
  forgetSession();
  mock = createMockApi({ authenticated, token: "certo" });
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push([init.method ?? "GET", url]);
    if (url === "/api/session") return mock.fetch(url, init);
    if (!mock.session.authenticated) return jsonRes({ detail: "Sessão inválida." }, 401);
    if (url.startsWith("/api/files/tree")) return jsonRes({ tree: [] });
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
    expect(screen.getAllByRole("button", { name: "Sair" }).length).toBeGreaterThan(0);
  });
});
