"""Erro de SQL ao aplicar uma migração vira MigrationError (a API não pode subir) (KB-T08)."""

from contextlib import asynccontextmanager
from typing import Any

import asyncpg
import pytest

from app.db import migrator


class _Conn:
    def __init__(self) -> None:
        self.calls: list[str] = []

    @asynccontextmanager
    async def transaction(self) -> Any:
        yield

    async def execute(self, sql: str, *_a: Any) -> None:
        self.calls.append(sql)
        if sql == "SELECT 1/0 -- quebra":
            raise asyncpg.PostgresError("falhou")

    async def fetchval(self, *_a: Any) -> Any:
        return None

    async def fetch(self, *_a: Any) -> list[Any]:
        return []


async def test_sql_failure_becomes_migration_error() -> None:
    m = migrator.Migration(version=1, name="x", sql="SELECT 1/0 -- quebra", checksum="c")
    conn = _Conn()
    with pytest.raises(migrator.MigrationError):
        await migrator.migrate(conn, [m])  # type: ignore[arg-type]
    assert conn.calls[-1].startswith("SELECT pg_advisory_unlock")
