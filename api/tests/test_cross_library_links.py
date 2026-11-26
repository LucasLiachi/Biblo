"""Wikilink entre bibliotecas (spec FEAT_BIBLO_WIKILINK_ENTRE_BIBLIOTECAS): o local ganha; sem destino local, o primeiro
segmento como slug de biblioteca."""

from typing import Any

import pytest
from test_notes_support import JSON, TOKEN, Env, env_fixture, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.services.indexer import Indexer

pytestmark = needs_db


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)


async def _library(env: Env, slug: str) -> str:
    res = await env.client.post("/api/v1/libraries", json={"slug": slug, "name": slug.title()}, headers=JSON)
    assert res.status_code == 201, res.text
    return str(res.json()["id"])


async def _index(env: Env, *note_ids: str) -> None:
    ix = Indexer(env.pool)
    for nid in note_ids:
        assert await ix.index_note(nid)


async def _target(env: Env, source: str, key: str) -> Any:
    return await env.pool.fetchval(
        "SELECT target_note_id::text FROM biblo.note_links WHERE source_note_id = $1::uuid AND target_key = $2", source, key
    )


async def test_prefix_resolves_in_other_library_and_shows_in_backlinks(env: Env) -> None:
    leit = await _library(env, "leituras")
    kafka = await env.create_note(library_id=leit, slug="kafka", title="Kafka")
    cita = await env.create_note(slug="cita", title="Cita", body="ver [[leituras/kafka]] e [[leituras/nao-existe]]\n")
    await _index(env, cita["id"])
    assert await _target(env, cita["id"], "leituras/kafka") == kafka["id"]
    assert await _target(env, cita["id"], "leituras/nao-existe") is None
    res = await env.client.get(f"/api/v1/links/resolve?library_id={env.lib}&target=leituras/kafka", headers=TOKEN)
    assert res.json()["note_id"] == kafka["id"]
    back = (await env.client.get(f"/api/v1/notes/{kafka['id']}/backlinks", headers=TOKEN)).json()
    assert [b["note"]["id"] for b in back["backlinks"]] == [cita["id"]]
    graph = (await env.client.get("/api/v1/graph", headers=TOKEN)).json()
    assert any(e["source"] == f"note:{cita['id']}" and e["target"] == f"note:{kafka['id']}" for e in graph["edges"])
    filtered = await env.client.get(f"/api/v1/graph?library_id={env.lib}", headers=TOKEN)
    assert filtered.status_code == 200


async def test_local_note_wins_over_prefix(env: Env) -> None:
    leit = await _library(env, "leituras")
    await env.create_note(library_id=leit, slug="kafka", title="Kafka lá")
    local = await env.create_note(slug="kafka", title="Kafka aqui")
    cita = await env.create_note(slug="cita", title="Cita", body="[[leituras/kafka]]\n")
    await _index(env, cita["id"])
    assert await _target(env, cita["id"], "leituras/kafka") == local["id"]


async def test_folder_prefix_that_is_not_a_library_behaves_as_before(env: Env) -> None:
    alvo = await env.create_note(slug="nota", title="Nota")
    cita = await env.create_note(slug="cita", title="Cita", body="[[pasta/nota]] [[pasta/sumiu]]\n")
    await _index(env, cita["id"])
    assert await _target(env, cita["id"], "pasta/nota") == alvo["id"]
    assert await _target(env, cita["id"], "pasta/sumiu") is None


async def test_full_reindex_keeps_every_resolved_link(env: Env) -> None:
    """Todo link que a regra antiga (só o último segmento, só na própria biblioteca) resolvia tem o mesmo destino com a
    regra nova; só links que a antiga deixava sem destino podem ganhar um."""
    leit = await _library(env, "leituras")
    await env.create_note(library_id=leit, slug="y", title="Y lá")
    for i in range(5):
        await env.create_note(slug=f"n{i}", title=f"N{i}", body=f"[[n{(i + 1) % 5}]] [[pasta/n{i}]] [[leituras/y]] [[x/z]]\n")
    await Indexer(env.pool).reconcile(force=True)
    rows = await env.pool.fetch(
        "SELECT l.target_key AS k, l.target_note_id::text AS t,"
        " (SELECT o.id::text FROM biblo.notes o WHERE o.library_id = s.library_id AND o.status = 'ativa' AND o.id <> s.id"
        "  AND lower(o.slug) = lower(regexp_replace(l.target_key, '^.*/', '')) ORDER BY o.created_at, o.id LIMIT 1) AS old"
        " FROM biblo.note_links l JOIN biblo.notes s ON s.id = l.source_note_id WHERE s.library_id = $1::uuid",
        env.lib,
    )
    assert len(rows) == 20
    for r in rows:
        if r["old"] is not None:
            assert r["t"] == r["old"], r
    gained = sorted({r["k"] for r in rows if r["old"] is None and r["t"] is not None})
    assert gained == ["leituras/y"]
