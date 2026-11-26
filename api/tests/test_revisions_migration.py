"""Migração 0003 (índices de revisões, ressalva da revisão do KB-T03): aplica, reverte e reaplica."""

import uuid
from collections.abc import AsyncIterator

import asyncpg
import pytest
from test_notes_support import _admin, needs_db

from app import db
from app.config import settings
from app.db import migrator

pytestmark = needs_db

INDEX = "idx_note_revisions_restored_from"


@pytest.fixture
async def fresh() -> AsyncIterator[asyncpg.Connection]:
    name = f"biblo_kbt03_mig_{uuid.uuid4().hex[:12]}"
    admin = await _admin()
    await admin.execute(f"CREATE DATABASE {name}")
    conn = await asyncpg.connect(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        database=name,
        server_settings=db.SERVER_SETTINGS,
    )
    try:
        yield conn
    finally:
        await conn.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        await admin.close()


async def _indexdef(conn: asyncpg.Connection) -> str | None:
    return await conn.fetchval("SELECT indexdef FROM pg_indexes WHERE schemaname = 'biblo' AND indexname = $1", INDEX)


async def test_0003_applies_reverts_and_reapplies(fresh: asyncpg.Connection) -> None:
    migrations = migrator.load_migrations()
    assert [m.version for m in migrations][:3] == [1, 2, 3]
    assert migrations[2].name == "indices_revisoes"
    await migrator.migrate(fresh, migrations[:2])
    assert await _indexdef(fresh) is None
    assert (await migrator.migrate(fresh, migrations[:3])).applied == [3]
    definition = await _indexdef(fresh)
    assert definition is not None
    assert "(restored_from_id)" in definition and "WHERE (restored_from_id IS NOT NULL)" in definition

    await migrator.rollback(fresh, 3)
    assert await _indexdef(fresh) is None
    assert await fresh.fetchval("SELECT max(version) FROM public.schema_migrations") == 2
    assert await fresh.fetchval("SELECT to_regnamespace('biblo')") is not None  # só o índice sai

    assert (await migrator.migrate(fresh, migrations[:3])).applied == [3]
    assert await _indexdef(fresh) == definition
