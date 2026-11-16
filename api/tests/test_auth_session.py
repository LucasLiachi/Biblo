"""Login da sessão humana (decisão do humano 2026-11-04, opção 1; spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO, fim do documento).

Nenhuma rota devolve o token. ``POST /api/session {token}`` confere em tempo constante, limita tentativas por IP e grava
o cookie ``biblo_session`` (HttpOnly, SameSite=Strict, Path=/api) com uma sessão assinada, nunca com o token.
"""

from collections.abc import AsyncIterator

import httpx
import pytest

from app.config import settings
from app.main import app
from app.services import auth_session

JSON = {"Content-Type": "application/json"}
ORIGIN = {"Origin": settings.ALLOWED_ORIGINS[0]}


@pytest.fixture(autouse=True)
def _fresh_limiter() -> None:
    auth_session.reset_state()


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
        yield c


async def _login(client: httpx.AsyncClient, token: str, **headers: str) -> httpx.Response:
    return await client.post("/api/session", json={"token": token}, headers={**JSON, **headers})


async def test_get_session_no_longer_emits_a_cookie(client: httpx.AsyncClient) -> None:
    res = await client.get("/api/session")
    assert res.status_code == 200
    assert "set-cookie" not in res.headers
    assert res.json() == {"authenticated": False}
    assert settings.SESSION_TOKEN not in res.text
    assert (await client.get("/api/index/status")).status_code == 401


async def test_post_with_right_token_emits_signed_httponly_strict_cookie(client: httpx.AsyncClient) -> None:
    res = await _login(client, settings.SESSION_TOKEN, **ORIGIN)
    assert res.status_code == 204
    cookie = res.headers["set-cookie"]
    low = cookie.lower()
    assert low.startswith("biblo_session=")
    assert "httponly" in low and "samesite=strict" in low and "path=/api" in low and "max-age=" in low
    assert settings.SESSION_TOKEN not in cookie  # o cookie é uma sessão assinada, não o token
    assert (await client.get("/api/session")).json() == {"authenticated": True}
    assert (await client.get("/api/v1/clients")).status_code in (200, 503)  # passou da autenticação (sem banco: 503)


async def test_wrong_token_is_401_and_sets_no_cookie(client: httpx.AsyncClient) -> None:
    for token in ("errado", settings.SESSION_TOKEN + "x", settings.SESSION_TOKEN[:-1]):
        res = await _login(client, token)
        assert res.status_code == 401 and "set-cookie" not in res.headers
        assert settings.SESSION_TOKEN not in res.text


async def test_bad_body_is_422(client: httpx.AsyncClient) -> None:
    for body in ({}, {"token": ""}, {"token": 1}, {"token": "x" * 1025}, {"token": "a", "extra": 1}):
        assert (await client.post("/api/session", json=body, headers=JSON)).status_code == 422


async def test_too_many_attempts_is_429_even_with_the_right_token(client: httpx.AsyncClient) -> None:
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        assert (await _login(client, "errado")).status_code == 401
    res = await _login(client, settings.SESSION_TOKEN)
    assert res.status_code == 429 and "set-cookie" not in res.headers  # não revela se o token confere
    assert int(res.headers["retry-after"]) >= 1


async def test_limit_is_per_ip(client: httpx.AsyncClient) -> None:
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        await _login(client, "errado")
    other = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=("10.0.0.9", 1234)), base_url="http://localhost")
    async with other:
        assert (await _login(other, settings.SESSION_TOKEN)).status_code == 204


async def test_no_global_cap_so_other_ips_never_lock_out_the_human() -> None:
    """Sem teto global: o IP real só vem do biblo_web (FORWARDED_ALLOW_IPS=172.31.61.10), então trocar de IP não é barato
    e um teto global só serviria para outro programa bloquear o login do humano."""
    assert not hasattr(auth_session, "MAX_ATTEMPTS_GLOBAL")
    for i in range(40):
        transport = httpx.ASGITransport(app=app, client=(f"10.1.{i // 250}.{i % 250}", 1))
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as c:
            for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
                assert (await _login(c, "errado")).status_code == 401
    human = httpx.ASGITransport(app=app, client=("172.31.61.128", 1))  # gateway da biblo_net (1º IP do ip_range)
    async with httpx.AsyncClient(transport=human, base_url="http://localhost") as c:
        assert (await _login(c, settings.SESSION_TOKEN, **ORIGIN)).status_code == 204


async def test_window_expires(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(auth_session, "_clock", lambda: now[0])
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        await _login(client, "errado")
    assert (await _login(client, "errado")).status_code == 429
    now[0] += auth_session.WINDOW_SECONDS + 1
    assert (await _login(client, settings.SESSION_TOKEN)).status_code == 204


@pytest.mark.parametrize(
    "origin",
    [
        "http://localhost:6110",
        "http://127.0.0.1:6110",
        # Biblo embutido no Athena pelo labframe (porta 6122, ../labframe/Caddyfile): a Origin chega como veio.
        "http://localhost:6122",
        "http://127.0.0.1:6122",
    ],
)
async def test_login_from_the_web_origin_is_accepted(client: httpx.AsyncClient, origin: str) -> None:
    res = await _login(client, settings.SESSION_TOKEN, Origin=origin, **{"Sec-Fetch-Site": "same-origin"})
    assert res.status_code == 204 and res.headers["set-cookie"].startswith("biblo_session=")


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "http://evil.example"},
        {"Origin": "http://localhost:6104"},  # o próprio Athena não fala com a API do Biblo
        {"Origin": "http://localhost:6123"},  # outra ferramenta do labframe
        {"Sec-Fetch-Site": "cross-site"},
        {"Origin": "null"},
    ],
)
async def test_cross_site_login_is_403(client: httpx.AsyncClient, headers: dict[str, str]) -> None:
    res = await _login(client, settings.SESSION_TOKEN, **headers)
    assert res.status_code == 403 and "set-cookie" not in res.headers


async def test_raw_token_in_cookie_is_not_a_session(client: httpx.AsyncClient) -> None:
    client.cookies.set("biblo_session", settings.SESSION_TOKEN)
    assert (await client.get("/api/index/status")).status_code == 401
    assert (await client.get("/api/v1/clients")).status_code == 401


async def test_tampered_or_expired_cookie_is_rejected(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    value = auth_session.issue()
    version, exp, nonce, mac = value.split(".")
    for bad in (f"{version}.{int(exp) + 1}.{nonce}.{mac}", f"{version}.{exp}.{nonce}.{mac[:-2]}AA", "v1.x.y.z", "", "a.b"):
        assert auth_session.is_valid(bad) is False, bad
    assert auth_session.is_valid(value) is True
    monkeypatch.setattr(auth_session, "_clock", lambda: float(exp) + 1)
    assert auth_session.is_valid(value) is False


async def test_session_signed_with_other_token_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    value = auth_session.issue()
    monkeypatch.setattr(settings, "SESSION_TOKEN", "token-rotacionado")
    assert auth_session.is_valid(value) is False


async def test_delete_session_clears_cookie_and_revokes_it(client: httpx.AsyncClient) -> None:
    await _login(client, settings.SESSION_TOKEN)
    stolen = client.cookies.get("biblo_session")
    assert stolen
    res = await client.delete("/api/session")
    assert res.status_code == 204
    low = res.headers["set-cookie"].lower()
    assert low.startswith("biblo_session=") and "max-age=0" in low and "path=/api" in low
    client.cookies.clear()
    client.cookies.set("biblo_session", stolen)  # cópia do cookie antigo não vale mais
    assert (await client.get("/api/index/status")).status_code == 401
    assert (await client.get("/api/session")).json() == {"authenticated": False}


async def test_script_header_still_works_for_the_human(client: httpx.AsyncClient) -> None:
    assert (await client.get("/api/index/status", headers={"X-Biblo-Token": settings.SESSION_TOKEN})).status_code != 401
    assert (await client.get("/api/session", headers={"X-Biblo-Token": settings.SESSION_TOKEN})).json() == {"authenticated": True}


def test_no_route_returns_the_session_token() -> None:
    """Nenhuma rota tem o token na resposta: só POST/DELETE/GET de /api/session tocam a sessão, e nenhum o devolve."""
    session_routes = {(m, r.path) for r in app.routes if getattr(r, "path", "") == "/api/session" for m in r.methods}  # type: ignore[attr-defined]
    assert session_routes == {("GET", "/api/session"), ("POST", "/api/session"), ("DELETE", "/api/session")}


async def test_wrong_x_biblo_token_header_counts_against_the_ip_limit(client: httpx.AsyncClient) -> None:
    """Token curto: errar o cabeçalho não pode ser ilimitado. Esgotada a janela, nem o token certo passa."""
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP):
        assert (await client.get("/api/index/status", headers={"X-Biblo-Token": "errado"})).status_code == 401
    right = {"X-Biblo-Token": settings.SESSION_TOKEN}
    assert (await client.get("/api/session", headers=right)).json() == {"authenticated": False}


async def test_correct_x_biblo_token_header_is_never_counted(client: httpx.AsyncClient) -> None:
    right = {"X-Biblo-Token": settings.SESSION_TOKEN}
    for _ in range(auth_session.MAX_ATTEMPTS_PER_IP * 3):
        assert (await client.get("/api/session", headers=right)).json() == {"authenticated": True}
