"""Dependências das rotas v1 de notas, revisões, pastas e bibliotecas (KB-T03).

Ponto único de troca da autenticação: hoje as duas dependências usam a sessão local do Biblo (`verify_session_token`).
Na integração (KB-INT), `require_human_session` passa a ser a sessão humana do KB-T02 e `require_read` o
`require_scope("ler")` (que também aceita a sessão humana). Só este arquivo muda.
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import asyncpg
from fastapi import HTTPException, Request, Security, status

from app import db
from app.middlewares.security import X_BIBLO_TOKEN_HEADER, verify_session_token


async def require_human_session(request: Request, token: str | None = Security(X_BIBLO_TOKEN_HEADER)) -> None:
    """Escritas do editor (sessão humana). TODO(KB-INT): trocar pela `require_human_session` do KB-T02."""
    await verify_session_token(request, token)


async def require_read(request: Request, token: str | None = Security(X_BIBLO_TOKEN_HEADER)) -> None:
    """Leituras (sessão humana ou token `ler`). TODO(KB-INT): trocar por `require_scope("ler")` do KB-T02."""
    await verify_session_token(request, token)


def get_pool() -> asyncpg.Pool:
    if (p := db.pool()) is None:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Banco indisponível: o conhecimento não pode ser lido nem gravado."
        )
    return p


@asynccontextmanager
async def transaction(pool: asyncpg.Pool) -> AsyncIterator[asyncpg.Connection]:
    """Uma conexão do pool numa transação: tudo ou nada (nota + revisão, pasta + descendentes)."""
    async with pool.acquire() as conn, conn.transaction():
        yield conn
