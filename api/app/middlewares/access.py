"""Dependências de autenticação da API v1 (KB-T02, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.2, CA6).

Credenciais aceitas:
- **Sessão humana**: cookie ``biblo_session`` emitido pelo login (``POST /api/session``) ou cabeçalho ``X-Biblo-Token``
  (scripts do humano). É superusuário: passa por
  qualquer ``require_scope``.
- **Token de serviço**: cabeçalho ``Authorization: Bearer bbl_<prefixo>_<segredo>`` (padrão RFC 6750, o que clientes
  HTTP e SDKs já sabem mandar). Escolhido no lugar de um cabeçalho próprio para não ser confundido com o
  ``X-Biblo-Token`` da sessão.

Regras:
- Se vier ``Authorization``, ele decide sozinho (a sessão humana do mesmo cliente HTTP é ignorada): uma credencial de
  serviço explícita nunca herda o privilégio humano.
- Escopos são explícitos, sem hierarquia: ``publicar`` não implica ``ler``. Rotas de leitura usam ``require_read``
  (``ler`` ou ``escrever``). ``require_scope("a", "b")`` aceita qualquer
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
from app.middlewares.security import X_BIBLO_TOKEN_HEADER
from app.services import auth, auth_session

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
    """Origem da sessão humana: cookie ``biblo_session`` emitido por ``POST /api/session`` (login com o token) ou o
    cabeçalho ``X-Biblo-Token`` para scripts do humano. A regra mora em ``auth_session.is_human_request``, a mesma
    usada pelas rotas legadas (``security.verify_session_token``).
    """
    return auth_session.is_human_request(request)


#: Ponto único de decisão "esta requisição tem sessão humana?". Substituível (inclusive em testes).
human_session_check: Callable[[Request], bool] = session_token_check


def is_human_session(request: Request) -> bool:
    return human_session_check(request)


def client_ip(request: Request) -> str:
    """IP do cliente como o uvicorn o vê (X-Forwarded-For só é aceito do biblo_web: FORWARDED_ALLOW_IPS)."""
    return request.client.host if request.client else "desconhecido"


async def _service_principal(request: Request, token: str) -> tuple[Principal, auth.ServiceClient]:
    ip = client_ip(request)
    retry_after = auth.denial_retry_after(ip)
    if retry_after is not None:  # antes de qualquer verificação: nem o token certo passa até a janela vencer
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Muitas credenciais recusadas deste endereço. Aguarde e tente de novo.",
            headers={"Retry-After": str(retry_after)},
        )
    if auth.parse_prefix(token) is None:  # nem tem a forma de um token: não vale uma ida ao banco
        auth.register_denial(ip)
        raise _unauthorized("Token de serviço inválido.")
    pool = db.pool()
    if pool is None:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail="Banco indisponível: tokens de serviço desativados.")
    async with pool.acquire() as conn:
        outcome = await auth.authenticate(conn, token)
    if outcome.reason is not None or outcome.client is None:
        reason = outcome.reason or "token_desconhecido"
        auth.register_denial(ip)
        await auth.audit_denied(pool, client=outcome.client, reason=reason, method=request.method, path=request.url.path, ip=ip)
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
            await auth.audit_denied(
                pool, client=client, reason="rota_humana", method=request.method, path=request.url.path, ip=client_ip(request)
            )
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="Esta rota exige a sessão humana do Biblo.")
    if is_human_session(request):
        return HUMAN
    raise _unauthorized("Sessão local ausente ou inválida. Entre no Biblo com o token de sessão.")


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
                    ip=client_ip(request),
                    required=required,
                )
            raise HTTPException(status.HTTP_403_FORBIDDEN, detail=f"Escopo insuficiente: exige {' ou '.join(required)}.")
        return principal

    return dependency


#: Leitura (notas, árvore, busca, grafo): ``ler`` ou ``escrever`` (decisão do planner na revisão do KB-T02).
#: ``publicar`` sozinho não lê: o Vegapunk recebe ``["ler", "publicar"]``. Use em KB-T03/T05/T06.
require_read = require_scope("ler", "escrever")
