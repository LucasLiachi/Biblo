import { Eye, EyeOff, LogIn } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent } from "react";

import { TooManyRequestsError } from "../api/v1/client";
import type { NeedsLoginReason } from "../hooks/useSession";
import { BrandMark } from "./BrandMark";

interface LoginProps {
  /** Envia o token à API (`POST /api/session`). Rejeita com o erro tipado. */
  login: (token: string) => Promise<void>;
  reason?: NeedsLoginReason;
}

// O app.css só estiliza input[type="text"] dentro de .dialog; o campo de senha recebe o mesmo visual aqui.
const inputStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: "8px 10px",
  font: "inherit",
  background: "var(--input-bg)",
  color: "var(--foreground)",
  border: "1px solid var(--input-border)",
  borderRadius: "var(--radius-md)",
};

function messageFor(err: unknown): string {
  if (err instanceof TooManyRequestsError) {
    const base = err.message.replace(/\.$/, "") || "Muitas tentativas";
    return err.retryAfter !== null
      ? `${base}. Tente de novo em ${err.retryAfter} s.`
      : `${base}. Aguarde um pouco e tente de novo.`;
  }
  return err instanceof Error && err.message ? err.message : "Não foi possível entrar.";
}

/**
 * Tela de login: a pessoa cola o token uma vez. O token fica só no campo (não vai para estado, contexto nem
 * armazenamento do navegador); depois do envio o campo é limpo e a sessão segue no cookie HttpOnly da API.
 */
export function Login({ login, reason = "initial" }: LoginProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const errorId = useId();
  const hintId = useId();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const waitTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    inputRef.current?.focus();
    return () => window.clearTimeout(waitTimer.current);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    if (!input || busy || waiting) return;
    const token = input.value.trim();
    if (!token) {
      setError("Cole o token de acesso.");
      input.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(token);
      input.value = "";
    } catch (err) {
      setError(messageFor(err));
      if (err instanceof TooManyRequestsError && err.retryAfter) {
        setWaiting(true);
        window.clearTimeout(waitTimer.current);
        waitTimer.current = window.setTimeout(() => setWaiting(false), err.retryAfter * 1000);
      }
      input.focus();
      input.select();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
          <BrandMark title="" />
          Entrar no Biblo
        </h2>
        <p id={hintId}>
          {reason === "expired"
            ? "Sua sessão expirou. Cole o token de acesso de novo para continuar; o que estava aberto continua aqui."
            : "Cole o token de acesso do Biblo. Ele é pedido uma vez e a sessão vale por 7 dias neste navegador."}
        </p>
        <form onSubmit={(e) => void submit(e)} noValidate style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <label htmlFor={`${titleId}-token`}>Token de acesso</label>
          <div style={{ display: "flex", gap: "var(--space-2)" }}>
            <input
              ref={inputRef}
              id={`${titleId}-token`}
              name="token"
              type={visible ? "text" : "password"}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${hintId} ${errorId}` : hintId}
              onChange={() => error && !waiting && setError(null)}
              style={inputStyle}
            />
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label="Mostrar token"
              aria-pressed={visible}
              title={visible ? "Ocultar token" : "Mostrar token"}
              onClick={() => {
                setVisible((v) => !v);
                inputRef.current?.focus();
              }}
            >
              {visible ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
            </button>
          </div>
          <div id={errorId} role="alert" className="field-error">
            {error}
          </div>
          <div className="dialog-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || waiting} aria-busy={busy || undefined}>
              <LogIn size={14} aria-hidden="true" /> Entrar
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
