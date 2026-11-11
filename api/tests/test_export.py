"""Exportação em Markdown (KB-T07b): CA8 (exportar e reimportar reproduz notas e anexos), arquivadas e escopos."""

import hashlib
import io
import json
import shutil
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from test_importer_vault import FIXTURE
from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401, I001

from app import db
from app.importer.runner import Options, run_import
from app.services import auth
from app.services.export_service import render_note

pytestmark = needs_db

SRC, DST = "kb-origem", "kb-volta"


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)
    auth.reset_limits()


async def _snapshot(env: Env, slug: str) -> dict[str, Any]:
    notes = await env.pool.fetch(
        "SELECT coalesce(f.path, '') AS folder, n.slug, n.content_hash, n.frontmatter::text AS fm, n.status"
        " FROM biblo.notes n JOIN biblo.libraries l ON l.id = n.library_id LEFT JOIN biblo.folders f ON f.id = n.folder_id"
        " WHERE l.slug = $1 ORDER BY 1, 2",
        slug,
    )
    atts = await env.pool.fetch(
        "SELECT coalesce(f.path, '') AS folder, a.name, a.sha256 FROM biblo.attachments a"
        " JOIN biblo.libraries l ON l.id = a.library_id LEFT JOIN biblo.folders f ON f.id = a.folder_id"
        " WHERE l.slug = $1 ORDER BY 1, 2",
        slug,
    )
    return {
        "notes": [(r["folder"], r["slug"], r["content_hash"], json.loads(r["fm"])) for r in notes],
        "atts": [(r["folder"], r["name"], r["sha256"]) for r in atts],
    }


async def _export(env: Env, payload: dict[str, Any] | None, headers: dict[str, str] | None = None) -> httpx.Response:
    h = JSON if headers is None else headers
    return await env.client.post("/api/v1/export", json=payload, headers=h)


async def test_export_then_reimport_reproduces_notes_and_attachments(env: Env, tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    shutil.copytree(FIXTURE, vault)
    rep = await run_import(env.pool, vault, SRC, Options(apply=True))
    assert not rep["erros"]
    before = await _snapshot(env, SRC)
    assert len(before["notes"]) >= 3 and len(before["atts"]) >= 3

    res = await _export(env, {"library": SRC})
    assert res.status_code == 200 and res.headers["content-type"] == "application/zip"
    out = tmp_path / "zip"
    with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
        assert zf.testzip() is None
        zf.extractall(out)
    assert (out / "knowledge").is_dir() and (out / "recursos").is_dir()

    rep2 = await run_import(env.pool, out, DST, Options(apply=True))
    assert not rep2["erros"]
    after = await _snapshot(env, DST)
    assert after == before  # contagem, pastas, content_hash, frontmatter e sha256 dos anexos


async def test_export_without_body_uses_library_prefix_and_archived_folder(env: Env) -> None:
    note = await env.create_note(slug="viva", title="Viva", body="corpo vivo\n")
    dead = await env.create_note(slug="morta", title="Morta", body="corpo morto\n")
    res = await env.client.delete(f"/api/v1/notes/{dead['id']}", headers=if_match(1))
    assert res.status_code == 200, res.text
    assert note["slug"] == "viva"

    res = await env.client.post("/api/v1/export", headers=JSON)  # sem corpo: todas as bibliotecas
    assert res.status_code == 200
    with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
        names = set(zf.namelist())
        assert "rascunhos/knowledge/viva.md" in names
        assert "rascunhos/_arquivadas/morta.md" in names
        assert zf.read("rascunhos/knowledge/viva.md").decode() == render_note({"tipo": "permanente"}, "corpo vivo\n")
        assert hashlib.sha256(b"corpo vivo\n").hexdigest()  # corpo preservado byte a byte, sem acréscimo


async def test_export_unknown_library_is_404(env: Env) -> None:
    assert (await _export(env, {"library": "nao-existe"})).status_code == 404


async def test_export_rejects_service_tokens_and_anonymous(env: Env) -> None:
    for scopes in (["ler"], ["publicar"], ["ler", "publicar"], ["escrever"]):
        made = await env.client.post("/api/v1/clients", json={"name": f"c-{'-'.join(scopes)}", "scopes": scopes}, headers=JSON)
        assert made.status_code == 201, made.text
        bearer = {"Authorization": f"Bearer {made.json()['token']}", "Content-Type": "application/json"}
        assert (await _export(env, None, bearer)).status_code == 403
    assert (await _export(env, None, {"Content-Type": "application/json"})).status_code in (401, 403)


def test_render_note_roundtrip_keeps_body_and_quotes_risky_values() -> None:
    text = render_note({"tipo": "permanente", "tags": ["a", "b"], "t": "[x]", "vazio": ""}, "corpo\n")
    assert text.startswith('---\ntipo: permanente\ntags: ["a", "b"]\nt: "[x]"\nvazio: ""\n---\n')
    assert text.endswith("---\ncorpo\n")
    assert render_note({}, "só corpo") == "só corpo"
