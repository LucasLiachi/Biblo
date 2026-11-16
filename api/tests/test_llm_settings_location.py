"""KB-T10a: `settings.json` do LLM fica em data/ (fora de LIBRARIES_ROOT); o arquivo antigo é copiado, nunca apagado."""

import json
from pathlib import Path

import pytest

from app.config import settings
from app.services import llm_settings


@pytest.fixture(name="dirs")
def dirs_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    root, data = tmp_path / "bibliotecas", tmp_path / "data"
    root.mkdir()
    monkeypatch.setattr(settings, "LIBRARIES_ROOT", root)
    monkeypatch.setattr(settings, "SESSION_TOKEN_FILE", data / ".session-token")
    return root, data


def test_settings_file_is_outside_libraries_root(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    assert llm_settings.settings_file() == data / "settings.json"
    assert root not in llm_settings.settings_file().parents


def test_save_writes_to_data_with_0600(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    llm_settings.save(llm_settings.load())
    assert oct((data / "settings.json").stat().st_mode & 0o777) == "0o600"
    assert not (root / ".biblo").exists()


def test_legacy_file_is_copied_not_deleted(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    legacy = root / ".biblo" / "settings.json"
    legacy.parent.mkdir()
    legacy.write_text(json.dumps({"llm": {"base_url": "http://antigo/v1", "default_model": "m"}}), encoding="utf-8")
    loaded = llm_settings.load()
    assert (loaded.base_url, loaded.default_model) == ("http://antigo/v1", "m")
    assert (data / "settings.json").is_file() and legacy.is_file()
    assert oct((data / "settings.json").stat().st_mode & 0o777) == "0o600"


def test_existing_new_file_wins_over_legacy(dirs: tuple[Path, Path]) -> None:
    root, data = dirs
    legacy = root / ".biblo" / "settings.json"
    legacy.parent.mkdir()
    legacy.write_text(json.dumps({"llm": {"default_model": "antigo"}}), encoding="utf-8")
    data.mkdir()
    (data / "settings.json").write_text(json.dumps({"llm": {"default_model": "novo"}}), encoding="utf-8")
    assert llm_settings.load().default_model == "novo"
