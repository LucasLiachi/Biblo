import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooManyRequestsError } from "../api/v1/client";
import { UnauthorizedError } from "../api/v1/errors";
import { Login } from "./Login";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const field = () => screen.getByLabelText("Token de acesso") as HTMLInputElement;
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Entrar" }));

describe("Login", () => {
  it("é um diálogo com título, campo de senha rotulado e foco inicial no campo", () => {
    render(<Login login={vi.fn()} />);
    expect(screen.getByRole("dialog", { name: "Entrar no Biblo" })).toBeTruthy();
    const input = field();
    expect(input.type).toBe("password");
    // decisão do planner: o navegador não guarda o token
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(document.activeElement).toBe(input);
  });

  it("mostrar/ocultar alterna o tipo do campo e o aria-pressed", () => {
    render(<Login login={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: "Mostrar token" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(field().type).toBe("text");
    expect(screen.getByRole("button", { name: "Mostrar token" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(field().type).toBe("password");
  });

  it("campo vazio: erro anunciado sem chamar o login", () => {
    const login = vi.fn();
    render(<Login login={login} />);
    submit();
    expect(screen.getByRole("alert").textContent).toBe("Cole o token de acesso.");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(login).not.toHaveBeenCalled();
  });

  it("envia o token (sem espaços nas pontas) e limpa o campo no sucesso", async () => {
    const login = vi.fn().mockResolvedValue(undefined);
    render(<Login login={login} />);
    fireEvent.change(field(), { target: { value: "  segredo-123 \n" } });
    submit();
    await waitFor(() => expect(login).toHaveBeenCalledWith("segredo-123"));
    await waitFor(() => expect(field().value).toBe(""));
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it("401: anuncia a mensagem, marca o campo inválido e devolve o foco a ele", async () => {
    const login = vi.fn().mockRejectedValue(new UnauthorizedError("Token de sessão inválido."));
    render(<Login login={login} />);
    fireEvent.change(field(), { target: { value: "errado" } });
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Token de sessão inválido."));
    expect(field().getAttribute("aria-invalid")).toBe("true");
    const describedBy = field().getAttribute("aria-describedby")!.split(" ");
    expect(describedBy).toHaveLength(2);
    expect(describedBy[1]).toBe(screen.getByRole("alert").id);
    expect(document.getElementById(describedBy[0])!.textContent).toMatch(/Cole o token/);
    expect(document.activeElement).toBe(field());
  });

  it("429: mostra o tempo de espera e só libera o botão depois dele", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const login = vi.fn().mockRejectedValue(new TooManyRequestsError("Muitas tentativas.", 30));
    render(<Login login={login} />);
    fireEvent.change(field(), { target: { value: "x" } });
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Muitas tentativas. Tente de novo em 30 s."));
    const button = screen.getByRole("button", { name: "Entrar" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(button.disabled).toBe(false);
  });

  it("429 sem Retry-After: só a mensagem", async () => {
    const login = vi.fn().mockRejectedValue(new TooManyRequestsError("Muitas tentativas.", null));
    render(<Login login={login} />);
    fireEvent.change(field(), { target: { value: "x" } });
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Muitas tentativas. Aguarde um pouco e tente de novo."));
  });

  it("sessão expirada: explica que o trabalho aberto continua", () => {
    render(<Login login={vi.fn()} reason="expired" />);
    expect(screen.getByText(/sessão expirou/i)).toBeTruthy();
  });
});
