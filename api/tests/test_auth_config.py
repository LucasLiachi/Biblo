"""Configuração da sessão (revisão do KB-T02): SESSION_TOKEN obrigatório fora de teste e origens do web atual."""

import pytest
from pydantic import ValidationError

from app.config import Settings

STRONG = "q" * 32


def _settings(**overrides: str) -> Settings:
    return Settings(_env_file=None, DB_PASSWORD="senha-de-teste-forte", **overrides)  # type: ignore[call-arg]


@pytest.mark.parametrize("env", ["dev", "prod", "producao", ""])
@pytest.mark.parametrize("token", ["", "   ", "curto", "x" * 31])
def test_missing_or_short_session_token_is_refused_outside_test(env: str, token: str) -> None:
    with pytest.raises(ValidationError, match="openssl rand -base64 32"):
        _settings(BIBLO_ENV=env, SESSION_TOKEN=token)


def test_strong_session_token_is_kept_as_is() -> None:
    assert _settings(BIBLO_ENV="dev", SESSION_TOKEN=STRONG).SESSION_TOKEN == STRONG
    token = "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5Pw=="  # saída típica de openssl rand -base64 32
    assert _settings(BIBLO_ENV="prod", SESSION_TOKEN=token).SESSION_TOKEN == token


def test_session_token_is_stored_without_surrounding_spaces() -> None:
    """O valor comparado no login é o mesmo que passou na validação (sem espaços nem quebra de linha do .env)."""
    assert _settings(BIBLO_ENV="dev", SESSION_TOKEN=f"  {STRONG}\n").SESSION_TOKEN == STRONG
    assert _settings(BIBLO_ENV="test", SESSION_TOKEN=" token-de-teste ").SESSION_TOKEN == "token-de-teste"


def test_test_env_still_generates_a_random_token_when_empty() -> None:
    a = _settings(BIBLO_ENV="test", SESSION_TOKEN="").SESSION_TOKEN
    b = _settings(BIBLO_ENV="test", SESSION_TOKEN="").SESSION_TOKEN
    assert len(a) >= 32 and a != b
    assert _settings(BIBLO_ENV="test", SESSION_TOKEN="token-de-teste").SESSION_TOKEN == "token-de-teste"


def test_default_origins_include_the_web_port_6110_and_the_vite_dev_port() -> None:
    origins = _settings(BIBLO_ENV="test").ALLOWED_ORIGINS
    assert {"http://localhost:6110", "http://127.0.0.1:6110"} <= set(origins)
    assert {"http://localhost:2010", "http://127.0.0.1:2010"} <= set(origins)  # vite dev (web/vite.config.ts:8)


def test_default_origins_include_the_labframe_port_6122() -> None:
    """Biblo embutido no Athena via labframe (../labframe/Caddyfile, bloco :6122)."""
    origins = _settings(BIBLO_ENV="test").ALLOWED_ORIGINS
    assert {"http://localhost:6122", "http://127.0.0.1:6122"} <= set(origins)
    assert "http://localhost:6104" not in origins
