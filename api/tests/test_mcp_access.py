"""Acesso ao MCP por HTTP (spec FEAT_BIBLO_MCP_FERRAMENTAS_DE_LEITURA [H1]): credencial obrigatória e sessão SSE presa
a quem a abriu."""

import asyncio
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from starlette.requests import Request
from test_notes_support import JSON, TOKEN, Env, env_fixture, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.middlewares.access import HUMAN, Principal
from app.routers import mcp_routes
from app.routers.mcp_routes import _active_sessions, _session_owners, mcp_sse_endpoint, owner_key
from app.services import auth

pytestmark = needs_db

PING = {"jsonrpc": "2.0", "id": 7, "method": "ping"}


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)  # os tokens de serviço são conferidos em db.pool()
    auth.reset_limits()


async def _client(env: Env, name: str, scopes: list[str]) -> dict[str, str]:
    res = await env.client.post("/api/v1/clients", json={"name": name, "scopes": scopes}, headers=JSON)
    assert res.status_code == 201, res.text
    return {"Authorization": f"Bearer {res.json()['token']}", "Content-Type": "application/json"}


def _open_session(owner: str) -> str:
    session_id = f"teste-{owner}"
    _active_sessions[session_id] = asyncio.Queue()
    _session_owners[session_id] = owner
    return session_id


async def test_sse_without_credential_is_401(env: Env) -> None:
    assert (await env.client.get("/api/mcp/sse")).status_code == 401


async def test_sse_with_publish_only_token_is_403(env: Env) -> None:
    only_publish = await _client(env, "so-publica", ["publicar"])
    assert (await env.client.get("/api/mcp/sse", headers=only_publish)).status_code == 403


async def test_messages_requires_credential_and_the_session_owner(env: Env) -> None:
    reader = await _client(env, "leitor", ["ler"])
    other = await _client(env, "outro", ["ler"])
    reader_id = await env.pool.fetchval("SELECT id::text FROM biblo.api_clients WHERE name = 'leitor'")
    sid = _open_session(f"servico:{reader_id}")
    try:
        url = f"/api/mcp/messages?session_id={sid}"
        assert (await env.client.post(url, json=PING, headers={"Content-Type": "application/json"})).status_code == 401
        assert (await env.client.post(url, json=PING, headers=other)).status_code == 403
        assert (await env.client.post(url, json=PING, headers=JSON)).status_code == 403  # humano não é o dono
        assert _active_sessions[sid].empty()
        assert (await env.client.post(url, json=PING, headers=reader)).status_code == 202
        assert '"id": 7' in _active_sessions[sid].get_nowait()
    finally:
        _active_sessions.pop(sid, None)
        _session_owners.pop(sid, None)


async def test_sse_with_read_credential_opens_session_owned_by_caller(env: Env) -> None:
    request = MagicMock()
    request.is_disconnected = AsyncMock(return_value=False)
    response = await mcp_sse_endpoint(request=request, principal=HUMAN)
    stream = response.body_iterator
    first = await anext(stream)  # type: ignore[call-overload]
    sid = str(first).split("session_id=")[1].split("\n")[0]
    try:
        assert _session_owners[sid] == "humano"
    finally:
        await stream.aclose()  # type: ignore[attr-defined]
    assert sid not in _active_sessions and sid not in _session_owners


async def test_sse_with_read_token_streams_the_endpoint_event(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pelo HTTP de verdade: token de serviço com `ler` abre o SSE (200) e a sessão fica com o dono `servico:<id>`.

    O transporte ASGI de teste só devolve a resposta inteira; o cliente "cai" logo depois do primeiro evento.
    """
    reader = await _client(env, "leitor-sse", ["ler"])
    client_id = await env.pool.fetchval("SELECT id::text FROM biblo.api_clients WHERE name = 'leitor-sse'")
    owners: dict[str, str] = {}

    class Recording(dict[str, str]):
        def __setitem__(self, key: str, value: str) -> None:
            owners[key] = value
            super().__setitem__(key, value)

    monkeypatch.setattr(mcp_routes, "_session_owners", Recording())
    monkeypatch.setattr(Request, "is_disconnected", AsyncMock(return_value=True))
    res = await asyncio.wait_for(env.client.get("/api/mcp/sse", headers=reader), timeout=5)
    assert res.status_code == 200 and "event: endpoint" in res.text
    sid = res.text.split("session_id=")[1].split("\n")[0]
    assert owners == {sid: f"servico:{client_id}"}
    assert sid not in mcp_routes._active_sessions and sid not in mcp_routes._session_owners  # limpou ao cair


def test_owner_key_separates_human_and_each_service_client() -> None:
    a, b = uuid.uuid4(), uuid.uuid4()
    svc_a = Principal(kind="servico", actor="cliente:a", client_id=a, scopes=("ler",))
    svc_b = Principal(kind="servico", actor="cliente:b", client_id=b, scopes=("ler",))
    assert owner_key(HUMAN) == "humano"
    assert owner_key(svc_a) == f"servico:{a}" != owner_key(svc_b)
