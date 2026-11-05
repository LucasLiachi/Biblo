"""Token de sessão gerado sozinho (KB-T09): atômico, 0600, idempotente, sem vazar o valor, convergente sob corrida."""

import errno
import logging
import os
import stat
import threading
from pathlib import Path

import pytest

from app.services import bootstrap_token as bt
from app.services.bootstrap_token import SessionTokenFileError, load_or_create_session_token


def _mode(p: Path) -> int:
    return stat.S_IMODE(p.stat().st_mode)


def test_creates_a_strong_token_with_mode_0600_owned_by_the_process(tmp_path: Path) -> None:
    f = tmp_path / "data" / ".session-token"
    token = load_or_create_session_token(f)
    assert len(token) >= 32 and f.read_text() == token + "\n"
    assert _mode(f) == 0o600 and f.stat().st_uid == os.geteuid()
    assert not [p for p in f.parent.iterdir() if p.name != f.name]  # nenhum temporário sobra


def test_is_idempotent_and_survives_a_restrictive_umask(tmp_path: Path) -> None:
    f = tmp_path / ".session-token"
    old = os.umask(0o000)
    try:
        first = load_or_create_session_token(f)
    finally:
        os.umask(old)
    assert _mode(f) == 0o600
    assert load_or_create_session_token(f) == first == load_or_create_session_token(f)


def test_two_tokens_in_two_places_differ(tmp_path: Path) -> None:
    assert load_or_create_session_token(tmp_path / "a") != load_or_create_session_token(tmp_path / "b")


def test_concurrent_boots_converge_on_a_single_value(tmp_path: Path) -> None:
    f = tmp_path / ".session-token"
    results: list[str] = []
    barrier = threading.Barrier(12)

    def boot() -> None:
        barrier.wait()
        results.append(load_or_create_session_token(f))

    threads = [threading.Thread(target=boot) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(results) == 12 and len(set(results)) == 1
    assert f.read_text().strip() == results[0]
    assert [p.name for p in tmp_path.iterdir()] == [f.name]


def test_loser_of_the_race_reads_the_winner_value(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    f = tmp_path / ".session-token"
    winner = "w" * 40
    real = bt.write_secret_atomic

    def lose(path: Path, value: str, *, replace: bool) -> bool:
        real(path, winner, replace=False)  # o outro boot publica antes de nós
        return real(path, value, replace=replace)  # a nossa tentativa encontra o arquivo e devolve False

    monkeypatch.setattr(bt, "write_secret_atomic", lose)
    assert load_or_create_session_token(f) == winner
    assert [p.name for p in tmp_path.iterdir()] == [f.name]


def test_wide_permissions_on_own_file_are_fixed_to_0600(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    f = tmp_path / ".session-token"
    f.write_text("k" * 40 + "\n")
    f.chmod(0o644)
    with caplog.at_level(logging.WARNING):
        assert load_or_create_session_token(f) == "k" * 40
    assert _mode(f) == 0o600
    assert str(f) in caplog.text and "k" * 40 not in caplog.text


def test_short_or_empty_file_is_refused_without_overwriting(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bt, "_READ_RETRIES", 1)
    f = tmp_path / ".session-token"
    for content in ("curto-demais\n", "", "\n"):
        f.write_text(content)
        f.chmod(0o600)
        with pytest.raises(SessionTokenFileError, match="curto demais") as exc:
            load_or_create_session_token(f)
        assert "curto-demais" not in str(exc.value) and str(f) in str(exc.value)
        assert f.read_text() == content  # nunca sobrescreve o que não entende


def test_symlink_and_directory_are_refused(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.write_text("z" * 40)
    real.chmod(0o600)
    link = tmp_path / ".session-token"
    link.symlink_to(real)
    with pytest.raises(SessionTokenFileError):
        load_or_create_session_token(link)
    d = tmp_path / "dir"
    d.mkdir()
    with pytest.raises(SessionTokenFileError):
        load_or_create_session_token(d)


def test_unwritable_directory_gives_a_clear_error(tmp_path: Path) -> None:
    if os.geteuid() == 0:
        pytest.skip("root ignora permissões")
    ro = tmp_path / "ro"
    ro.mkdir()
    ro.chmod(0o500)
    try:
        with pytest.raises(SessionTokenFileError, match="1000:1000"):
            load_or_create_session_token(ro / ".session-token")
    finally:
        ro.chmod(0o700)


def test_generation_logs_only_the_path_never_the_value(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    f = tmp_path / ".session-token"
    with caplog.at_level(logging.DEBUG):
        token = load_or_create_session_token(f)
    assert str(f) in caplog.text and "gerado" in caplog.text
    assert token not in caplog.text
    caplog.clear()
    with caplog.at_level(logging.DEBUG):
        load_or_create_session_token(f)
    assert token not in caplog.text


def test_write_secret_atomic_replace_swaps_the_content_keeping_0600(tmp_path: Path) -> None:
    f = tmp_path / "x"
    assert bt.write_secret_atomic(f, "um", replace=False) is True
    assert bt.write_secret_atomic(f, "dois", replace=False) is False and f.read_text() == "um\n"
    assert bt.write_secret_atomic(f, "dois", replace=True) is True
    assert f.read_text() == "dois\n" and _mode(f) == 0o600


@pytest.mark.parametrize("err", [errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS])
def test_fallback_without_link_creates_exclusively_with_0600(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, err: int) -> None:
    def no_link(*_: object, **__: object) -> None:
        raise OSError(err, os.strerror(err))

    monkeypatch.setattr(bt.os, "link", no_link)
    f = tmp_path / "x"
    assert bt.write_secret_atomic(f, "um", replace=False) is True
    assert f.read_text() == "um\n" and _mode(f) == 0o600
    assert bt.write_secret_atomic(f, "dois", replace=False) is False and f.read_text() == "um\n"  # perdedor
    assert [p.name for p in tmp_path.iterdir()] == ["x"]


def test_fallback_end_to_end_boot_converges_without_link(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def no_link(*_: object, **__: object) -> None:
        raise OSError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(bt.os, "link", no_link)
    f = tmp_path / ".session-token"
    first = load_or_create_session_token(f)
    assert load_or_create_session_token(f) == first and _mode(f) == 0o600


def test_other_link_errors_are_not_swallowed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(*_: object, **__: object) -> None:
        raise OSError(errno.EIO, "io")

    monkeypatch.setattr(bt.os, "link", broken)
    with pytest.raises(OSError):
        bt.write_secret_atomic(tmp_path / "x", "um", replace=False)
    assert list(tmp_path.iterdir()) == []
