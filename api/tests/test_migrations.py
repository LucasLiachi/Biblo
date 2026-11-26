"""Migrações versionadas do banco (KB-T01, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.1).

A parte de banco roda com BIBLO_TEST_DB=1 contra um Postgres 17 + pgvector descartável: cada teste cria e apaga um
database próprio (`biblo_mig_<hex>`), nunca o `biblo` da instância.
"""

import asyncio
import hashlib
import os
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path

import asyncpg
import pytest

from app import db
from app.config import settings
from app.db import migrator

# Cópia literal do CONTRATO § 7 (Vegapunk/CONTRATO.md) com as pastas do § 3 (TAXONOMIA.md e o disco do vault).
# Se o contrato mudar, este teste e a migração de semente mudam juntos.
CONTRATO_TAXONOMIA = {
    "TEC": ("Tecnologia", "TEC_Tecnologia", ["IA", "DEV", "SEG", "INF", "DADOS", "FRR"]),
    "ADM": ("Administração", "ADM_Administracao", ["GEST", "MKT", "FIN", "RH", "ESTR"]),
    "HUM": ("Ciências Humanas", "HUM_Ciencias-Humanas", ["EDU", "HIS", "PSI", "FIL"]),
    "EXA": ("Ciências Exatas", "EXA_Ciencias-Exatas", ["MAT", "FIS", "QUI", "EST"]),
    "SAU": ("Ciências da Saúde", "SAU_Ciencias-Saude", ["MED", "NUT", "FAR"]),
    "SOC": ("Sociais Aplicadas", "SOC_Sociais-Aplicadas", ["DIR", "COM", "ECO", "SOC"]),
    "BIO": ("Ciências Biológicas", "BIO_Ciencias-Biologicas", ["GEN", "ECO", "MIC"]),
    "LLA": ("Linguística/Letras/Artes", "LLA_Linguistica-Letras-Artes", ["LET", "LIN"]),
    "IDI": ("Idiomas", "IDI_Idiomas", ["EN", "ES", "JP"]),
    "ENG": ("Engenharias", "ENG_Engenharias", ["CIV", "ELE", "PRO"]),
    "AGR": ("Ciências Agrárias", "AGR_Ciencias-Agrarias", ["AGRO", "VET"]),
}
# Pastas de subárea como estão no vault (`ls second-brain/knowledge/<AREA>/`, conferido em 2026-11-04).
PASTAS_SUBAREA = {
    ("TEC", "IA"): "IA_Inteligencia-Artificial",
    ("TEC", "DEV"): "DEV_Desenvolvimento-Software",
    ("TEC", "SEG"): "SEG_Seguranca-Informacao",
    ("TEC", "INF"): "INF_Infraestrutura-Redes",
    ("TEC", "DADOS"): "DADOS_Ciencia-Dados",
    ("TEC", "FRR"): "FRR_Ferramentas",
    ("ADM", "GEST"): "GEST_Gestao-Lideranca",
    ("ADM", "MKT"): "MKT_Marketing-Vendas",
    ("ADM", "FIN"): "FIN_Financas",
    ("ADM", "RH"): "RH_Recursos-Humanos",
    ("ADM", "ESTR"): "ESTR_Planejamento-Estrategico",
    ("HUM", "EDU"): "EDU_Educacao",
    ("HUM", "HIS"): "HIS_Historia",
    ("HUM", "PSI"): "PSI_Psicologia",
    ("HUM", "FIL"): "FIL_Filosofia",
    ("EXA", "MAT"): "MAT_Matematica",
    ("EXA", "FIS"): "FIS_Fisica",
    ("EXA", "QUI"): "QUI_Quimica",
    ("EXA", "EST"): "EST_Estatistica",
    ("SAU", "MED"): "MED_Medicina",
    ("SAU", "NUT"): "NUT_Nutricao",
    ("SAU", "FAR"): "FAR_Farmacia",
    ("SOC", "DIR"): "DIR_Direito",
    ("SOC", "COM"): "COM_Comunicacao",
    ("SOC", "ECO"): "ECO_Economia",
    ("SOC", "SOC"): "SOC_Sociologia",
    ("BIO", "GEN"): "GEN_Genetica",
    ("BIO", "ECO"): "ECO_Ecologia",
    ("BIO", "MIC"): "MIC_Microbiologia",
    ("LLA", "LET"): "LET_Letras",
    ("LLA", "LIN"): "LIN_Linguistica",
    ("IDI", "EN"): "EN_Ingles",
    ("IDI", "ES"): "ES_Espanhol",
    ("IDI", "JP"): "JP_Japones",
    ("ENG", "CIV"): "CIV_Civil",
    ("ENG", "ELE"): "ELE_Eletrica",
    ("ENG", "PRO"): "PRO_Producao",
    ("AGR", "AGRO"): "AGRO_Agronomia",
    ("AGR", "VET"): "VET_Medicina-Veterinaria",
}

NEW_TABLES = {
    "libraries",
    "folders",
    "notes",
    "note_revisions",
    "attachments",
    "note_attachments",
    "tags",
    "note_tags",
    "note_links",
    "taxonomy_areas",
    "taxonomy_subareas",
    "deliveries",
    "api_clients",
    "audit_log",
}
H = "0" * 64  # sha256 de mentira, no formato certo


# ── Sem banco ──────────────────────────────────────────────────────────────────────────────────────────────


def test_migrations_are_numbered_contiguously_from_one() -> None:
    migrations = migrator.load_migrations()
    assert [m.version for m in migrations] == list(range(1, len(migrations) + 1))
    assert len(migrations) >= 2
    assert all(m.checksum == hashlib.sha256(m.sql.encode("utf-8")).hexdigest() for m in migrations)


def test_load_rejects_gap_and_bad_names(tmp_path: Path) -> None:
    (tmp_path / "0001_a.sql").write_text("SELECT 1;", encoding="utf-8")
    (tmp_path / "0003_c.sql").write_text("SELECT 1;", encoding="utf-8")
    with pytest.raises(migrator.MigrationError, match="0002"):
        migrator.load_migrations(tmp_path)
    (tmp_path / "0003_c.sql").unlink()
    (tmp_path / "2_sem_zeros.sql").write_text("SELECT 1;", encoding="utf-8")
    with pytest.raises(migrator.MigrationError, match="2_sem_zeros.sql"):
        migrator.load_migrations(tmp_path)


def test_first_migration_is_the_former_schema_sql() -> None:
    first = migrator.load_migrations()[0]
    for table in ("documents", "chunks", "links", "index_meta"):
        assert f"CREATE TABLE {table}" in first.sql
    assert not (Path(db.__file__).parent.parent / "schema.sql").exists(), "schema.sql virou a migração 0001"


# ── Com banco ──────────────────────────────────────────────────────────────────────────────────────────────

needs_db = pytest.mark.skipif(os.environ.get("BIBLO_TEST_DB") != "1", reason="defina BIBLO_TEST_DB=1 com Postgres acessível")
Connect = Callable[[], Awaitable[asyncpg.Connection]]


async def _admin() -> asyncpg.Connection:
    return await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database="postgres"
    )


@pytest.fixture
async def connect() -> AsyncIterator[Connect]:
    """Fábrica de conexões para um database novo e vazio, apagado no fim."""
    name = f"biblo_mig_{uuid.uuid4().hex[:12]}"
    admin = await _admin()
    await admin.execute(f"CREATE DATABASE {name}")
    opened: list[asyncpg.Connection] = []

    async def factory() -> asyncpg.Connection:
        conn = await asyncpg.connect(
            user=settings.DB_USER,
            password=settings.DB_PASSWORD,
            host=settings.DB_HOST,
            port=settings.DB_PORT,
            database=name,
            server_settings=db.SERVER_SETTINGS,
        )
        opened.append(conn)
        return conn

    try:
        yield factory
    finally:
        for c in opened:
            await c.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        await admin.close()


@pytest.fixture
async def conn(connect: Connect) -> asyncpg.Connection:
    c = await connect()
    await db.ensure_schema(c)
    return c


async def _versions(conn: asyncpg.Connection) -> list[int]:
    return [r["version"] for r in await conn.fetch("SELECT version FROM public.schema_migrations ORDER BY version")]


async def _legacy_index(conn: asyncpg.Connection, version: int = 3) -> None:
    """Banco como o de produção antes do KB-T01: o schema.sql antigo aplicado direto, sem schema_migrations."""
    await conn.execute("CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS unaccent;")
    await conn.execute(migrator.load_migrations()[0].sql)
    await conn.execute("UPDATE index_meta SET schema_version = $1, embedding_provider = 'ollama'", version)
    a = await conn.fetchval(
        "INSERT INTO documents (path, link_key, kind, title, content_hash) VALUES ('n/a.md', 'n/a', 'markdown', 'A', 'h1')"
        " RETURNING id"
    )
    b = await conn.fetchval(
        "INSERT INTO documents (path, link_key, kind, title, content_hash) VALUES ('n/b.md', 'n/b', 'diagram', 'B', 'h2')"
        " RETURNING id"
    )
    vec = "[" + ",".join(["0.5"] * 768) + "]"
    await conn.execute(
        "INSERT INTO chunks (document_id, ordinal, start_line, end_line, heading, text, embedding_model, embedding)"
        " VALUES ($1, 0, 1, 3, 'Configuração', 'texto da configuração', 'ollama:x', $2::vector),"
        "        ($3, 0, 1, 1, '', 'diagrama', NULL, NULL)",
        a,
        vec,
        b,
    )
    await conn.execute("INSERT INTO links (source_id, target_key) VALUES ($1, 'n/b'), ($1, 'quebrado')", a)


async def _snapshot(conn: asyncpg.Connection) -> dict[str, list[tuple]]:
    return {
        "documents": [
            tuple(r)
            for r in await conn.fetch("SELECT id, path, link_key, kind, title, content_hash FROM public.documents ORDER BY path")
        ],
        "chunks": [
            tuple(r)
            for r in await conn.fetch(
                "SELECT document_id, ordinal, heading, text, embedding_model, embedding::text, tsv::text FROM public.chunks"
                " ORDER BY document_id, ordinal"
            )
        ],
        "links": [tuple(r) for r in await conn.fetch("SELECT source_id, target_key FROM public.links ORDER BY 1, 2")],
        "index_meta": [tuple(r) for r in await conn.fetch("SELECT schema_version, embedding_provider FROM public.index_meta")],
    }


@needs_db
async def test_empty_database_gets_every_migration(connect: Connect) -> None:
    conn = await connect()
    assert await db.ensure_schema(conn) is True  # índice criado do zero: reindexar
    assert await _versions(conn) == [m.version for m in migrator.load_migrations()]
    tables = {
        r["table_name"] for r in await conn.fetch("SELECT table_name FROM information_schema.tables WHERE table_schema = 'biblo'")
    }
    assert NEW_TABLES <= tables
    legacy = {
        r["table_name"]
        for r in await conn.fetch("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")
    }
    assert {"chunks", "index_meta", "schema_migrations"} <= legacy
    assert not {"documents", "links"} & legacy  # índice legado de arquivos removido pela 0004 (KB-D11)


@needs_db
async def test_running_twice_is_a_no_op(connect: Connect) -> None:
    conn = await connect()
    await db.ensure_schema(conn)
    before = await conn.fetch("SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version")
    assert await db.ensure_schema(conn) is False
    assert await db.ensure_schema(conn) is False
    assert await conn.fetch("SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version") == before


@needs_db
async def test_concurrent_boots_apply_each_migration_once(connect: Connect) -> None:
    c1, c2, c3 = await connect(), await connect(), await connect()
    results = await asyncio.gather(*(migrator.migrate(c) for c in (c1, c2, c3)))
    applied = sorted(v for r in results for v in r.applied)
    assert applied == [m.version for m in migrator.load_migrations()]
    assert await _versions(c1) == applied


@needs_db
async def test_legacy_index_is_kept_and_baselined(connect: Connect) -> None:
    conn = await connect()
    await _legacy_index(conn)
    before = await _snapshot(conn)

    assert before["documents"] and before["links"]
    assert await db.ensure_schema(conn) is False  # baseline da 0001: nada é recriado do zero
    rows = await conn.fetch("SELECT version, baseline FROM public.schema_migrations ORDER BY version")
    assert [(r["version"], r["baseline"]) for r in rows][:2] == [(1, True), (2, False)]
    # a 0004 (KB-D11) tira o índice legado de arquivos; chunks fica só com os de nota e index_meta é preservado
    assert await conn.fetchval("SELECT to_regclass('public.documents')") is None
    assert await conn.fetchval("SELECT to_regclass('public.links')") is None
    assert await conn.fetchval("SELECT count(*) FROM chunks") == 0
    assert [tuple(r) for r in await conn.fetch("SELECT schema_version, embedding_provider FROM index_meta")] == before[
        "index_meta"
    ]
    assert await db.ensure_schema(conn) is False


@needs_db
async def test_legacy_search_path_is_pinned_even_for_role_named_biblo(connect: Connect) -> None:
    """O role da produção chama `biblo`: com o search_path padrão ("$user", public), biblo.links esconderia public.links."""
    conn = await connect()
    await db.ensure_schema(conn)
    assert await conn.fetchval("SHOW search_path") == "public"
    assert await conn.fetchval("SELECT 'chunks'::regclass::text") == "chunks"  # public.chunks (sem prefixo = public)
    assert await conn.fetchval("SELECT 'biblo.note_links'::regclass::text") == "biblo.note_links"


@needs_db
async def test_no_table_name_is_shared_between_public_and_biblo(connect: Connect) -> None:
    conn = await connect()
    await db.ensure_schema(conn)
    shared = await conn.fetch(
        "SELECT p.relname FROM pg_class p JOIN pg_namespace pn ON pn.oid = p.relnamespace AND pn.nspname = 'public'"
        " JOIN pg_class b ON b.relname = p.relname JOIN pg_namespace bn ON bn.oid = b.relnamespace AND bn.nspname = 'biblo'"
    )
    assert [r["relname"] for r in shared] == []


@needs_db
async def test_unpinned_role_biblo_still_resolves_legacy_tables(connect: Connect) -> None:
    """psql, scripts ou um rollback de código (6f85433) conectam sem search_path fixo: ("$user", public) com $user = biblo."""
    conn = await connect()
    await db.ensure_schema(conn)
    database = await conn.fetchval("SELECT current_database()")
    raw = await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database=database
    )
    try:
        assert await raw.fetchval("SHOW search_path") == '"$user", public'
        assert await raw.fetchval("SELECT current_user") == "biblo"
        for table in ("chunks", "index_meta"):
            schema = await raw.fetchval(
                "SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = $1::regclass", table
            )
            assert schema == "public", table
    finally:
        await raw.close()


@needs_db
async def test_older_legacy_index_is_rebuilt(connect: Connect) -> None:
    conn = await connect()
    await _legacy_index(conn, version=2)
    assert await db.ensure_schema(conn) is True  # comportamento antigo: índice derivado recriado
    assert await conn.fetchval("SELECT count(*) FROM chunks") == 0
    assert await conn.fetchval("SELECT schema_version FROM index_meta") == db.INDEX_VERSION
    assert await conn.fetchval("SELECT baseline FROM public.schema_migrations WHERE version = 1") is False


@needs_db
async def test_index_version_bump_empties_only_the_index(conn: asyncpg.Connection, monkeypatch: pytest.MonkeyPatch) -> None:
    lib = await conn.fetchval("SELECT id FROM biblo.libraries WHERE slug = 'second-brain'")
    note = await _note(conn, lib, None)
    await conn.execute("INSERT INTO chunks (note_id, ordinal, start_line, end_line, text) VALUES ($1, 0, 1, 1, 'x')", note)
    monkeypatch.setattr(db, "INDEX_VERSION", db.INDEX_VERSION + 1)
    assert await db.ensure_schema(conn) is True
    assert await conn.fetchval("SELECT count(*) FROM chunks") == 0
    assert await conn.fetchval("SELECT count(*) FROM biblo.notes WHERE id = $1", note) == 1
    assert await conn.fetchval("SELECT schema_version FROM index_meta") == db.INDEX_VERSION
    assert await conn.fetchval("SELECT id FROM biblo.libraries WHERE slug = 'second-brain'") == lib  # conhecimento intacto


@needs_db
async def test_edited_applied_migration_is_refused(connect: Connect, tmp_path: Path) -> None:
    conn = await connect()
    (tmp_path / "0001_um.sql").write_text("CREATE TABLE public.t1 (id int);", encoding="utf-8")
    await migrator.migrate(conn, migrator.load_migrations(tmp_path))
    (tmp_path / "0001_um.sql").write_text("CREATE TABLE public.t1 (id bigint);", encoding="utf-8")
    with pytest.raises(migrator.MigrationError, match="0001"):
        await migrator.migrate(conn, migrator.load_migrations(tmp_path))


@needs_db
async def test_database_newer_than_code_is_refused(connect: Connect, tmp_path: Path) -> None:
    conn = await connect()
    (tmp_path / "0001_um.sql").write_text("CREATE TABLE public.t1 (id int);", encoding="utf-8")
    (tmp_path / "0002_dois.sql").write_text("CREATE TABLE public.t2 (id int);", encoding="utf-8")
    await migrator.migrate(conn, migrator.load_migrations(tmp_path))
    (tmp_path / "0002_dois.sql").unlink()
    with pytest.raises(migrator.MigrationError, match="0002"):
        await migrator.migrate(conn, migrator.load_migrations(tmp_path))


@needs_db
async def test_failed_migration_rolls_back_whole_file(connect: Connect, tmp_path: Path) -> None:
    conn = await connect()
    (tmp_path / "0001_um.sql").write_text("CREATE TABLE public.t1 (id int); SELECT 1/0;", encoding="utf-8")
    # Erro de SQL vira MigrationError (a API não sobe com migração falha, KB-T08); a causa original fica em __cause__.
    with pytest.raises(migrator.MigrationError) as exc_info:
        await migrator.migrate(conn, migrator.load_migrations(tmp_path))
    assert isinstance(exc_info.value.__cause__, asyncpg.DivisionByZeroError)
    assert await conn.fetchval("SELECT to_regclass('public.t1')") is None
    assert await _versions(conn) == []


async def _legacy_structure(conn: asyncpg.Connection) -> dict[str, list[tuple]]:
    cols = await conn.fetch(
        "SELECT table_name, column_name, is_nullable, data_type FROM information_schema.columns"
        " WHERE table_schema = 'public' ORDER BY 1, 2"
    )
    cons = await conn.fetch(
        "SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint"
        " WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2"
    )
    idx = await conn.fetch("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2")
    return {"cols": [tuple(r) for r in cols], "cons": [tuple(r) for r in cons], "idx": [tuple(r) for r in idx]}


@needs_db
async def test_down_0002_restores_legacy_index_and_can_reapply(connect: Connect) -> None:
    conn = await connect()
    await _legacy_index(conn)
    await migrator.migrate(conn, migrator.load_migrations()[:1])  # baseline da 0001 só
    before_struct, before_data = await _legacy_structure(conn), await _snapshot(conn)

    await migrator.migrate(conn, migrator.load_migrations()[:3])  # até a 0003: a 0004 apaga o legado (teste próprio)
    note = await _note(conn, await _library(conn), None)
    await conn.execute("INSERT INTO chunks (note_id, ordinal, start_line, end_line, text) VALUES ($1, 0, 1, 1, 'nota')", note)

    await migrator.rollback(conn, 3)  # a 0003 (índices de revisões) sai antes: só a última pode ser desfeita
    await migrator.rollback(conn, 2)
    assert await _versions(conn) == [1]
    assert await conn.fetchval("SELECT to_regnamespace('biblo')") is None
    assert await _legacy_structure(conn) == before_struct
    assert await _snapshot(conn) == before_data

    assert (await migrator.migrate(conn, migrator.load_migrations()[:3])).applied == [2, 3]
    assert await _versions(conn) == [1, 2, 3]


@needs_db
async def test_0004_drops_legacy_index_reverts_structure_and_reapplies(connect: Connect) -> None:
    conn = await connect()
    await _legacy_index(conn)
    await migrator.migrate(conn, migrator.load_migrations()[:3])
    after_0003 = await _legacy_structure(conn)
    note = await _note(conn, await _library(conn), None)
    await conn.execute("INSERT INTO chunks (note_id, ordinal, start_line, end_line, text) VALUES ($1, 0, 1, 1, 'nota')", note)
    assert await conn.fetchval("SELECT count(*) FROM chunks WHERE document_id IS NOT NULL") == 2

    assert (await migrator.migrate(conn, migrator.load_migrations()[:4])).applied == [4]
    assert await conn.fetchval("SELECT to_regclass('public.documents')") is None
    assert await conn.fetchval("SELECT to_regclass('public.links')") is None
    assert [r["note_id"] for r in await conn.fetch("SELECT note_id FROM chunks")] == [note]  # o de nota fica
    cols = {
        r["column_name"]: r["is_nullable"]
        for r in await conn.fetch(
            "SELECT column_name, is_nullable FROM information_schema.columns"
            " WHERE table_schema = 'public' AND table_name = 'chunks'"
        )
    }
    assert "document_id" not in cols and cols["note_id"] == "NO"
    with pytest.raises(asyncpg.NotNullViolationError):
        await conn.execute("INSERT INTO chunks (ordinal, start_line, end_line, text) VALUES (9, 1, 1, 'sem dono')")

    await migrator.rollback(conn, 4)
    assert await _versions(conn) == [1, 2, 3]
    assert await _legacy_structure(conn) == after_0003  # estrutura de volta; os dados legados, só pelo backup
    assert await conn.fetchval("SELECT count(*) FROM chunks") == 1
    assert (await migrator.migrate(conn, migrator.load_migrations()[:4])).applied == [4]


async def _fk_names(conn: asyncpg.Connection) -> set[str]:
    rows = await conn.fetch("SELECT conname FROM pg_constraint WHERE conrelid = 'biblo.deliveries'::regclass AND contype = 'f'")
    return {r["conname"] for r in rows}


@needs_db
async def test_0005_delivery_no_longer_pins_note_to_library_and_reverts(connect: Connect) -> None:
    conn = await connect()
    await migrator.migrate(conn, migrator.load_migrations()[:4])
    assert "deliveries_note_same_library" in await _fk_names(conn)
    assert (await migrator.migrate(conn, migrator.load_migrations()[:5])).applied == [5]
    names = await _fk_names(conn)
    assert "deliveries_note_exists" in names and "deliveries_note_same_library" not in names

    # entrega nunca fica órfã: nota inexistente é recusada e nota com entrega não pode ser apagada
    lib, other = await _library(conn), await _library(conn, "outra")
    note = await _note(conn, lib, None)
    rev = await conn.fetchval("SELECT id FROM biblo.note_revisions WHERE note_id = $1", note)
    client = await conn.fetchval(
        "INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes) VALUES ('vp', 'vp_12345', 'h', '{publicar}')"
        " RETURNING id"
    )
    ins = (
        "INSERT INTO biblo.deliveries (client_id, idempotency_key, kind, library_id, note_id, revision_id)"
        " VALUES ($1, $2, 'criar', $3, $4, $5)"
    )
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute(ins, client, "orfa", lib, uuid.uuid4(), rev)
    await conn.execute(ins, client, "item-1", lib, note, rev)
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute("DELETE FROM biblo.notes WHERE id = $1", note)

    # a nota entregue muda de biblioteca; a reversão então falha sem mudar nada
    await conn.execute("UPDATE biblo.notes SET library_id = $2 WHERE id = $1", note, other)
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await migrator.rollback(conn, 5)
    assert await _versions(conn) == [1, 2, 3, 4, 5]
    assert "deliveries_note_exists" in await _fk_names(conn)

    await conn.execute("UPDATE biblo.notes SET library_id = $2 WHERE id = $1", note, lib)
    await migrator.rollback(conn, 5)
    assert "deliveries_note_same_library" in await _fk_names(conn)
    assert (await migrator.migrate(conn, migrator.load_migrations()[:5])).applied == [5]


@needs_db
async def test_rollback_only_undoes_the_latest_migration(conn: asyncpg.Connection) -> None:
    with pytest.raises(migrator.MigrationError, match="0001"):
        await migrator.rollback(conn, 1)
    assert await _versions(conn) == [m.version for m in migrator.load_migrations()]


# ── Taxonomia e pastas semeadas ────────────────────────────────────────────────────────────────────────────


@needs_db
async def test_taxonomy_matches_contrato(conn: asyncpg.Connection) -> None:
    areas = {r["code"]: (r["name"], r["folder"]) for r in await conn.fetch("SELECT code, name, folder FROM biblo.taxonomy_areas")}
    assert len(areas) == 11
    assert areas == {code: (name, folder) for code, (name, folder, _) in CONTRATO_TAXONOMIA.items()}
    order = [r["code"] for r in await conn.fetch("SELECT code FROM biblo.taxonomy_areas ORDER BY position")]
    assert order == list(CONTRATO_TAXONOMIA)

    subs = await conn.fetch("SELECT area_code, code, folder FROM biblo.taxonomy_subareas ORDER BY area_code, position")
    by_area: dict[str, list[str]] = {}
    for r in subs:
        by_area.setdefault(r["area_code"], []).append(r["code"])
    assert by_area == {code: subareas for code, (_, _, subareas) in CONTRATO_TAXONOMIA.items()}
    assert {(r["area_code"], r["code"]): r["folder"] for r in subs} == PASTAS_SUBAREA
    assert await conn.fetchval("SELECT count(*) FROM biblo.taxonomy_subareas WHERE btrim(name) = ''") == 0


@needs_db
async def test_second_brain_library_has_contrato_folder_tree(conn: asyncpg.Connection) -> None:
    lib = await conn.fetchrow("SELECT id, contract_validation FROM biblo.libraries WHERE slug = 'second-brain'")
    assert lib["contract_validation"] is True
    paths = {r["path"] for r in await conn.fetch("SELECT path FROM biblo.folders WHERE library_id = $1", lib["id"])}
    expected = {"knowledge", "recursos"}
    for base in ("knowledge", "recursos"):
        for code, (_, area_folder, subareas) in CONTRATO_TAXONOMIA.items():
            expected.add(f"{base}/{area_folder}")
            expected |= {f"{base}/{area_folder}/{PASTAS_SUBAREA[(code, s)]}" for s in subareas}
    assert paths == expected  # inbox/ não entra no Biblo (§ 3.4)
    orphans = await conn.fetchval(
        "SELECT count(*) FROM biblo.folders f LEFT JOIN biblo.folders p ON p.id = f.parent_id"
        " WHERE f.parent_id IS NOT NULL AND p.path || '/' || f.name <> f.path"
    )
    assert orphans == 0


# ── Constraints ────────────────────────────────────────────────────────────────────────────────────────────


async def _library(conn: asyncpg.Connection, slug: str = "teste") -> uuid.UUID:
    return await conn.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ($1, $1) RETURNING id", slug)


async def _folder(conn: asyncpg.Connection, lib: uuid.UUID, name: str = "pasta", parent: uuid.UUID | None = None) -> uuid.UUID:
    path = name if parent is None else (await conn.fetchval("SELECT path FROM biblo.folders WHERE id = $1", parent)) + "/" + name
    return await conn.fetchval(
        "INSERT INTO biblo.folders (library_id, parent_id, name, path) VALUES ($1, $2, $3, $4) RETURNING id",
        lib,
        parent,
        name,
        path,
    )


async def _note(
    conn: asyncpg.Connection, lib: uuid.UUID, folder: uuid.UUID | None, slug: str = "nota", **extra: object
) -> uuid.UUID:
    """Nota com a revisão 1, numa transação (current_revision é FK adiada)."""
    cols = {"library_id": lib, "folder_id": folder, "slug": slug, "title": "Nota", "content_hash": H, "current_revision": 1}
    cols.update(extra)
    names = ", ".join(cols)
    marks = ", ".join(f"${i}" for i in range(1, len(cols) + 1))
    async with conn.transaction():
        note = await conn.fetchval(f"INSERT INTO biblo.notes ({names}) VALUES ({marks}) RETURNING id", *cols.values())
        await conn.execute(
            "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind)"
            " VALUES ($1, 1, '', $2, 'humano', 'manual')",
            note,
            H,
        )
    return note


@needs_db
async def test_slug_is_unique_per_library_and_folder_including_root(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    folder = await _folder(conn, lib)
    await _note(conn, lib, folder, "conceito")
    with pytest.raises(asyncpg.UniqueViolationError):
        await _note(conn, lib, folder, "conceito")
    await _note(conn, lib, None, "conceito")  # mesma slug em outra pasta (raiz) pode
    with pytest.raises(asyncpg.UniqueViolationError):
        await _note(conn, lib, None, "conceito")  # NULLS NOT DISTINCT: a raiz também é única
    other = await _library(conn, "outra")
    await _note(conn, other, None, "conceito")


@needs_db
async def test_folder_rules(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    other = await _library(conn, "outra")
    parent = await _folder(conn, lib, "a")
    with pytest.raises(asyncpg.UniqueViolationError):
        await _folder(conn, lib, "a")
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # pai em outra biblioteca
        await _folder(conn, other, "b", parent)
    with pytest.raises(asyncpg.CheckViolationError):  # caminho que não termina no nome
        await conn.execute(
            "INSERT INTO biblo.folders (library_id, parent_id, name, path) VALUES ($1, $2, 'c', 'a/x')", lib, parent
        )
    for bad in ("", "..", "a/b", " a"):
        with pytest.raises(asyncpg.CheckViolationError):
            await conn.execute("INSERT INTO biblo.folders (library_id, name, path) VALUES ($1, $2, $2)", lib, bad)
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # nota em pasta de outra biblioteca
        await _note(conn, other, parent)
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # pasta com notas não some
        await _note(conn, lib, parent)
        await conn.execute("DELETE FROM biblo.folders WHERE id = $1", parent)


@needs_db
@pytest.mark.parametrize(
    "column, value, exc",
    [
        ("status", "apagada", asyncpg.CheckViolationError),
        ("content_hash", "abc", asyncpg.CheckViolationError),
        ("frontmatter", "[]", asyncpg.CheckViolationError),
        ("slug", "a/b", asyncpg.CheckViolationError),
        ("area", "XYZ", asyncpg.ForeignKeyViolationError),
        ("subarea", "IA", asyncpg.CheckViolationError),  # subárea sem área
    ],
)
async def test_note_rejects_invalid_values(conn: asyncpg.Connection, column: str, value: str, exc: type[Exception]) -> None:
    lib = await _library(conn)
    with pytest.raises(exc):
        await _note(conn, lib, None, **{column: value})


@needs_db
async def test_note_taxonomy_pair_must_exist(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    await _note(conn, lib, None, "ok", area="TEC", subarea="IA")
    await _note(conn, lib, None, "eco-soc", area="SOC", subarea="ECO")
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await _note(conn, lib, None, "errada", area="TEC", subarea="GEST")


@needs_db
async def test_archived_note_needs_archived_at(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    note = await _note(conn, lib, None)
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute("UPDATE biblo.notes SET status = 'arquivada' WHERE id = $1", note)
    await conn.execute("UPDATE biblo.notes SET status = 'arquivada', archived_at = now() WHERE id = $1", note)
    assert await conn.fetchval("SELECT count(*) FROM biblo.note_revisions WHERE note_id = $1", note) == 1


@needs_db
async def test_current_revision_must_exist_at_commit(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        async with conn.transaction():
            await conn.execute(
                "INSERT INTO biblo.notes (library_id, slug, title, content_hash, current_revision) VALUES ($1, 's', 'T', $2, 7)",
                lib,
                H,
            )


@needs_db
@pytest.mark.parametrize(
    "author, kind, label",
    [("robo", "manual", None), ("humano", "rascunho", None), ("humano", "nomeada", None), ("humano", "nomeada", "  ")],
)
async def test_revision_rejects_invalid_enums(conn: asyncpg.Connection, author: str, kind: str, label: str | None) -> None:
    note = await _note(conn, await _library(conn), None)
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind, label)"
            " VALUES ($1, 2, '', $2, $3, $4, $5)",
            note,
            H,
            author,
            kind,
            label,
        )


@needs_db
async def test_revisions_are_immutable_and_never_cascade(conn: asyncpg.Connection) -> None:
    note = await _note(conn, await _library(conn), None)
    await conn.execute(
        "INSERT INTO biblo.note_revisions (note_id, number, body, content_hash, author, kind, label)"
        " VALUES ($1, 2, 'x', $2, 'humano', 'autosave', NULL), ($1, 3, 'y', $2, 'humano', 'nomeada', 'v1')",
        note,
        H,
    )
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("UPDATE biblo.note_revisions SET body = 'z' WHERE note_id = $1 AND number = 1", note)
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("DELETE FROM biblo.note_revisions WHERE note_id = $1 AND number = 3", note)
    await conn.execute("DELETE FROM biblo.note_revisions WHERE note_id = $1 AND number = 2", note)  # compactação de autosave
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # apagar a nota não leva as revisões junto
        await conn.execute("DELETE FROM biblo.notes WHERE id = $1", note)
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("TRUNCATE biblo.note_revisions CASCADE")


@needs_db
async def test_attachments_limit_and_integrity(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    sql = (
        "INSERT INTO biblo.attachments (library_id, name, mime, size_bytes, sha256, content, origin)"
        " VALUES ($1, $2, 'a/b', $3, $4, $5, 'upload')"
    )
    await conn.execute(sql, lib, "ok.pdf", 3, H, b"abc")
    with pytest.raises(asyncpg.UniqueViolationError):
        await conn.execute(sql, lib, "ok.pdf", 3, H, b"abc")
    with pytest.raises(asyncpg.CheckViolationError):  # tamanho declarado diferente do conteúdo
        await conn.execute(sql, lib, "b.pdf", 4, H, b"abc")
    big = b"\0" * (50 * 1024 * 1024 + 1)
    with pytest.raises(asyncpg.CheckViolationError):  # K1: 50 MB por arquivo
        await conn.execute(sql, lib, "grande.bin", len(big), H, big)


@needs_db
async def test_links_follow_target_and_source(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    a, b = await _note(conn, lib, None, "a"), await _note(conn, lib, None, "b")
    await conn.execute(
        "INSERT INTO biblo.note_links (source_note_id, target_key, target_note_id) VALUES ($1, 'b', $2), ($1, 'nada', NULL)", a, b
    )
    async with conn.transaction():  # apagar de vez só com purge explícito (K4)
        await conn.execute("SET LOCAL biblo.allow_revision_purge = 'on'")
        await conn.execute("DELETE FROM biblo.note_revisions WHERE note_id = $1", b)
        await conn.execute("DELETE FROM biblo.notes WHERE id = $1", b)
    assert await conn.fetchval("SELECT current_setting('biblo.allow_revision_purge', true)") in (None, "")
    rows = await conn.fetch("SELECT target_key, target_note_id FROM biblo.note_links ORDER BY 1")
    assert [tuple(r) for r in rows] == [("b", None), ("nada", None)]  # vira link quebrado, não some


@needs_db
async def test_chunks_point_to_exactly_one_owner(conn: asyncpg.Connection) -> None:
    note = await _note(conn, await _library(conn), None)
    await conn.execute("INSERT INTO chunks (note_id, ordinal, start_line, end_line, text) VALUES ($1, 0, 1, 1, 'nota')", note)
    with pytest.raises(asyncpg.UniqueViolationError):
        await conn.execute("INSERT INTO chunks (note_id, ordinal, start_line, end_line, text) VALUES ($1, 0, 1, 1, 'x')", note)
    with pytest.raises(asyncpg.NotNullViolationError):  # desde a 0004 (KB-D11) todo chunk é de uma nota
        await conn.execute("INSERT INTO chunks (ordinal, start_line, end_line, text) VALUES (0, 1, 1, 'órfão')")


@needs_db
async def test_api_client_scopes_and_deliveries(conn: asyncpg.Connection) -> None:
    lib = await _library(conn)
    sql = "INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes) VALUES ($1, $2, $3, $4) RETURNING id"
    client = await conn.fetchval(sql, "vegapunk", "vp_12345", "$argon2id$x", ["publicar"])
    for scopes in (["admin"], [], ["ler", "root"], ["ler", "ler"]):
        with pytest.raises(asyncpg.CheckViolationError):
            await conn.fetchval(sql, f"c{scopes}", f"pfx_{scopes}", f"h{scopes}", scopes)
    with pytest.raises(asyncpg.UniqueViolationError):
        await conn.fetchval(sql, "athena", "vp_12345", "$argon2id$y", ["ler"])

    note = await _note(conn, lib, None, area="TEC", subarea="IA")
    rev = await conn.fetchval("SELECT id FROM biblo.note_revisions WHERE note_id = $1", note)
    ins = (
        "INSERT INTO biblo.deliveries"
        " (client_id, idempotency_key, kind, library_id, area, subarea, note_id, revision_id, base_revision)"
        " VALUES ($1, $2, $3, $4, 'TEC', 'IA', $5, $6, $7)"
    )
    await conn.execute(ins, client, "item-1", "criar", lib, note, rev, None)
    with pytest.raises(asyncpg.UniqueViolationError):  # mesmo Idempotency-Key
        await conn.execute(ins, client, "item-1", "criar", lib, note, rev, None)
    with pytest.raises(asyncpg.CheckViolationError):  # revisar exige base_revision
        await conn.execute(ins, client, "item-2", "revisar", lib, note, rev, None)
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(ins, client, "item-3", "apagar", lib, note, rev, None)
    other = await _note(conn, lib, None, "outra")
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # revisão de outra nota
        await conn.execute(ins, client, "item-4", "criar", lib, other, rev, None)


@needs_db
async def test_audit_log_is_append_only(conn: asyncpg.Connection) -> None:
    await conn.execute(
        "INSERT INTO biblo.audit_log (actor, action, target_type, target_id) VALUES ('sessao', 'nota.criar', 'note', 'x')"
    )
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("UPDATE biblo.audit_log SET action = 'outra'")
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("DELETE FROM biblo.audit_log")
    with pytest.raises(asyncpg.RaiseError, match="imutável"):
        await conn.execute("TRUNCATE biblo.audit_log")


@needs_db
async def test_client_with_audit_history_cannot_be_deleted(conn: asyncpg.Connection) -> None:
    client = await conn.fetchval(
        "INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes)"
        " VALUES ('c', 'pfx_audit', 'h', '{ler}') RETURNING id"
    )
    await conn.execute("INSERT INTO biblo.audit_log (actor, client_id, action) VALUES ('c', $1, 'token.criar')", client)
    with pytest.raises(asyncpg.ForeignKeyViolationError):  # revogar = active false; apagar perderia a autoria
        await conn.execute("DELETE FROM biblo.api_clients WHERE id = $1", client)
    await conn.execute("UPDATE biblo.api_clients SET active = false, revoked_at = now() WHERE id = $1", client)
