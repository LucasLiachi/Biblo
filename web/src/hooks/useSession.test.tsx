import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { createSessionClient, signalNeedsLogin } from "../api/v1/client";
import { createMockApi } from "../api/v1/mock";
import { useSession } from "./useSession";

function setup(opts: { authenticated?: boolean } = {}) {
  const mock = createMockApi({ authenticated: opts.authenticated ?? false, token: "certo" });
  const client = createSessionClient({ fetch: mock.fetch });
  const hook = renderHook(() => useSession(client));
  return { mock, hook };
}

describe("useSession", () => {
  it("começa em checking e vai para needsLogin quando não há sessão", async () => {
    const { hook } = setup();
    expect(hook.result.current.status).toBe("checking");
    await waitFor(() => expect(hook.result.current.status).toBe("needsLogin"));
    expect(hook.result.current.needsLogin).toBe(true);
    expect(hook.result.current.reason).toBe("initial");
  });

  it("com sessão aberta vai para authenticated", async () => {
    const { hook } = setup({ authenticated: true });
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
    expect(hook.result.current.needsLogin).toBe(false);
  });

  it("login com token errado rejeita e continua pedindo login; certo autentica", async () => {
    const { hook, mock } = setup();
    await waitFor(() => expect(hook.result.current.status).toBe("needsLogin"));
    await act(async () => {
      await expect(hook.result.current.login("errado")).rejects.toMatchObject({ status: 401 });
    });
    expect(hook.result.current.status).toBe("needsLogin");
    await act(() => hook.result.current.login("certo"));
    expect(hook.result.current.status).toBe("authenticated");
    expect(mock.session.authenticated).toBe(true);
    // o token não fica em lugar nenhum do estado exposto nem no armazenamento do navegador
    expect(JSON.stringify(hook.result.current)).not.toContain("certo");
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it("o evento needsLogin (401 de qualquer cliente) leva a needsLogin com motivo expired", async () => {
    const { hook } = setup({ authenticated: true });
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
    act(() => signalNeedsLogin());
    expect(hook.result.current.status).toBe("needsLogin");
    expect(hook.result.current.reason).toBe("expired");
  });

  it("logout chama DELETE e volta ao login com motivo logout", async () => {
    const { hook, mock } = setup({ authenticated: true });
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
    await act(() => hook.result.current.logout());
    expect(mock.session.authenticated).toBe(false);
    expect(hook.result.current.status).toBe("needsLogin");
    expect(hook.result.current.reason).toBe("logout");
  });

  it("logout com falha (502) rejeita e mantém a sessão; 401 conta como saída", async () => {
    const mock = createMockApi({ authenticated: true });
    let deleteStatus = 502;
    const client = createSessionClient({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "DELETE" ? new Response(null, { status: deleteStatus }) : mock.fetch(input, init)) as typeof fetch,
    });
    const hook = renderHook(() => useSession(client));
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
    await act(async () => {
      await expect(hook.result.current.logout()).rejects.toMatchObject({ status: 502 });
    });
    expect(hook.result.current.status).toBe("authenticated");
    deleteStatus = 401;
    await act(() => hook.result.current.logout());
    expect(hook.result.current.status).toBe("needsLogin");
    expect(hook.result.current.reason).toBe("logout");
  });

  it("API fora: status error, e retry confere de novo", async () => {
    let up = false;
    const mock = createMockApi({ authenticated: true });
    const client = createSessionClient({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        up ? mock.fetch(input, init) : new Response("x", { status: 502 })) as typeof fetch,
    });
    const hook = renderHook(() => useSession(client));
    await waitFor(() => expect(hook.result.current.status).toBe("error"));
    up = true;
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
  });
});
