"""Sessão humana sem login (spec FEAT_BIBLO_SEM_LOGIN_NO_NAVEGADOR).

É humano o pedido cujo par TCP é o biblo_web (``settings.WEB_PROXY_IP``) ou que traz o ``X-Biblo-Token`` certo.
"""

from collections.abc import AsyncIterator

import httpx
import pytest

from app.config import settings
from app.main import app
from app.services import auth, auth_session

WEB = settings.WEB_PROXY_IP
TOKEN = {"X-Biblo-Token": settings.SESSION_TOKEN}


@pytest.fixture(autouse=True)
def _fresh_limiter() -> None:
    auth_session.reset_state()


def _client(ip: str) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(ip, 1234)), base_url="http://localhost")


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    async with _client("127.0.0.1") as c:  # IP qualquer, que não é o biblo_web
        yield c


@pytest.fixture
async def web() -> AsyncIterator[httpx.AsyncClient]:
    async with _client(WEB) as c:
        yield c


async def test_web_peer_is_human_for_read_and_write_routes(web: httpx.AsyncClient) -> None:
    assert (await web.get("/api/session")).json() == {"authenticated": True}
    assert (await web.get("/api/index/status")).status_code != 401  # rota humana de leitura
    assert (await web.get("/api/v1/clients")).status_code in (200, 503)
    res = await web.post("/api/index/rebuild", json={})  # escrita: passa da autenticação
    assert res.status_code not in (401, 403)


async def test_other_ip_is_not_human_even_with_forged_forwarded_for(client: httpx.AsyncClient) -> None:
    assert (await client.get("/api/session")).json() == {"authenticated": False}
    assert (await client.get("/api/index/status")).status_code == 401
    forged = {"X-Forwarded-For": WEB, "X-Real-IP": WEB, "Forwarded": f"for={WEB}"}
    assert (await client.get("/api/index/status", headers=forged)).status_code == 401
    assert (await client.get("/api/session", headers=forged)).json() == {"authenticated": False}


async def test_web_peer_with_invalid_bearer_is_401_and_with_service_token_never_human(
    web: httpx.AsyncClient,
) -> None:
    assert (await web.get("/api/index/status", headers={"Authorization": "Bearer nao-e-token"})).status_code == 401
    token = auth.generate_token().token
    res = await web.get("/api/index/status", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code in (401, 503)  # sem banco o token não valida; o 403 com token válido está em test_clients.py


async def test_x_biblo_token_from_other_ip_passes(client: httpx.AsyncClient) -> None:
    assert (await client.get("/api/index/status", headers=TOKEN)).status_code != 401
    assert (await client.get("/api/session", headers=TOKEN)).json() == {"authenticated": True}


async def test_wrong_x_biblo_token_counts_against_the_ip_limit(client: httpx.AsyncClient) -> None:
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        assert (await client.get("/api/index/status", headers={"X-Biblo-Token": "errado"})).status_code == 401
    assert (await client.get("/api/session", headers=TOKEN)).json() == {"authenticated": False}  # nem o certo passa


async def test_limit_is_per_ip(client: httpx.AsyncClient) -> None:
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        await client.get("/api/index/status", headers={"X-Biblo-Token": "errado"})
    async with _client("10.0.0.9") as other:
        assert (await other.get("/api/session", headers=TOKEN)).json() == {"authenticated": True}


async def test_no_global_cap() -> None:
    assert not hasattr(auth_session, "MAX_ATTEMPTS_GLOBAL")


async def test_window_expires(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(auth_session, "_clock", lambda: now[0])
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        await client.get("/api/session", headers={"X-Biblo-Token": "errado"})
    assert (await client.get("/api/session", headers=TOKEN)).json() == {"authenticated": False}
    now[0] += auth_session.WINDOW_SECONDS + 1
    assert (await client.get("/api/session", headers=TOKEN)).json() == {"authenticated": True}


async def test_correct_x_biblo_token_is_never_counted(client: httpx.AsyncClient) -> None:
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP * 3):
        assert (await client.get("/api/session", headers=TOKEN)).json() == {"authenticated": True}


async def test_post_and_delete_session_are_gone(web: httpx.AsyncClient) -> None:
    headers = {"Content-Type": "application/json"}
    assert (await web.post("/api/session", json={"token": settings.SESSION_TOKEN}, headers=headers)).status_code in (404, 405)
    assert (await web.delete("/api/session")).status_code in (404, 405)
    methods = {m for r in app.routes if getattr(r, "path", "") == "/api/session" for m in r.methods}  # type: ignore[attr-defined]
    assert methods == {"GET"}


async def test_cookie_is_no_longer_a_credential(client: httpx.AsyncClient) -> None:
    client.cookies.set("biblo_session", settings.SESSION_TOKEN)
    assert (await client.get("/api/index/status")).status_code == 401
    assert not hasattr(auth_session, "issue")


async def test_cross_site_is_403_on_every_method_under_api(web: httpx.AsyncClient) -> None:
    cross = {"Sec-Fetch-Site": "cross-site"}
    assert (await web.get("/api/v1/notes", headers=cross)).status_code == 403
    assert (await web.get("/api/session", headers=cross)).status_code == 403
    assert (await web.get("/api/v1/notes", headers={"Sec-Fetch-Site": "same-origin"})).status_code != 403
    assert (await web.get("/api/v1/notes")).status_code != 403


def test_dockerfile_cmd_disables_proxy_headers() -> None:
    """uvicorn novo liga proxy_headers por padrão; sem a flag, X-Forwarded-For forjado vira o IP da sessão humana."""
    from pathlib import Path

    text = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text()
    cmd = next(line for line in text.splitlines() if line.startswith("CMD "))
    assert "--no-proxy-headers" in cmd
