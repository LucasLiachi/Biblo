import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { createSessionClient } from "../api/v1/client";
import { createMockApi } from "../api/v1/mock";
import { useSession } from "./useSession";

function setup(authenticated: boolean) {
  const mock = createMockApi({ authenticated });
  const client = createSessionClient({ fetch: mock.fetch });
  return renderHook(() => useSession(client));
}

describe("useSession", () => {
  it("começa em checking e vai para authenticated quando a API confirma", async () => {
    const hook = setup(true);
    expect(hook.result.current.status).toBe("checking");
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
  });

  it("authenticated: false vira unauthenticated (aviso fixo, sem pedir token)", async () => {
    const hook = setup(false);
    await waitFor(() => expect(hook.result.current.status).toBe("unauthenticated"));
  });

  it("só confere: não expõe login nem logout", async () => {
    const hook = setup(true);
    await waitFor(() => expect(hook.result.current.status).toBe("authenticated"));
    expect(Object.keys(hook.result.current).sort()).toEqual(["retry", "status"]);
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
