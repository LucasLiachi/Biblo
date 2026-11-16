"""Scripts de backup e restauração (KB-T07b): só o que dá para provar sem tocar em Docker nem em dados reais."""

import os
import subprocess
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
RESTORE, BACKUP = SCRIPTS / "restore.sh", SCRIPTS / "backup.sh"

pytestmark = pytest.mark.skipif(not RESTORE.exists(), reason="scripts/ não vai na imagem de teste (rodar no host)")


def run(script: Path, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = {**os.environ, **(env or {})}
    return subprocess.run(["bash", str(script), *args], capture_output=True, text=True, env=merged, timeout=30)


def test_syntax() -> None:
    for s in (RESTORE, BACKUP):
        assert subprocess.run(["bash", "-n", str(s)]).returncode == 0


def test_restore_refuses_production_container(tmp_path: Path) -> None:
    dump = tmp_path / "biblo-x.sql.gz"
    dump.write_bytes(b"x")
    for target in ("biblo_postgres", "BIBLO_POSTGRES"):
        res = run(RESTORE, "--dry-run", "--target", target, str(dump))
        assert res.returncode != 0 and "recus" in res.stderr.lower()
    assert "biblo_postgres" not in run(RESTORE, "--dry-run", str(dump)).stdout.replace("recus", "")  # alvo padrão é o de teste


def test_restore_dry_run_default_target_is_the_test_container(tmp_path: Path) -> None:
    dump = tmp_path / "biblo-x.sql.gz"
    dump.write_bytes(b"x")
    res = run(RESTORE, "--dry-run", str(dump))
    assert res.returncode == 0 and "biblo_restore_test" in res.stdout


def test_restore_requires_existing_file() -> None:
    assert run(RESTORE, "--dry-run", "/nao/existe.sql.gz").returncode != 0
    assert run(RESTORE, "--dry-run").returncode != 0


def _fake_docker(tmp_path: Path, dump: str) -> dict[str, str]:
    """`docker` falso no PATH: o backup.sh nunca fala com um Docker real nos testes."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    stub = bindir / "docker"
    stub.write_text(f"#!/usr/bin/env bash\nprintf '%s' '{dump}'\n")
    stub.chmod(0o755)
    return {"PATH": f"{bindir}:{os.environ['PATH']}", "BIBLO_BACKUP_DIR": str(tmp_path / "out")}


GOOD = "-- PostgreSQL database dump\n" + "CREATE TABLE t (id int);\n" * 20


def test_backup_fails_on_empty_dump_and_keeps_nothing(tmp_path: Path) -> None:
    env = _fake_docker(tmp_path, "")
    res = run(BACKUP, env=env)
    assert res.returncode != 0 and "vazio" in res.stderr
    assert list((tmp_path / "out").glob("biblo-*")) == []


def test_backup_writes_gz_and_keeps_only_14_newest(tmp_path: Path) -> None:
    env = _fake_docker(tmp_path, GOOD)
    out = tmp_path / "out"
    out.mkdir()
    for i in range(16):
        old = out / f"biblo-2020010{i % 10}-0000{i:02d}.sql.gz"
        old.write_bytes(b"x")
        os.utime(old, (1_600_000_000 + i, 1_600_000_000 + i))
    res = run(BACKUP, env=env)
    assert res.returncode == 0, res.stderr
    files = sorted(out.glob("biblo-*.sql.gz"))
    assert len(files) == 14
    assert any(f.stat().st_size > 20 and f.stat().st_mtime > 1_700_000_000 for f in files)


def test_backup_accepts_a_large_dump(tmp_path: Path) -> None:
    """Dump grande: `head` fecha o pipe cedo e o gzip leva SIGPIPE; com pipefail isso não pode reprovar o backup."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    stub = bindir / "docker"
    stub.write_text(
        "#!/usr/bin/env bash\nprintf '%s\\n' '-- PostgreSQL database dump'\n"
        "yes 'INSERT INTO t VALUES (1, 2, 3, 4, 5, 6, 7, 8, 9);' | head -n 3000000\n"
    )
    stub.chmod(0o755)
    env = {"PATH": f"{bindir}:{os.environ['PATH']}", "BIBLO_BACKUP_DIR": str(tmp_path / "out")}
    res = subprocess.run(["bash", str(BACKUP)], capture_output=True, text=True, env={**os.environ, **env}, timeout=120)
    assert res.returncode == 0, res.stderr
    assert len(list((tmp_path / "out").glob("biblo-*.sql.gz"))) == 1
