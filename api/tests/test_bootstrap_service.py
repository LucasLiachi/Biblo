"""Provisionamento do cliente de serviço `vegapunk` (KB-T09, B10/B11) contra um Postgres descartável (BIBLO_TEST_DB=1)."""

import logging
import os
import stat
import uuid
from collections.abc import AsyncIterator
from pathlib import Path

import asyncpg
import httpx
import pytest

from app import db
from app.config import settings
from app.main import app
from app.services import auth, bootstrap_service, notes_deps
from app.services.bootstrap_service import CLIENT_NAME, TOKEN_FILENAME, VEGAPUNK_SCOPES, ensure_vegapunk_client

pytestmark = pytest.mark.skipif(os.environ.get("BIBLO_TEST_DB") != "1", reason="defina BIBLO_TEST_DB=1 com Postgres acessível")

HUMAN = {"X-Biblo-Token": settings.SESSION_TOKEN}


async def _admin() -> asyncpg.Connection:
    return await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database="postgres"
    )


@pytest.fixture
async def pool(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[asyncpg.Pool]:
    name = f"biblo_kbt09_{uuid.uuid4().hex[:12]}"
    admin = await _admin()
    await admin.execute(f"CREATE DATABASE {name}")
    p = await asyncpg.create_pool(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        database=name,
        min_size=1,
        max_size=4,
        server_settings=db.SERVER_SETTINGS,
    )
    try:
        async with p.acquire() as conn:
            await db.ensure_schema(conn)
        monkeypatch.setattr(db, "_pool", p)
        app.dependency_overrides[notes_deps.get_pool] = lambda: p
        auth.reset_limits()
        yield p
    finally:
        app.dependency_overrides.pop(notes_deps.get_pool, None)
        await auth.drain_background()
        await p.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        await admin.close()


def _token(d: Path) -> str:
    return (d / TOKEN_FILENAME).read_text().strip()


async def _clients(pool: asyncpg.Pool) -> list[asyncpg.Record]:
    return await pool.fetch("SELECT * FROM biblo.api_clients ORDER BY created_at, name")


async def test_creates_client_and_token_file_with_exact_scopes_and_only_the_hash(pool: asyncpg.Pool, tmp_path: Path) -> None:
    assert await ensure_vegapunk_client(pool, tmp_path) == "provisionado"
    (row,) = await _clients(pool)
    assert row["name"] == CLIENT_NAME == "vegapunk" and row["active"]
    assert list(row["scopes"]) == VEGAPUNK_SCOPES == ["ler", "publicar"]
    f = tmp_path / "vegapunk.token"
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    raw = f.read_text()
    token = raw.strip()
    assert raw == token + "\n" and auth.parse_prefix(token) == row["token_prefix"]
    assert token != row["token_hash"] and token not in row["token_hash"] and auth.verify_token(row["token_hash"], token)
    assert [p.name for p in tmp_path.iterdir()] == ["vegapunk.token"]


async def test_second_boot_changes_nothing(pool: asyncpg.Pool, tmp_path: Path) -> None:
    await ensure_vegapunk_client(pool, tmp_path)
    before = (
        _token(tmp_path),
        [dict(r) for r in await _clients(pool)],
        await pool.fetchval("SELECT count(*) FROM biblo.audit_log"),
    )
    assert await ensure_vegapunk_client(pool, tmp_path) == "inalterado"
    assert await ensure_vegapunk_client(pool, tmp_path) == "inalterado"
    after = (
        _token(tmp_path),
        [dict(r) for r in await _clients(pool)],
        await pool.fetchval("SELECT count(*) FROM biblo.audit_log"),
    )
    assert before == after


@pytest.mark.parametrize("damage", ["apagado", "outro_valor", "mesmo_prefixo", "vazio", "lixo"])
async def test_rotates_when_the_file_is_missing_or_does_not_match(pool: asyncpg.Pool, tmp_path: Path, damage: str) -> None:
    await ensure_vegapunk_client(pool, tmp_path)
    old = _token(tmp_path)
    f = tmp_path / TOKEN_FILENAME
    if damage == "apagado":
        f.unlink()
    else:
        other = auth.generate_token().token
        forged = old.rsplit("_", 1)[0] + "_segredo-errado"  # prefixo do cliente, segredo trocado
        f.write_text({"outro_valor": other, "mesmo_prefixo": forged, "vazio": "", "lixo": "isto-nao-e-token"}[damage] + "\n")
    assert await ensure_vegapunk_client(pool, tmp_path) == "rotacionado"
    new = _token(tmp_path)
    assert new != old and stat.S_IMODE(f.stat().st_mode) == 0o600
    rows = await _clients(pool)
    assert len(rows) == 2
    active = [r for r in rows if r["active"]]
    assert len(active) == 1 and active[0]["name"] == "vegapunk" and auth.verify_token(active[0]["token_hash"], new)
    revoked = next(r for r in rows if not r["active"])
    assert revoked["revoked_at"] is not None and not auth.verify_token(revoked["token_hash"], new)
    assert auth.verify_token(revoked["token_hash"], old)  # o antigo existe só revogado
    assert await ensure_vegapunk_client(pool, tmp_path) == "inalterado"


async def test_respects_a_client_revoked_by_the_human_while_the_token_file_exists(
    pool: asyncpg.Pool, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    await ensure_vegapunk_client(pool, tmp_path)
    old = _token(tmp_path)
    await pool.execute("UPDATE biblo.api_clients SET active = false, revoked_at = now() WHERE name = 'vegapunk'")
    before = [dict(r) for r in await _clients(pool)]
    with caplog.at_level(logging.DEBUG):
        assert await ensure_vegapunk_client(pool, tmp_path) == "revogado"
    assert _token(tmp_path) == old and [dict(r) for r in await _clients(pool)] == before
    assert not [r for r in await _clients(pool) if r["active"]]
    assert await pool.fetchval("SELECT count(*) FROM biblo.audit_log WHERE action = 'cliente.revogado_respeitado'") == 1
    assert str(tmp_path / TOKEN_FILENAME) in caplog.text and old not in caplog.text


async def test_provisions_again_when_the_revoked_client_has_no_token_file(pool: asyncpg.Pool, tmp_path: Path) -> None:
    await ensure_vegapunk_client(pool, tmp_path)
    old = _token(tmp_path)
    await pool.execute("UPDATE biblo.api_clients SET active = false, revoked_at = now() WHERE name = 'vegapunk'")
    (tmp_path / TOKEN_FILENAME).unlink()  # intenção humana explícita
    assert await ensure_vegapunk_client(pool, tmp_path) == "rotacionado"
    assert _token(tmp_path) != old
    assert [r["name"] for r in await _clients(pool) if r["active"]] == ["vegapunk"]
    assert await pool.fetchval("SELECT count(*) FROM biblo.audit_log WHERE action = 'cliente.revogado'") == 0


async def test_audit_happens_before_the_file_write_which_is_the_last_step(
    pool: asyncpg.Pool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []
    real_audit, real_write = auth.audit, bootstrap_service.write_secret_atomic

    async def spy_audit(conn: asyncpg.Connection, **kw: object) -> None:
        events.append(f"audit:{kw['action']}")
        await real_audit(conn, **kw)  # type: ignore[arg-type]

    def spy_write(*a: object, **k: object) -> bool:
        events.append("write")
        return real_write(*a, **k)  # type: ignore[arg-type]

    monkeypatch.setattr(auth, "audit", spy_audit)
    monkeypatch.setattr(bootstrap_service, "write_secret_atomic", spy_write)
    await ensure_vegapunk_client(pool, tmp_path)
    assert events == ["audit:cliente.provisionado", "write"]


def test_read_token_refuses_symlinks_and_non_regular_files(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.write_text("bbl_abc_segredo\n")
    link = tmp_path / "link"
    link.symlink_to(real)
    assert bootstrap_service._read_token(real) == "bbl_abc_segredo"
    assert bootstrap_service._read_token(link) is None
    assert bootstrap_service._read_token(tmp_path) is None
    assert bootstrap_service._read_token(tmp_path / "nada") is None


async def test_a_pre_existing_human_created_client_with_a_matching_file_is_kept(pool: asyncpg.Pool, tmp_path: Path) -> None:
    issued = auth.generate_token()
    await pool.execute(
        "INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes) "
        "VALUES ('vegapunk', $1, $2, ARRAY['ler','publicar','escrever'])",
        issued.prefix,
        issued.hash,
    )
    (tmp_path / TOKEN_FILENAME).write_text(issued.token + "\n")
    await ensure_vegapunk_client(pool, tmp_path)
    (row,) = await _clients(pool)
    assert auth.verify_token(row["token_hash"], issued.token) and list(row["scopes"]) == ["ler", "publicar"]  # sem 'escrever'


async def test_missing_directory_warns_without_secret_and_changes_nothing(
    pool: asyncpg.Pool, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    missing = tmp_path / "nao-existe"
    with caplog.at_level(logging.DEBUG):
        assert await ensure_vegapunk_client(pool, missing) == "sem_diretorio"
    assert str(missing) in caplog.text and not missing.exists()
    assert await _clients(pool) == []


async def test_audit_records_provisioning_without_the_value(
    pool: asyncpg.Pool, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.DEBUG):
        await ensure_vegapunk_client(pool, tmp_path)
        (tmp_path / TOKEN_FILENAME).unlink()
        await ensure_vegapunk_client(pool, tmp_path)
    rows = await pool.fetch("SELECT actor, action, details::text AS d FROM biblo.audit_log ORDER BY id")
    assert [r["action"] for r in rows] == ["cliente.provisionado", "cliente.revogado", "cliente.provisionado"]
    assert all(r["actor"] == "sistema" for r in rows)
    secrets_ = [_token(tmp_path)] + [r["token_hash"] for r in await _clients(pool)]
    blob = " ".join(r["d"] for r in rows) + caplog.text
    assert all(s not in blob for s in secrets_)
    assert "rotacionado" in caplog.text and str(tmp_path / TOKEN_FILENAME) in caplog.text


async def test_concurrent_boots_provision_a_single_active_client(pool: asyncpg.Pool, tmp_path: Path) -> None:
    import asyncio

    results = await asyncio.gather(*(ensure_vegapunk_client(pool, tmp_path) for _ in range(4)))
    assert results.count("provisionado") == 1 and results.count("inalterado") == 3
    assert len(await _clients(pool)) == 1
    assert auth.verify_token((await _clients(pool))[0]["token_hash"], _token(tmp_path))


async def test_write_failure_rolls_back_the_database(pool: asyncpg.Pool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*_: object, **__: object) -> bool:
        raise OSError("disco cheio")

    monkeypatch.setattr(bootstrap_service, "write_secret_atomic", boom)
    with pytest.raises(OSError):
        await ensure_vegapunk_client(pool, tmp_path)
    assert await _clients(pool) == [] and list(tmp_path.iterdir()) == []


# ── O token provisionado, na API real: ler e publicar sim; editar/apagar nota não ─────────────────────────


async def test_service_token_reads_but_cannot_patch_or_delete_notes_nor_use_human_routes(
    pool: asyncpg.Pool, tmp_path: Path
) -> None:
    await ensure_vegapunk_client(pool, tmp_path)
    bearer = {"Authorization": f"Bearer {_token(tmp_path)}"}
    lib = await pool.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ('rascunhos', 'R') RETURNING id::text")
    note_id = str(uuid.uuid4())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        created = await c.post(
            "/api/v1/notes",
            headers={**HUMAN, "Content-Type": "application/json"},
            json={
                "library_id": lib,
                "folder_id": None,
                "slug": "n1",
                "title": "N",
                "frontmatter": {"tipo": "permanente"},
                "body": "x",
            },
        )
        assert created.status_code == 201, created.text
        note_id = created.json()["id"]
        # ler: ok
        assert (await c.get(f"/api/v1/notes/{note_id}", headers=bearer)).status_code == 200
        assert (await c.get("/api/v1/notes", headers=bearer)).status_code == 200
        # sem 'escrever': editar, arquivar, mover e rotas de gestão são negados
        patch = await c.patch(f"/api/v1/notes/{note_id}", headers={**bearer, "If-Match": '"1"'}, json={"title": "Hack"})
        delete = await c.delete(f"/api/v1/notes/{note_id}", headers={**bearer, "If-Match": '"1"'})
        assert patch.status_code == 403 and delete.status_code == 403
        assert (await c.get("/api/v1/clients", headers=bearer)).status_code == 403
        # a nota segue intacta
        assert await pool.fetchval("SELECT title FROM biblo.notes WHERE id = $1::uuid", note_id) == "N"
        assert await pool.fetchval("SELECT status FROM biblo.notes WHERE id = $1::uuid", note_id) == "ativa"


async def test_provisioned_scopes_pass_publish_and_read_dependencies_but_not_write(pool: asyncpg.Pool, tmp_path: Path) -> None:
    """Mesmas dependências que as rotas de entrega (publicar) e de escrita (escrever) vão usar."""
    from fastapi import APIRouter, Depends

    from app.middlewares.access import require_read, require_scope

    router = APIRouter(prefix="/api/v1/_kbt09")

    @router.get("/ler")
    async def _ler(_: object = Depends(require_read)) -> dict[str, bool]:
        return {"ok": True}

    @router.post("/criar")
    async def _criar(_: object = Depends(require_scope("publicar", "escrever"))) -> dict[str, bool]:
        return {"ok": True}

    @router.post("/entregar")
    async def _entregar(_: object = Depends(require_scope("publicar"))) -> dict[str, bool]:
        return {"ok": True}

    @router.delete("/nota")
    async def _apagar(_: object = Depends(require_scope("escrever"))) -> dict[str, bool]:
        return {"ok": True}

    app.include_router(router)
    try:
        await ensure_vegapunk_client(pool, tmp_path)
        bearer = {"Authorization": f"Bearer {_token(tmp_path)}", "Content-Type": "application/json"}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
            assert (await c.get("/api/v1/_kbt09/ler", headers=bearer)).status_code == 200
            assert (await c.post("/api/v1/_kbt09/criar", headers=bearer)).status_code == 200
            assert (await c.post("/api/v1/_kbt09/entregar", headers=bearer)).status_code == 200
            assert (await c.delete("/api/v1/_kbt09/nota", headers=bearer)).status_code == 403
    finally:
        app.router.routes[:] = [r for r in app.router.routes if not getattr(r, "path", "").startswith("/api/v1/_kbt09")]


async def test_athena_client_is_provisioned_with_read_only_scope_and_mode_600(pool: asyncpg.Pool, tmp_path: Path) -> None:
    first = await bootstrap_service.ensure_service_clients(pool, tmp_path)
    assert first == {"vegapunk": "provisionado", "athena": "provisionado"}
    rows = {r["name"]: r for r in await _clients(pool)}
    assert list(rows["athena"]["scopes"]) == bootstrap_service.ATHENA_SCOPES == ["ler"]
    assert list(rows["vegapunk"]["scopes"]) == VEGAPUNK_SCOPES
    f = tmp_path / "athena.token"
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    token = f.read_text().strip()
    assert auth.verify_token(rows["athena"]["token_hash"], token) and token not in rows["athena"]["token_hash"]
    assert token != (tmp_path / "vegapunk.token").read_text().strip()
    assert sorted(p.name for p in tmp_path.iterdir()) == ["athena.token", "vegapunk.token"]
    assert await bootstrap_service.ensure_service_clients(pool, tmp_path) == {"vegapunk": "inalterado", "athena": "inalterado"}


async def test_athena_revoked_client_is_respected_and_does_not_touch_vegapunk(pool: asyncpg.Pool, tmp_path: Path) -> None:
    await bootstrap_service.ensure_service_clients(pool, tmp_path)
    old = (tmp_path / "athena.token").read_text()
    await pool.execute("UPDATE biblo.api_clients SET active = false, revoked_at = now() WHERE name = 'athena'")
    assert await bootstrap_service.ensure_service_clients(pool, tmp_path) == {"vegapunk": "inalterado", "athena": "revogado"}
    assert (tmp_path / "athena.token").read_text() == old
    assert [r["name"] for r in await _clients(pool) if r["active"]] == ["vegapunk"]


async def test_athena_token_reads_notes_search_but_cannot_write(pool: asyncpg.Pool, tmp_path: Path) -> None:
    await bootstrap_service.ensure_service_clients(pool, tmp_path)
    h = {"Authorization": f"Bearer {(tmp_path / 'athena.token').read_text().strip()}"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        assert (await c.get("/api/v1/search", params={"q": "x"}, headers=h)).status_code == 200
        assert (await c.get("/api/v1/clients", headers=h)).status_code == 403
        assert (await c.post("/api/v1/notes", headers=h, json={})).status_code == 403


async def test_athena_token_goes_to_dedicated_dir_without_vegapunk_token(pool: asyncpg.Pool, tmp_path: Path) -> None:
    vdir, adir = tmp_path / "svc", tmp_path / "athena"
    vdir.mkdir()
    adir.mkdir()
    result = await bootstrap_service.ensure_service_clients(pool, vdir, adir)
    assert result == {"vegapunk": "provisionado", "athena": "provisionado"}
    assert [p.name for p in adir.iterdir()] == ["athena.token"]
    assert [p.name for p in vdir.iterdir()] == ["vegapunk.token"]
