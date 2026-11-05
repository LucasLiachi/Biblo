"""Dependências das rotas v1 de notas, revisões, pastas e bibliotecas (KB-T03).

Ponto único de troca da autenticação. Na integração (KB-INT), as duas dependências passaram a ser as do KB-T02:
`require_human_session` (escritas do editor, só a sessão humana) e `require_read` = `require_scope("ler", "escrever")`
(leituras: sessão humana ou token de serviço com escopo de leitura).
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import asyncpg
from fastapi import HTTPException, status

from app import db
from app.middlewares.access import require_human_session, require_read

__all__ = ["get_pool", "require_human_session", "require_read", "transaction"]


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
