import { useCallback, useEffect, useRef, useState } from "react";

import { createSessionClient, NEEDS_LOGIN_EVENT, type SessionClient } from "../api/v1/client";

export type SessionStatus = "checking" | "authenticated" | "needsLogin" | "error";
/** Por que o login é pedido: nunca entrou nesta aba, a sessão caiu (401) ou a pessoa saiu. */
export type NeedsLoginReason = "initial" | "expired" | "logout";

export interface SessionState {
  status: SessionStatus;
  /** Atalho para `status === "needsLogin"`: as telas mostram o `Login`. */
  needsLogin: boolean;
  reason: NeedsLoginReason;
  /** Envia o token uma vez. Rejeita com o erro tipado (401, 422, 429 `TooManyRequestsError`). */
  login: (token: string) => Promise<void>;
  /** `DELETE /api/session` e volta ao login. Se o DELETE falhar (rede, 5xx), rejeita e a sessão continua. */
  logout: () => Promise<void>;
  /** Confere a sessão de novo (depois de `status: "error"`, API fora). */
  retry: () => void;
}

const defaultClient = createSessionClient();

/**
 * Estado da sessão humana. O token nunca fica aqui: `login` o repassa à API e o esquece; quem mantém a sessão é o
 * cookie HttpOnly. Um 401 em qualquer cliente (evento `biblo:needs-login`) volta para o login.
 */
export function useSession(client: SessionClient = defaultClient): SessionState {
  const [status, setStatus] = useState<SessionStatus>("checking");
  const [reason, setReason] = useState<NeedsLoginReason>("initial");
  const [attempt, setAttempt] = useState(0);
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    let alive = true;
    client
      .check()
      .then((ok) => alive && setStatus((current) => (current === "checking" ? (ok ? "authenticated" : "needsLogin") : current)))
      .catch(() => alive && setStatus((current) => (current === "checking" ? "error" : current)));
    return () => {
      alive = false;
    };
  }, [client, attempt]);

  useEffect(() => {
    const onNeedsLogin = () => {
      const current = statusRef.current;
      // Durante a conferência inicial quem decide é o `check`; já pedindo login, nada muda.
      if (current === "checking" || current === "needsLogin") return;
      if (current === "authenticated") setReason("expired");
      setStatus("needsLogin");
    };
    window.addEventListener(NEEDS_LOGIN_EVENT, onNeedsLogin);
    return () => window.removeEventListener(NEEDS_LOGIN_EVENT, onNeedsLogin);
  }, []);

  const login = useCallback(
    async (token: string) => {
      await client.login(token);
      setStatus("authenticated");
    },
    [client],
  );

  const logout = useCallback(async () => {
    // Só vai para o login se o servidor confirmou a saída (o cliente já trata 401 como "saiu").
    await client.logout();
    setReason("logout");
    setStatus("needsLogin");
  }, [client]);

  const retry = useCallback(() => {
    setStatus("checking");
    setAttempt((n) => n + 1);
  }, []);

  return { status, needsLogin: status === "needsLogin", reason, login, logout, retry };
}
