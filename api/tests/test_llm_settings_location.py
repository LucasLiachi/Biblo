"""KB-T10a: `settings.json` do LLM fica em data/ (a cópia do arquivo antigo saiu no corte da KB-T08)."""

from pathlib import Path

import pytest

from app.config import settings
from app.services import llm_settings


@pytest.fixture(name="dirs")
def dirs_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    root, data = tmp_path / "bibliotecas", tmp_path / "data"
    root.mkdir()
    monkeypatch.setattr(settings, "SESSION_TOKEN_FILE", data / ".session-token")
    return root, data


def test_settings_file_is_under_data(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    assert llm_settings.settings_file() == data / "settings.json"


def test_save_writes_to_data_with_0600(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    llm_settings.save(llm_settings.load())
    assert oct((data / "settings.json").stat().st_mode & 0o777) == "0o600"
    assert not (root / ".biblo").exists()


def test_api_key_only_comes_from_the_settings_screen(dirs: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch) -> None:
    """Item 15: a chave é preenchida na tela de Configurações; variável de ambiente não é lida."""
    monkeypatch.setenv("LLM_API_KEY", "do-ambiente")
    monkeypatch.setenv("LITELLM_API_KEY", "do-ambiente")
    assert not hasattr(settings, "LLM_API_KEY")
    assert llm_settings.load().api_key == ""
    current = llm_settings.load()
    current.api_key = "da-tela"
    llm_settings.save(current)
    assert llm_settings.load().api_key == "da-tela"
    assert llm_settings.load().public()["has_api_key"] is True
