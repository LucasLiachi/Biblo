import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, forgetSession } from "./client";
import { NEEDS_LOGIN_EVENT } from "./v1/client";
import { apiV1 } from "./v1/instance";
import { createMockApi, type MockApi } from "./v1/mock";

/** Cliente de arquivos (antigo): a sessão vem do mock do v1 (`/api/session`); o resto responde da fila. */
let mock: MockApi;
let urls: Array<[string, string]>;
let routes: (path: string, init: RequestInit) => Response;
const needsLogin = vi.fn();

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  forgetSession();
  apiV1.reset();
  mock = createMockApi({ authenticated: false, token: "certo" });
  urls = [];
  routes = () => jsonRes({ tree: [] });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    urls.push([init.method ?? "GET", url]);
    if (url === "/api/session" || url.startsWith("/api/v1/")) return mock.fetch(url, init);
    if (!mock.session.authenticated) return jsonRes({ detail: "Sessão inválida." }, 401);
    return routes(url, init);
  });
  window.addEventListener(NEEDS_LOGIN_EVENT, needsLogin);
  needsLogin.mockClear();
});

afterEach(() => {
  window.removeEventListener(NEEDS_LOGIN_EVENT, needsLogin);
  vi.unstubAllGlobals();
});

describe("cliente antigo: sessão", () => {
  it("sem sessão: sinaliza needsLogin e não chama a rota", async () => {
    const err = await api.tree().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(urls).toEqual([["GET", "/api/session"]]);
    expect(needsLogin).toHaveBeenCalledTimes(1);
  });

  it("depois do login (mock), as rotas passam e a sessão é conferida uma vez", async () => {
    await mock.fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "certo" }) });
    expect((await api.tree()).length).toBeGreaterThan(0);
    expect((await api.tree()).length).toBeGreaterThan(0);
    expect(urls.filter(([, u]) => u === "/api/session")).toHaveLength(1);
    expect(needsLogin).not.toHaveBeenCalled();
  });

  it("401 depois do login (expirou ou saiu): sinaliza needsLogin, sem tentar abrir a sessão de novo", async () => {
    mock.session.authenticated = true;
    await api.tree();
    mock.session.expire();
    const err = await api.tree().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(needsLogin).toHaveBeenCalledTimes(1);
    expect(urls.filter(([, u]) => u === "/api/session")).toHaveLength(1);
    expect(urls.filter(([m]) => m !== "GET")).toEqual([]);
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
