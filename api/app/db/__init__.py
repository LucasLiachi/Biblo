"""Pool do PostgreSQL e migrações aplicadas no boot.

O schema evolui por migrações versionadas (`app/db/migrations/NNNN_*.sql`, ver `migrator.py`). O conhecimento
(notas, revisões, anexos) mora no schema `biblo` e nunca é recriado. O índice legado em `public` (documents, chunks,
links, index_meta) continua derivado e descartável: quando INDEX_VERSION muda, só ele é esvaziado e reconstruído.
"""

import asyncpg

from app.config import settings
from app.db import migrator

# Suba quando o parser mudar o que é extraído (chunks, títulos, links): força reindexação completa.
INDEX_VERSION = 3
# O role da produção se chama `biblo`: com o search_path padrão ("$user", public), biblo.links esconderia o
# public.links do indexador atual. Código novo usa sempre o prefixo `biblo.`.
SERVER_SETTINGS = {"search_path": "public"}

_pool: asyncpg.Pool | None = None


async def connect() -> asyncpg.Pool:
    global _pool
    if _pool is None:
        _pool = await asyncpg.create_pool(
            user=settings.DB_USER,
            password=settings.DB_PASSWORD,
            database=settings.DB_NAME,
            host=settings.DB_HOST,
            port=settings.DB_PORT,
            min_size=1,
            max_size=5,
            server_settings=SERVER_SETTINGS,
        )
    return _pool


def pool() -> asyncpg.Pool | None:
    return _pool


async def close() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


async def ensure_schema(conn: asyncpg.Connection) -> bool:
    """Aplica as migrações pendentes. Devolve True se o índice ficou vazio e precisa ser reconstruído do disco."""
    result = await migrator.migrate(conn)
    rebuilt = result.legacy_reset or (1 in result.applied)
    current = await conn.fetchval("SELECT schema_version FROM public.index_meta WHERE id = 1")
    if current != INDEX_VERSION:
        async with conn.transaction():
            # Só o índice derivado: documents legados (chunks e links caem por FK) e os chunks das notas, que o
            # indexador refaz no boot. Nada de TRUNCATE ... CASCADE: ele esvaziaria public.chunks inteira.
            await conn.execute("DELETE FROM public.documents")
            await conn.execute("DELETE FROM public.chunks WHERE note_id IS NOT NULL")
            await conn.execute("UPDATE public.index_meta SET schema_version = $1, updated_at = now() WHERE id = 1", INDEX_VERSION)
        rebuilt = True
    return rebuilt
