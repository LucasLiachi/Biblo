"""Dependências de autenticação da API v1 (KB-T02, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.2, CA6).

Credenciais aceitas:
- **Sessão humana** (a de hoje): cookie ``biblo_session`` ou cabeçalho ``X-Biblo-Token``. É superusuário: passa por
  qualquer ``require_scope``.
- **Token de serviço**: cabeçalho ``Authorization: Bearer bbl_<prefixo>_<segredo>`` (padrão RFC 6750, o que clientes
  HTTP e SDKs já sabem mandar). Escolhido no lugar de um cabeçalho próprio para não ser confundido com o
  ``X-Biblo-Token`` da sessão.

Regras:
- Se vier ``Authorization``, ele decide sozinho (a sessão humana do mesmo cliente HTTP é ignorada): uma credencial de
  serviço explícita nunca herda o privilégio humano.
- Escopos são explícitos, sem hierarquia: ``publicar`` não implica ``ler``. ``require_scope("a", "b")`` aceita qualquer
  um dos dois.
- 401 sem credencial, com token desconhecido, segredo errado ou revogado; 403 com escopo insuficiente ou token de
  serviço numa rota só humana; 503 se o banco (onde estão os tokens) estiver fora.
"""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from fastapi import HTTPException, Request, Security, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app import db
from app.middlewares.security import SESSION_COOKIE, X_BIBLO_TOKEN_HEADER, _token_matches
from app.services import auth

_BEARER = HTTPBearer(auto_error=False, description="Token de serviço do Biblo (bbl_...)")


@dataclass(frozen=True)
class Principal:
    kind: str  # "humano" | "servico"
    actor: str  # quem aparece no audit_log
    client_id: uuid.UUID | None = None
    scopes: tuple[str, ...] = ()


HUMAN = Principal(kind="humano", actor="humano")


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_401_UNAUTHORIZED, detail=detail, headers={"WWW-Authenticate": "Bearer"})


def session_token_check(request: Request) -> bool:
    """Origem atual da sessão humana: o token local (cookie ``biblo_session`` ou ``X-Biblo-Token``).

    Atenção: hoje ``GET /api/session`` entrega esse cookie a qualquer cliente que não seja navegador (curl local,
    containers da ``ailab_net``); a correção aguarda decisão humana. Quando a origem da sessão mudar, troque só
    ``human_session_check`` abaixo (ou esta função): as duas dependências passam por ``is_human_session``.
    """
    return _token_matches(request.headers.get("x-biblo-token")) or _token_matches(request.cookies.get(SESSION_COOKIE))


#: Ponto único de decisão "esta requisição tem sessão humana?". Substituível (inclusive em testes).
human_session_check: Callable[[Request], bool] = session_token_check


def is_human_session(request: Request) -> bool:
    return human_session_check(request)


async def _service_principal(request: Request, token: str) -> tuple[Principal, auth.ServiceClient]:
    if auth.parse_prefix(token) is None:  # nem tem a forma de um token: não vale uma ida ao banco
        raise _unauthorized("Token de serviço inválido.")
    pool = db.pool()
    if pool is None:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail="Banco indisponível: tokens de serviço desativados.")
    async with pool.acquire() as conn:
        outcome = await auth.authenticate(conn, token)
    if outcome.reason is not None or outcome.client is None:
        reason = outcome.reason or "token_desconhecido"
        await auth.audit_denied(pool, client=outcome.client, reason=reason, method=request.method, path=request.url.path)
        raise _unauthorized("Token de serviço revogado." if reason == "token_revogado" else "Token de serviço inválido.")
    client = outcome.client
    auth.schedule_last_used(pool, client.id)
    return Principal("servico", auth.client_actor(client.name), client.id, client.scopes), client


async def _bearer_token(request: Request, credentials: HTTPAuthorizationCredentials | None) -> str | None:
    if credentials is not None:
        return credentials.credentials
    if "authorization" in request.headers:  # presente mas fora do formato "Bearer <x>"
        raise _unauthorized("Use Authorization: Bearer <token>.")
    return None


async def require_human_session(
    request: Request,
    _session_header: str | None = Security(X_BIBLO_TOKEN_HEADER),  # só documenta no OpenAPI
    credentials: HTTPAuthorizationCredentials | None = Security(_BEARER),
) -> Principal:
    token = await _bearer_token(request, credentials)
    if token is not None:
        _, client = await _service_principal(request, token)
        pool = db.pool()
        if pool is not None:
            await auth.audit_denied(pool, client=client, reason="rota_humana", method=request.method, path=request.url.path)
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="Esta rota exige a sessão humana do Biblo.")
    if is_human_session(request):
        return HUMAN
    raise _unauthorized("Sessão local ausente ou inválida. Recarregue o Biblo.")


def require_scope(*scopes: str) -> Callable[..., Awaitable[Principal]]:
    """Dependência que aceita a sessão humana ou um token de serviço com pelo menos um dos ``scopes``."""
    if not scopes:
        raise ValueError("require_scope precisa de ao menos um escopo")
    unknown = [s for s in scopes if s not in auth.SCOPES]
    if unknown:
        raise ValueError(f"escopo desconhecido: {', '.join(unknown)}")
    required = list(scopes)

    async def dependency(
        request: Request,
        _session_header: str | None = Security(X_BIBLO_TOKEN_HEADER),  # só documenta no OpenAPI
        credentials: HTTPAuthorizationCredentials | None = Security(_BEARER),
    ) -> Principal:
        token = await _bearer_token(request, credentials)
        if token is None:
            if is_human_session(request):
                return HUMAN
            raise _unauthorized("Credencial ausente: sessão do Biblo ou Authorization: Bearer <token>.")
        principal, client = await _service_principal(request, token)
        if not set(required) & set(principal.scopes):
            pool = db.pool()
            if pool is not None:
                await auth.audit_denied(
                    pool,
                    client=client,
                    reason="escopo_insuficiente",
                    method=request.method,
                    path=request.url.path,
                    required=required,
                )
            raise HTTPException(status.HTTP_403_FORBIDDEN, detail=f"Escopo insuficiente: exige {' ou '.join(required)}.")
        return principal

    return dependency
