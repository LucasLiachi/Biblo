"""Clientes de serviço, escopos e auditoria contra o banco (KB-T02, CA6; § 3.1 api_clients/audit_log; § 9 B3).

Roda com BIBLO_TEST_DB=1 contra um Postgres 17 + pgvector descartável: cada teste cria e apaga um database próprio
(`biblo_auth_<hex>`), nunca o `biblo` da instância.

As rotas de notas, pastas e entregas ainda não existem (KB-T03/KB-T05). O CA6 é provado com rotas de teste que usam as
mesmas dependências que elas vão usar: `ler` para leitura, `publicar` (ou `escrever`) para criar nota/revisão e
entregar, e só `escrever` para apagar, mover, arquivar e mexer em pastas.
"""

import json
import logging
import os
import uuid
from collections.abc import AsyncIterator

import asyncpg
import httpx
import pytest
from fastapi import APIRouter, Depends

from app import db
from app.config import settings
from app.main import app
from app.middlewares.access import Principal, require_human_session, require_read, require_scope
from app.services import auth

pytestmark = pytest.mark.skipif(os.environ.get("BIBLO_TEST_DB") != "1", reason="defina BIBLO_TEST_DB=1 com Postgres acessível")

SESSION = {"X-Biblo-Token": settings.SESSION_TOKEN}
JSON = {"Content-Type": "application/json"}
HUMAN_JSON = {**SESSION, **JSON}

# ── Rotas de teste: uma por escopo e por operação do CA6 ──────────────────────────────────────────────────

_probe = APIRouter(prefix="/api/v1/_teste")


def _who(p: Principal) -> dict[str, object]:
    return {"kind": p.kind, "actor": p.actor, "client_id": str(p.client_id) if p.client_id else None}


@_probe.get("/notas")  # leitura: ler ou escrever (decisão do planner); publicar não lê sozinho
async def _ler(p: Principal = Depends(require_read)) -> dict[str, object]:
    return _who(p)


@_probe.post("/notas")  # criar nota ou revisão nova
async def _criar(p: Principal = Depends(require_scope("publicar", "escrever"))) -> dict[str, object]:
    return _who(p)


@_probe.post("/entregas")
async def _entregar(p: Principal = Depends(require_scope("publicar"))) -> dict[str, object]:
    return _who(p)


@_probe.delete("/notas")  # apagar/arquivar
async def _arquivar(p: Principal = Depends(require_scope("escrever"))) -> dict[str, object]:
    return _who(p)


@_probe.post("/notas/mover")
async def _mover(p: Principal = Depends(require_scope("escrever"))) -> dict[str, object]:
    return _who(p)


@_probe.post("/pastas")
async def _pastas(p: Principal = Depends(require_scope("escrever"))) -> dict[str, object]:
    return _who(p)


@_probe.get("/humano")
async def _humano(p: Principal = Depends(require_human_session)) -> dict[str, object]:
    return _who(p)


if not any(getattr(r, "path", "").startswith("/api/v1/_teste") for r in app.routes):
    app.include_router(_probe)

PROBES = {
    "ler": ("GET", "/api/v1/_teste/notas"),
    "criar": ("POST", "/api/v1/_teste/notas"),
    "entregar": ("POST", "/api/v1/_teste/entregas"),
    "arquivar": ("DELETE", "/api/v1/_teste/notas"),
    "mover": ("POST", "/api/v1/_teste/notas/mover"),
    "pastas": ("POST", "/api/v1/_teste/pastas"),
}


# ── Banco descartável ──────────────────────────────────────────────────────────────────────────────────────


async def _admin() -> asyncpg.Connection:
    return await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database="postgres"
    )


@pytest.fixture
async def pool(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[asyncpg.Pool]:
    name = f"biblo_auth_{uuid.uuid4().hex[:12]}"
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
        yield p
    finally:
        await auth.drain_background()
        await p.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        await admin.close()


@pytest.fixture(autouse=True)
def _fresh_limits() -> None:
    auth.reset_limits()


@pytest.fixture
async def client(pool: asyncpg.Pool) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        yield c


async def _create(client: httpx.AsyncClient, name: str, scopes: list[str]) -> dict:
    res = await client.post("/api/v1/clients", json={"name": name, "scopes": scopes}, headers=HUMAN_JSON)
    assert res.status_code == 201, res.text
    return res.json()


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", **JSON}


async def _call(client: httpx.AsyncClient, probe: str, headers: dict[str, str]) -> httpx.Response:
    method, path = PROBES[probe]
    return await client.request(method, path, headers=headers)


# ── CA6 ────────────────────────────────────────────────────────────────────────────────────────────────────


async def test_ca6_ler_reads_but_never_writes_nor_delivers(client: httpx.AsyncClient) -> None:
    c = await _create(client, "athena", ["ler"])
    h = _bearer(c["token"])
    res = await _call(client, "ler", h)
    assert res.status_code == 200 and res.json() == {"kind": "servico", "actor": "cliente:athena", "client_id": c["id"]}
    for probe in ("criar", "entregar", "arquivar", "mover", "pastas"):
        assert (await _call(client, probe, h)).status_code == 403, probe


async def test_ca6_publicar_creates_and_delivers_but_cannot_delete_move_archive_or_folders(client: httpx.AsyncClient) -> None:
    c = await _create(client, "vegapunk", ["publicar"])
    h = _bearer(c["token"])
    assert (await _call(client, "criar", h)).status_code == 200
    assert (await _call(client, "entregar", h)).status_code == 200
    for probe in ("arquivar", "mover", "pastas", "ler"):  # escopos explícitos: publicar não implica ler
        res = await _call(client, probe, h)
        assert res.status_code == 403, probe
        assert "escopo" in res.json()["detail"].lower()


async def test_ca6_escrever_and_combined_scopes(client: httpx.AsyncClient) -> None:
    w = _bearer((await _create(client, "editor", ["escrever"]))["token"])
    for probe in ("ler", "criar", "arquivar", "mover", "pastas"):
        assert (await _call(client, probe, w)).status_code == 200, probe
    assert (await _call(client, "entregar", w)).status_code == 403  # entrega é do produtor (publicar)
    both = _bearer((await _create(client, "vegapunk", ["ler", "publicar"]))["token"])
    assert (await _call(client, "ler", both)).status_code == 200
    assert (await _call(client, "entregar", both)).status_code == 200
    assert (await _call(client, "mover", both)).status_code == 403


async def test_ca6_without_token_is_401(client: httpx.AsyncClient) -> None:
    for probe in PROBES:
        res = await _call(client, probe, JSON)
        assert res.status_code == 401, probe


async def test_ca6_revoked_token_is_401(client: httpx.AsyncClient, pool: asyncpg.Pool) -> None:
    c = await _create(client, "vegapunk", ["ler", "publicar"])
    h = _bearer(c["token"])
    assert (await _call(client, "ler", h)).status_code == 200
    res = await client.delete(f"/api/v1/clients/{c['id']}", headers=SESSION)
    assert res.status_code == 200
    assert res.json()["active"] is False and res.json()["revoked_at"]
    for probe in ("ler", "entregar"):
        assert (await _call(client, probe, h)).status_code == 401, probe
    async with pool.acquire() as conn:  # revogar nunca apaga
        assert await conn.fetchval("SELECT count(*) FROM biblo.api_clients WHERE id = $1", uuid.UUID(c["id"])) == 1


async def test_wrong_secret_with_known_prefix_is_401(client: httpx.AsyncClient) -> None:
    c = await _create(client, "athena", ["ler"])
    forged = c["token_prefix"] + "_" + "A" * 43
    assert (await _call(client, "ler", _bearer(forged))).status_code == 401
    assert (await _call(client, "ler", _bearer(auth.generate_token().token))).status_code == 401  # prefixo desconhecido


async def test_human_session_is_superuser_on_every_scope(client: httpx.AsyncClient) -> None:
    for probe in PROBES:
        res = await _call(client, probe, HUMAN_JSON)
        assert res.status_code == 200 and res.json()["kind"] == "humano", probe


async def test_service_token_cannot_use_human_only_routes(client: httpx.AsyncClient) -> None:
    c = await _create(client, "tudo", ["ler", "publicar", "escrever"])
    h = _bearer(c["token"])
    assert (await client.get("/api/v1/_teste/humano", headers=h)).status_code == 403
    assert (await client.get("/api/v1/clients", headers=h)).status_code == 403
    assert (await client.post("/api/v1/clients", json={"name": "x", "scopes": ["ler"]}, headers=h)).status_code == 403
    assert (await client.delete(f"/api/v1/clients/{c['id']}", headers=h)).status_code == 403


# ── Rotas de clientes ──────────────────────────────────────────────────────────────────────────────────────


async def test_create_returns_token_once_and_listing_never_shows_it(client: httpx.AsyncClient) -> None:
    c = await _create(client, "vegapunk", ["publicar", "ler"])
    assert set(c) == {"id", "name", "token_prefix", "scopes", "active", "created_at", "last_used_at", "revoked_at", "token"}
    assert c["token"].startswith(c["token_prefix"] + "_")
    assert c["scopes"] == ["ler", "publicar"] and c["active"] is True and c["last_used_at"] is None
    listing = await client.get("/api/v1/clients", headers=SESSION)
    assert listing.status_code == 200
    body = listing.text
    assert c["token"] not in body and c["token"][len(c["token_prefix"]) + 1 :] not in body
    assert "token_hash" not in body and "$argon2" not in body
    (item,) = listing.json()["items"]
    assert item["token_prefix"] == c["token_prefix"] and "token" not in item


@pytest.mark.parametrize(
    "payload",
    [
        {"name": "x", "scopes": []},
        {"name": "x", "scopes": ["admin"]},
        {"name": "x", "scopes": ["ler", "ler"]},
        {"name": "   ", "scopes": ["ler"]},
        {"scopes": ["ler"]},
        {"name": "x", "scopes": ["ler"], "token": "bbl_escolhido_pelo_cliente"},
    ],
)
async def test_create_validates_input(client: httpx.AsyncClient, payload: dict) -> None:
    assert (await client.post("/api/v1/clients", json=payload, headers=HUMAN_JSON)).status_code == 422


async def test_duplicate_name_is_409(client: httpx.AsyncClient) -> None:
    await _create(client, "athena", ["ler"])
    res = await client.post("/api/v1/clients", json={"name": "athena", "scopes": ["ler"]}, headers=HUMAN_JSON)
    assert res.status_code == 409


async def test_revoke_unknown_is_404_and_revoke_twice_is_idempotent(client: httpx.AsyncClient, pool: asyncpg.Pool) -> None:
    assert (await client.delete(f"/api/v1/clients/{uuid.uuid4()}", headers=SESSION)).status_code == 404
    assert (await client.delete("/api/v1/clients/nao-e-uuid", headers=SESSION)).status_code == 422
    c = await _create(client, "athena", ["ler"])
    first = await client.delete(f"/api/v1/clients/{c['id']}", headers=SESSION)
    second = await client.delete(f"/api/v1/clients/{c['id']}", headers=SESSION)
    assert second.status_code == 200 and second.json()["revoked_at"] == first.json()["revoked_at"]
    async with pool.acquire() as conn:
        n = await conn.fetchval("SELECT count(*) FROM biblo.audit_log WHERE action = 'cliente.revogado'")
    assert n == 1  # só a revogação efetiva é auditada


async def test_last_used_at_is_updated_after_use(client: httpx.AsyncClient) -> None:
    c = await _create(client, "athena", ["ler"])
    assert (await _call(client, "ler", _bearer(c["token"]))).status_code == 200
    await auth.drain_background()
    (item,) = (await client.get("/api/v1/clients", headers=SESSION)).json()["items"]
    assert item["last_used_at"] is not None


async def test_last_used_failure_does_not_break_the_request(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    c = await _create(client, "athena", ["ler"])

    async def boom(*_: object) -> None:
        raise RuntimeError("banco caiu no meio")

    monkeypatch.setattr(auth, "_touch_last_used", boom)
    assert (await _call(client, "ler", _bearer(c["token"]))).status_code == 200
    await auth.drain_background()


# ── Auditoria e segredo ────────────────────────────────────────────────────────────────────────────────────


async def _audit(pool: asyncpg.Pool) -> list[asyncpg.Record]:
    async with pool.acquire() as conn:
        return await conn.fetch(
            "SELECT actor, client_id, action, target_type, target_id, details FROM biblo.audit_log ORDER BY id"
        )


async def test_audit_records_create_revoke_and_denials(client: httpx.AsyncClient, pool: asyncpg.Pool) -> None:
    c = await _create(client, "vegapunk", ["publicar"])
    cid = uuid.UUID(c["id"])
    h = _bearer(c["token"])
    assert (await _call(client, "mover", h)).status_code == 403
    assert (await _call(client, "ler", _bearer(c["token_prefix"] + "_errado"))).status_code == 401
    await client.delete(f"/api/v1/clients/{c['id']}", headers=SESSION)
    assert (await _call(client, "criar", h)).status_code == 401
    assert (await _call(client, "ler", _bearer(auth.generate_token().token))).status_code == 401
    rows = await _audit(pool)
    got = [(r["actor"], r["client_id"], r["action"], json.loads(r["details"]).get("motivo")) for r in rows]
    assert got == [
        ("humano", cid, "cliente.criado", None),
        ("cliente:vegapunk", cid, "acesso.negado", "escopo_insuficiente"),
        ("cliente:vegapunk", cid, "acesso.negado", "segredo_invalido"),
        ("humano", cid, "cliente.revogado", None),
        ("cliente:vegapunk", cid, "acesso.negado", "token_revogado"),
        ("anonimo", None, "acesso.negado", "token_desconhecido"),
    ]
    created = json.loads(rows[0]["details"])
    assert created == {"nome": "vegapunk", "escopos": ["publicar"], "token_prefix": c["token_prefix"]}
    denied = json.loads(rows[1]["details"])
    assert denied["exigido"] == ["escrever"] and denied["rota"] == "/api/v1/_teste/notas/mover" and denied["metodo"] == "POST"
    assert all(r["target_type"] == "api_client" for r in rows[:5])


async def test_plain_token_never_persists_nor_appears_in_logs(
    client: httpx.AsyncClient, pool: asyncpg.Pool, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    c = await _create(client, "vegapunk", ["ler"])
    token = c["token"]
    secret = token[len(c["token_prefix"]) + 1 :]
    await _call(client, "ler", _bearer(token))
    await _call(client, "criar", _bearer(token))  # negado: grava auditoria
    await _call(client, "ler", _bearer(c["token_prefix"] + "_" + secret[::-1]))  # segredo errado também não é gravado
    await client.delete(f"/api/v1/clients/{c['id']}", headers=SESSION)
    await _call(client, "ler", _bearer(token))
    await auth.drain_background()
    async with pool.acquire() as conn:
        rows = [r for table in ("biblo.api_clients", "biblo.audit_log") for r in await conn.fetch(f"SELECT * FROM {table}")]
        assert len(rows) >= 5  # 1 cliente + criado, 2 negados, revogado, negado
        dump = "\n".join(str(tuple(r)) for r in rows)
        stored_hash = await conn.fetchval("SELECT token_hash FROM biblo.api_clients")
    for fragment in (token, secret, secret[::-1], secret[:16]):
        assert fragment not in dump
        assert fragment not in caplog.text
    assert stored_hash.startswith("$argon2id$") and auth.verify_token(stored_hash, token)


# ── Revisão do KB-T02: limite de negações, auditoria agregada, rotas legadas ──────────────────────────────


def _from(ip: str) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(ip, 1)), base_url="http://localhost")


async def test_bearer_denials_are_rate_limited_per_ip(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth, "MAX_DENIALS_PER_IP", 3)
    good = _bearer((await _create(client, "athena", ["ler"]))["token"])
    async with _from("10.9.0.1") as attacker:
        for _ in range(3):
            assert (await _call(attacker, "ler", _bearer(auth.generate_token().token))).status_code == 401
        res = await _call(attacker, "ler", good)  # nem o token certo passa enquanto a janela não vence
        assert res.status_code == 429 and int(res.headers["retry-after"]) >= 1
    async with _from("10.9.0.2") as other:
        assert (await _call(other, "ler", good)).status_code == 200


async def test_successful_bearer_uses_do_not_count_as_denials(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth, "MAX_DENIALS_PER_IP", 2)
    good = _bearer((await _create(client, "athena", ["ler"]))["token"])
    for _ in range(5):
        assert (await _call(client, "ler", good)).status_code == 200


async def test_unknown_token_audit_is_aggregated_per_ip_and_minute(client: httpx.AsyncClient, pool: asyncpg.Pool) -> None:
    async with _from("10.9.1.1") as a, _from("10.9.1.2") as b:
        for _ in range(4):
            await _call(a, "ler", _bearer(auth.generate_token().token))
        await _call(b, "ler", _bearer(auth.generate_token().token))
    rows = [r for r in await _audit(pool) if json.loads(r["details"]).get("motivo") == "token_desconhecido"]
    assert [json.loads(r["details"])["ip"] for r in rows] == ["10.9.1.1", "10.9.1.2"]


async def test_legacy_routes_answer_403_to_service_tokens_even_with_a_session_header(client: httpx.AsyncClient) -> None:
    c = await _create(client, "tudo", ["ler", "publicar", "escrever"])
    h = _bearer(c["token"])
    assert (await client.get("/api/index/status", headers=h)).status_code == 403
    assert (await client.get("/api/settings/llm", headers=h)).status_code == 403
    web = httpx.ASGITransport(app=app, client=(settings.WEB_PROXY_IP, 12345))  # par = biblo_web, com Bearer válido
    async with httpx.AsyncClient(transport=web, base_url="http://localhost") as w:
        assert (await w.get("/api/index/status", headers=h)).status_code == 403  # Bearer decide sozinho: nunca vira humano
        assert (await w.get("/api/v1/clients", headers=h)).status_code == 403
    assert (await client.get("/api/index/status", headers=_bearer(auth.generate_token().token))).status_code == 401
