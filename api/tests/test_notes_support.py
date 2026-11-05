"""Apoio dos testes da API v1 de notas, revisões e pastas (KB-T03). Não tem testes próprios.

Banco: Postgres 17 + pgvector descartável, só com BIBLO_TEST_DB=1 (nunca o `biblo` da instância). Um database modelo
`biblo_kbt03_tpl_<hex>` recebe as migrações uma vez por sessão; cada teste clona um database próprio dele
(`CREATE DATABASE … TEMPLATE …`) e o apaga no fim.
"""

import asyncio
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from typing import Any

import asyncpg
import httpx
import pytest

from app import db
from app.config import settings
from app.main import app
from app.services import notes_deps

needs_db = pytest.mark.skipif(os.environ.get("BIBLO_TEST_DB") != "1", reason="defina BIBLO_TEST_DB=1 com Postgres acessível")

TOKEN = {"X-Biblo-Token": settings.SESSION_TOKEN}
JSON = {**TOKEN, "Content-Type": "application/json"}


def if_match(revision: int | str) -> dict[str, str]:
    return {**JSON, "If-Match": f'"{revision}"'}


async def _admin() -> asyncpg.Connection:
    return await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database="postgres"
    )


async def _make_template(name: str) -> None:
    admin = await _admin()
    try:
        await admin.execute(f"CREATE DATABASE {name}")
    finally:
        await admin.close()
    conn = await asyncpg.connect(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        database=name,
        server_settings=db.SERVER_SETTINGS,
    )
    try:
        await db.ensure_schema(conn)
    finally:
        await conn.close()


async def _drop(name: str) -> None:
    admin = await _admin()
    try:
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
    finally:
        await admin.close()


@pytest.fixture(scope="session", name="template_db")
def template_db_fixture() -> Iterator[str]:
    if os.environ.get("BIBLO_TEST_DB") != "1":
        pytest.skip("defina BIBLO_TEST_DB=1 com Postgres acessível")
    name = f"biblo_kbt03_tpl_{uuid.uuid4().hex[:10]}"
    asyncio.run(_make_template(name))
    try:
        yield name
    finally:
        asyncio.run(_drop(name))


@dataclass
class Env:
    client: httpx.AsyncClient
    pool: asyncpg.Pool
    second_brain: str  # id da biblioteca semeada (valida o CONTRATO)
    lib: str  # biblioteca livre criada para o teste

    async def folder_id(self, path: str, library_id: str | None = None) -> str:
        value = await self.pool.fetchval(
            "SELECT id::text FROM biblo.folders WHERE library_id = $1 AND path = $2", library_id or self.second_brain, path
        )
        assert value, path
        return str(value)

    async def create_note(self, **fields: Any) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "library_id": self.lib,
            "folder_id": None,
            "slug": f"nota-{uuid.uuid4().hex[:8]}",
            "title": "Nota de teste",
            "frontmatter": {"tipo": "permanente"},
            "body": "linha 1\nlinha 2",
        }
        payload.update(fields)
        res = await self.client.post("/api/v1/notes", json=payload, headers=JSON)
        assert res.status_code == 201, res.text
        return dict(res.json())


@pytest.fixture(name="env")
async def env_fixture(template_db: str) -> AsyncIterator[Env]:
    name = f"biblo_kbt03_{uuid.uuid4().hex[:12]}"
    admin = await _admin()
    await admin.execute(f"CREATE DATABASE {name} TEMPLATE {template_db}")
    pool = await asyncpg.create_pool(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        database=name,
        min_size=1,
        max_size=4,
        server_settings=db.SERVER_SETTINGS,
    )
    app.dependency_overrides[notes_deps.get_pool] = lambda: pool
    try:
        second_brain = str(await pool.fetchval("SELECT id::text FROM biblo.libraries WHERE slug = 'second-brain'"))
        lib = str(
            await pool.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ('rascunhos', 'Rascunhos') RETURNING id::text")
        )
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            yield Env(client=client, pool=pool, second_brain=second_brain, lib=lib)
    finally:
        app.dependency_overrides.pop(notes_deps.get_pool, None)
        await pool.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        await admin.close()


async def invariants(pool: asyncpg.Pool) -> None:
    """current_revision nunca fica NULL e sempre aponta para a última revisão da nota."""
    bad = await pool.fetch(
        "SELECT n.id FROM biblo.notes n WHERE n.current_revision IS NULL"
        " OR n.current_revision <> (SELECT max(r.number) FROM biblo.note_revisions r WHERE r.note_id = n.id)"
        " OR n.content_hash <> (SELECT r.content_hash FROM biblo.note_revisions r"
        "                       WHERE r.note_id = n.id AND r.number = n.current_revision)"
    )
    assert bad == []
