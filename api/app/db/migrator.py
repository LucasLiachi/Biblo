"""Migrações SQL numeradas (`migrations/NNNN_nome.sql`) com a tabela `public.schema_migrations`.

Escolha (KB-T01): o código fala com o banco em SQL cru via asyncpg, sem ORM. Alembic traria SQLAlchemy e um driver
síncrono só para executar arquivos SQL; um runner de ~100 linhas faz o mesmo com o pool que já existe.

Regras:
- cada arquivo roda numa transação própria (tudo ou nada) com `search_path = public`;
- um advisory lock serializa boots concorrentes (vários workers/containers);
- o checksum (sha256) de cada migração aplicada é conferido: arquivo editado depois de aplicado é recusado;
- banco com versão que o código não conhece é recusado (código mais velho que o banco);
- banco legado (o antigo `schema.sql` aplicado direto, sem `schema_migrations`) com índice na versão 3 é marcado como
  baseline da 0001 sem rodá-la, para preservar o índice; versões mais antigas do índice (descartável) são recriadas,
  como o `ensure_schema` antigo fazia.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path

import asyncpg

MIGRATIONS_DIR = Path(__file__).parent / "migrations"
_NAME = re.compile(r"^(\d{4})_([a-z0-9_]+)\.sql$")
_LOCK_KEY = 0x42_49_42_4C_4F_4D_47  # "BIBLOMG"
#: versão do índice gravada pelo `schema.sql` antigo, equivalente à migração 0001.
LEGACY_INDEX_VERSION = 3
#: só para banco pré-migrador (sem schema_migrations) com índice antigo; a 0004 remove documents e links depois.
LEGACY_TABLES = ("links", "chunks", "documents", "index_meta")


class MigrationError(RuntimeError):
    """Conjunto de migrações inconsistente com o banco ou com o disco."""


@dataclass(frozen=True)
class Migration:
    version: int
    name: str
    sql: str
    checksum: str


@dataclass
class MigrationResult:
    applied: list[int] = field(default_factory=list)
    baselined: bool = False
    legacy_reset: bool = False


def load_migrations(directory: Path = MIGRATIONS_DIR) -> list[Migration]:
    migrations = []
    for path in sorted(directory.glob("*.sql")):
        match = _NAME.match(path.name)
        if not match:
            raise MigrationError(f"nome de migração inválido: {path.name} (use NNNN_nome.sql)")
        sql = path.read_text(encoding="utf-8")
        migrations.append(Migration(int(match[1]), match[2], sql, hashlib.sha256(sql.encode("utf-8")).hexdigest()))
    for expected, m in enumerate(migrations, start=1):
        if m.version != expected:
            raise MigrationError(f"migração {expected:04d} ausente (encontrada {m.version:04d}_{m.name}.sql)")
    return migrations


async def migrate(conn: asyncpg.Connection, migrations: list[Migration] | None = None) -> MigrationResult:
    """Aplica as migrações pendentes. Idempotente e seguro com boots concorrentes."""
    migrations = load_migrations() if migrations is None else migrations
    result = MigrationResult()
    await conn.execute("SELECT pg_advisory_lock($1)", _LOCK_KEY)
    try:
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.schema_migrations (
                version INT PRIMARY KEY,
                name TEXT NOT NULL,
                checksum TEXT NOT NULL,
                baseline BOOLEAN NOT NULL DEFAULT false,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
            """
        )
        applied = {
            r["version"]: r["checksum"] for r in await conn.fetch("SELECT version, checksum FROM public.schema_migrations")
        }
        known = {m.version: m for m in migrations}

        unknown = sorted(set(applied) - set(known))
        if unknown:
            raise MigrationError(f"banco tem migração {unknown[0]:04d} que este código não conhece; atualize a API")
        for version, checksum in applied.items():
            if known[version].checksum != checksum:
                raise MigrationError(f"migração {version:04d}_{known[version].name}.sql mudou depois de aplicada; crie uma nova")

        if not applied and migrations and await _has_legacy_index(conn):
            index_version = await _legacy_index_version(conn)
            if index_version == LEGACY_INDEX_VERSION:
                first = migrations[0]
                await conn.execute(
                    "INSERT INTO public.schema_migrations (version, name, checksum, baseline) VALUES ($1, $2, $3, true)",
                    first.version,
                    first.name,
                    first.checksum,
                )
                applied[first.version] = first.checksum
                result.baselined = True
            else:
                # Índice de uma versão anterior: derivado do disco, recriado como o ensure_schema antigo fazia.
                await conn.execute("DROP TABLE IF EXISTS " + ", ".join(f"public.{t}" for t in LEGACY_TABLES) + " CASCADE")
                result.legacy_reset = True

        for m in migrations:
            if m.version in applied:
                continue
            async with conn.transaction():
                await conn.execute("SET LOCAL search_path TO public")
                try:
                    await conn.execute(m.sql)
                except asyncpg.PostgresError as exc:
                    raise MigrationError(f"migração {m.version:04d}_{m.name}.sql falhou: {exc}") from exc
                await conn.execute(
                    "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
                    m.version,
                    m.name,
                    m.checksum,
                )
            result.applied.append(m.version)
    finally:
        await conn.execute("SELECT pg_advisory_unlock($1)", _LOCK_KEY)
    return result


async def _has_legacy_index(conn: asyncpg.Connection) -> bool:
    return bool(await conn.fetchval("SELECT to_regclass('public.documents') IS NOT NULL"))


async def _legacy_index_version(conn: asyncpg.Connection) -> int | None:
    has_version = await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'index_meta' AND column_name = 'schema_version')"
    )
    if not has_version:
        return None
    value = await conn.fetchval("SELECT schema_version FROM public.index_meta WHERE id = 1")
    return int(value) if value is not None else None


async def rollback(conn: asyncpg.Connection, version: int, directory: Path = MIGRATIONS_DIR) -> None:
    """Desfaz a migração `version` com `down/NNNN.sql`. Só a última aplicada, numa transação.

    ⛔ Destrutivo (a reversão da 0002 apaga o schema biblo): só com confirmação humana e backup (Constitution § 8).
    Não é chamado pela API.
    """
    down = directory / "down" / f"{version:04d}.sql"
    await conn.execute("SELECT pg_advisory_lock($1)", _LOCK_KEY)
    try:
        latest = await conn.fetchval("SELECT max(version) FROM public.schema_migrations")
        if latest != version:
            raise MigrationError(f"só a última migração aplicada pode ser desfeita (pedida {version:04d}, última {latest})")
        if not down.is_file():
            raise MigrationError(f"migração {version:04d} não tem reversão ({down.name} ausente)")
        async with conn.transaction():
            await conn.execute("SET LOCAL search_path TO public")
            await conn.execute(down.read_text(encoding="utf-8"))
            await conn.execute("DELETE FROM public.schema_migrations WHERE version = $1", version)
    finally:
        await conn.execute("SELECT pg_advisory_unlock($1)", _LOCK_KEY)
