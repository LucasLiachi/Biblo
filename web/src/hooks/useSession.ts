import { useCallback, useEffect, useState } from "react";

import { createSessionClient, type SessionClient } from "../api/v1/client";

export type SessionStatus = "checking" | "authenticated" | "unauthenticated" | "error";

export interface SessionState {
  status: SessionStatus;
  /** Confere a sessão de novo (depois de `status: "error"`, API fora). */
  retry: () => void;
}

const defaultClient = createSessionClient();

/**
 * Só confere a sessão humana (`GET /api/session`): não há login nem logout. A API reconhece o navegador pelo
 * caminho (biblo_web); `authenticated: false` significa que a página foi aberta por outro endereço.
 */
export function useSession(client: SessionClient = defaultClient): SessionState {
  const [status, setStatus] = useState<SessionStatus>("checking");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    client
      .check()
      .then((ok) => alive && setStatus(ok ? "authenticated" : "unauthenticated"))
      .catch(() => alive && setStatus("error"));
    return () => {
      alive = false;
    };
  }, [client, attempt]);

  const retry = useCallback(() => {
    setStatus("checking");
    setAttempt((n) => n + 1);
  }, []);

  return { status, retry };
}
