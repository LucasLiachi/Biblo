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
