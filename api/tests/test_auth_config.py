"""Configuração da sessão (KB-T02/KB-T09): token forte fora de teste (do ambiente ou gerado em arquivo) e origens do web."""

from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from app.config import Settings

STRONG = "q" * 32


def _settings(**overrides: Any) -> Settings:
    return Settings(_env_file=None, DB_PASSWORD="senha-de-teste-forte", **overrides)  # type: ignore[call-arg]


@pytest.mark.parametrize("env", ["dev", "prod", "producao", ""])
@pytest.mark.parametrize("token", ["abc", "x"])
def test_too_short_session_token_is_refused_outside_test(env: str, token: str) -> None:
    with pytest.raises(ValidationError, match="mínimo 4 caracteres"):
        _settings(BIBLO_ENV=env, SESSION_TOKEN=token)


@pytest.mark.parametrize("env", ["dev", "prod", "producao", ""])
@pytest.mark.parametrize("token", ["", "   "])
def test_empty_session_token_outside_test_is_generated_in_the_file(env: str, token: str, tmp_path: Path) -> None:
    f = tmp_path / ".session-token"
    s = _settings(BIBLO_ENV=env, SESSION_TOKEN=token, SESSION_TOKEN_FILE=str(f))
    assert len(s.SESSION_TOKEN) >= 32 and f.read_text().strip() == s.SESSION_TOKEN
    assert _settings(BIBLO_ENV=env, SESSION_TOKEN=token, SESSION_TOKEN_FILE=str(f)).SESSION_TOKEN == s.SESSION_TOKEN


@pytest.mark.parametrize("token", ["lab1", "curto", "x" * 31])
def test_human_chosen_short_session_token_is_accepted(token: str) -> None:
    assert _settings(BIBLO_ENV="dev", SESSION_TOKEN=token).SESSION_TOKEN == token


def test_environment_token_has_priority_over_the_file(tmp_path: Path) -> None:
    f = tmp_path / ".session-token"
    f.write_text("a" * 40 + "\n")
    f.chmod(0o600)
    assert _settings(BIBLO_ENV="dev", SESSION_TOKEN=STRONG, SESSION_TOKEN_FILE=str(f)).SESSION_TOKEN == STRONG
    assert not (tmp_path / "outro").exists()


def test_short_file_is_refused_with_a_clear_error_that_hides_the_value(tmp_path: Path) -> None:
    f = tmp_path / ".session-token"
    f.write_text("segredo-curto\n")
    f.chmod(0o600)
    with pytest.raises(ValidationError, match="curto demais") as exc:
        _settings(BIBLO_ENV="dev", SESSION_TOKEN="", SESSION_TOKEN_FILE=str(f))
    assert "segredo-curto" not in str(exc.value)


def test_settings_repr_never_shows_the_session_token() -> None:
    assert STRONG not in repr(_settings(BIBLO_ENV="dev", SESSION_TOKEN=STRONG))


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
