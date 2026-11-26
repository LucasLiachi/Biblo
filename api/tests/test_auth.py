"""Tokens de serviço e dependências de autenticação sem banco (KB-T02, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.2, § 9 B3).

A parte com banco (CA6, rotas de clientes, auditoria) está em `test_clients.py`.
"""

from collections.abc import AsyncIterator

import httpx
import pytest
from fastapi import Depends, FastAPI

from app import db
from app.config import settings
from app.main import app
from app.middlewares.access import Principal, require_human_session, require_scope
from app.services import auth

SESSION = {"X-Biblo-Token": settings.SESSION_TOKEN}


# ── Geração, formato e hash ────────────────────────────────────────────────────────────────────────────────


def test_generated_token_has_public_prefix_and_strong_secret() -> None:
    issued = auth.generate_token()
    assert issued.token.startswith(issued.prefix + "_")
    assert issued.prefix.startswith(auth.TOKEN_PREFIX + "_")
    assert len(issued.prefix) >= 8  # CHECK do banco
    secret = issued.token[len(issued.prefix) + 1 :]
    assert len(secret) >= 43  # 32 bytes em base64url
    assert issued.token not in issued.hash and secret not in issued.hash
    assert issued.hash.startswith("$argon2id$")


def test_generated_tokens_never_repeat() -> None:
    tokens = [auth.generate_token() for _ in range(20)]
    assert len({t.token for t in tokens}) == 20
    assert len({t.prefix for t in tokens}) == 20
    assert len({t.hash for t in tokens}) == 20


def test_hash_verifies_only_the_same_token() -> None:
    issued = auth.generate_token()
    assert auth.verify_token(issued.hash, issued.token) is True
    assert auth.verify_token(issued.hash, issued.token + "x") is False
    assert auth.verify_token(issued.hash, auth.generate_token().token) is False
    assert auth.verify_token("lixo-que-nao-e-hash", issued.token) is False


@pytest.mark.parametrize(
    "candidate",
    ["", "bbl", "bbl_", "bbl__segredo", "xyz_0123456789ab_segredo", "bbl_0123456789ab_", "bbl_0123456789AB_seg", "bbl_short_s"],
)
def test_parse_rejects_malformed_tokens(candidate: str) -> None:
    assert auth.parse_prefix(candidate) is None


def test_parse_keeps_underscores_of_the_secret() -> None:
    issued = auth.generate_token()
    weird = f"{issued.prefix}_a_b_c"
    assert auth.parse_prefix(weird) == issued.prefix
    assert auth.parse_prefix(issued.token) == issued.prefix


def test_unknown_prefix_still_runs_a_hash_verification(monkeypatch: pytest.MonkeyPatch) -> None:
    """Tempo constante: prefixo inexistente custa o mesmo que segredo errado (não revela quais prefixos existem)."""
    calls: list[str] = []
    real = auth.verify_token

    def spy(stored: str, token: str) -> bool:
        calls.append(stored)
        return real(stored, token)

    monkeypatch.setattr(auth, "verify_token", spy)
    assert auth.check_candidate(None, "bbl_0123456789ab_segredo") is False
    assert calls == [auth.DUMMY_HASH]


def test_known_prefix_compares_through_argon2(monkeypatch: pytest.MonkeyPatch) -> None:
    issued = auth.generate_token()
    assert auth.check_candidate(issued.hash, issued.token) is True
    assert auth.check_candidate(issued.hash, issued.prefix + "_outro") is False


# ── Dependências sem banco ─────────────────────────────────────────────────────────────────────────────────

mini = FastAPI()


@mini.get("/humano")
async def _humano(who: Principal = Depends(require_human_session)) -> dict[str, object]:
    return {"kind": who.kind, "actor": who.actor}


@mini.get("/ler")
async def _ler(who: Principal = Depends(require_scope("ler"))) -> dict[str, object]:
    return {"kind": who.kind, "actor": who.actor}


@pytest.fixture
async def client(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[httpx.AsyncClient]:
    monkeypatch.setattr(db, "_pool", None)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=mini), base_url="http://localhost") as c:
        yield c


def test_require_scope_rejects_unknown_scope() -> None:
    with pytest.raises(ValueError, match="admin"):
        require_scope("admin")
    with pytest.raises(ValueError):
        require_scope()


async def test_human_session_by_header_or_web_peer(client: httpx.AsyncClient) -> None:
    res = await client.get("/humano", headers=SESSION)
    assert res.status_code == 200 and res.json() == {"kind": "humano", "actor": "humano"}
    web = httpx.ASGITransport(app=client._transport.app, client=(settings.WEB_PROXY_IP, 1))  # type: ignore[attr-defined]
    async with httpx.AsyncClient(transport=web, base_url="http://localhost") as c:
        assert (await c.get("/humano")).status_code == 200


async def test_no_credential_is_401_with_bearer_challenge(client: httpx.AsyncClient) -> None:
    for path in ("/humano", "/ler"):
        res = await client.get(path)
        assert res.status_code == 401
        assert res.headers["www-authenticate"] == "Bearer"
    assert (await client.get("/humano", headers={"X-Biblo-Token": "errado"})).status_code == 401


async def test_human_session_is_superuser_for_scopes(client: httpx.AsyncClient) -> None:
    res = await client.get("/ler", headers=SESSION)
    assert res.status_code == 200 and res.json()["kind"] == "humano"


async def test_malformed_bearer_is_401_without_touching_the_database(client: httpx.AsyncClient) -> None:
    for value in ("Bearer", "Bearer ", "Basic abc", "Bearer nao-e-token", "bearer bbl_x"):
        assert (await client.get("/ler", headers={"Authorization": value})).status_code == 401


async def test_well_formed_bearer_without_database_is_503(client: httpx.AsyncClient) -> None:
    res = await client.get("/ler", headers={"Authorization": f"Bearer {auth.generate_token().token}"})
    assert res.status_code == 503


async def test_bearer_wins_over_session_header(client: httpx.AsyncClient) -> None:
    """Credencial explícita de serviço não herda a sessão humana do mesmo cliente HTTP (menor privilégio)."""
    assert (await client.get("/ler", headers={**SESSION, "Authorization": "Bearer nao-e-token"})).status_code == 401


# ── Host e CORS do app real ────────────────────────────────────────────────────────────────────────────────


async def test_real_app_accepts_host_biblo_api_and_keeps_rejecting_others() -> None:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://biblo_api:8000") as c:
        assert (await c.get("/api/health")).status_code == 200
        assert (await c.get("/api/health", headers={"Host": "evil.example"})).status_code == 400


async def test_clients_routes_require_human_session_even_without_database() -> None:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        assert (await c.get("/api/v1/clients")).status_code == 401
        token = auth.generate_token().token
        assert (await c.get("/api/v1/clients", headers={"Authorization": f"Bearer {token}"})).status_code in (401, 403, 503)


async def test_human_session_origin_is_swapped_in_one_place(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """A origem da sessão (par TCP = biblo_web ou X-Biblo-Token) é decidida só em `access.human_session_check`."""
    from app.middlewares import access

    monkeypatch.setattr(access, "human_session_check", lambda request: False)
    for path in ("/humano", "/ler"):
        assert (await client.get(path, headers=SESSION)).status_code == 401
    monkeypatch.setattr(access, "human_session_check", lambda request: request.headers.get("x-outra-origem") == "ok")
    for path in ("/humano", "/ler"):
        assert (await client.get(path, headers={"X-Outra-Origem": "ok"})).status_code == 200
