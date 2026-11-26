import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, api } from "./client";
import { createMockApi, type MockApi } from "./v1/mock";

/** Cliente de arquivos (antigo): a sessão vem do mock do v1 (`/api/session`); o resto responde da fila. */
let mock: MockApi;
let urls: Array<[string, string]>;
let routes: (path: string, init: RequestInit) => Response;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  mock = createMockApi({ authenticated: false });
  urls = [];
  routes = () => jsonRes({ tree: [] });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    urls.push([init.method ?? "GET", url]);
    if (url === "/api/session" || url.startsWith("/api/v1/")) return mock.fetch(url, init);
    if (!mock.session.authenticated) return jsonRes({ detail: "Sessão inválida." }, 401);
    return routes(url, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cliente antigo: sessão", () => {
  it("não confere a sessão antes: chama a rota direto e o 401 vira ApiError", async () => {
    const err = await api.tree().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(urls).toEqual([["GET", "/api/v1/libraries"]]);
  });

  it("com a sessão aberta, as rotas passam sem consultar /api/session", async () => {
    mock.session.authenticated = true;
    expect((await api.tree()).length).toBeGreaterThan(0);
    expect(urls.filter(([, u]) => u === "/api/session")).toHaveLength(0);
  });
});

describe("cliente antigo: POST", () => {
  it("todo POST com corpo leva Content-Type JSON; reconstruir o índice manda {}", async () => {
    mock.session.authenticated = true;
    const seen: RequestInit[] = [];
    routes = (_url, init) => {
      seen.push(init);
      return jsonRes({});
    };
    await api.rebuildIndex();
    for (const init of seen) expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(seen[0].body).toBe("{}");
  });
});
