"""Boot da API: migração falha derruba a subida; banco fora do ar continua tolerado (KB-T08)."""

from contextlib import asynccontextmanager
from typing import Any

import pytest

from app import main
from app.db.migrator import MigrationError


class _FakePool:
    @asynccontextmanager
    async def acquire(self) -> Any:
        yield object()


async def _noop(*_a: Any, **_k: Any) -> None:
    return None


@pytest.fixture(autouse=True)
def _isolate(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    monkeypatch.setattr(main.settings, "LIBRARIES_ROOT", tmp_path)
    monkeypatch.setattr(main.llm_settings, "load", lambda: {})
    monkeypatch.setattr(main.llm_settings, "apply", lambda _s: None)
    monkeypatch.setattr(main.db, "close", _noop)


async def test_migration_error_aborts_startup(monkeypatch: pytest.MonkeyPatch) -> None:
    async def connect() -> _FakePool:
        return _FakePool()

    async def ensure_schema(_conn: Any) -> bool:
        raise MigrationError("migração 0003 mudou depois de aplicada")

    monkeypatch.setattr(main.db, "connect", connect)
    monkeypatch.setattr(main.db, "ensure_schema", ensure_schema)
    with pytest.raises(MigrationError):
        async with main.lifespan(main.app):
            pytest.fail("a API não pode subir com migração falha")


async def test_database_down_still_boots(monkeypatch: pytest.MonkeyPatch) -> None:
    async def connect() -> _FakePool:
        raise OSError("sem banco")

    monkeypatch.setattr(main.db, "connect", connect)
    async with main.lifespan(main.app):
        pass
