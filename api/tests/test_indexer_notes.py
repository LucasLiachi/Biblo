"""Indexador a partir do banco e busca v1 das notas (KB-T06): chunks, tags e links derivados de biblo.notes."""

import json
from collections.abc import Iterator

import pytest
from test_notes_support import JSON, TOKEN, Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.services.indexer import Indexer, set_indexer

pytestmark = needs_db


@pytest.fixture(name="indexer")
async def indexer_fixture(env: Env) -> Iterator[Indexer]:
    ix = Indexer(env.pool)
    ix.debounce = 0
    set_indexer(ix)
    yield ix
    set_indexer(None)


async def search(env: Env, q: str, **params: str) -> list[dict]:
    res = await env.client.get("/api/v1/search", params={"q": q, **params}, headers=TOKEN)
    assert res.status_code == 200, res.text
    return list(res.json()["items"])


async def test_search_finds_body_word_ignoring_accents_and_follows_edits(env: Env, indexer: Indexer) -> None:
    note = await env.create_note(title="Gateway", body="# Rede\nA configuração do roteador fica no painel.\n")
    await indexer.flush()
    hits = await search(env, "configuracao")
    assert [h["id"] for h in hits] == [note["id"]]
    assert set(hits[0]) >= {"id", "title", "area", "subarea", "snippet", "updated_at"}
    assert "roteador" in hits[0]["snippet"]

    res = await env.client.patch(f"/api/v1/notes/{note['id']}", json={"body": "agora fala de firewall"}, headers=if_match(1))
    assert res.status_code == 200
    await indexer.flush()
    assert await search(env, "roteador") == []
    assert [h["id"] for h in await search(env, "FIREWALL")] == [note["id"]]
    assert [h["id"] for h in await search(env, "gateway")] == [note["id"]]  # o título entra na busca


async def test_archived_note_leaves_search_and_returns_on_unarchive(env: Env, indexer: Indexer) -> None:
    note = await env.create_note(body="palavra-rara zeppelin")
    await indexer.flush()
    assert len(await search(env, "zeppelin")) == 1
    assert (await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))).status_code == 200
    await indexer.flush()
    assert await search(env, "zeppelin") == []
    assert await env.pool.fetchval("SELECT count(*) FROM public.chunks WHERE note_id = $1::uuid", note["id"]) == 0
    assert (await env.client.post(f"/api/v1/notes/{note['id']}/unarchive", headers=if_match(2))).status_code == 200
    await indexer.flush()
    assert len(await search(env, "zeppelin")) == 1


async def test_rename_reindexes_notes_whose_links_were_rewritten(env: Env, indexer: Indexer) -> None:
    target = await env.create_note(slug="alvo", title="Alvo", body="nada")
    other = await env.create_note(slug="ref", title="Ref", body="veja [[alvo]] sobre quimera")
    await indexer.flush()
    res = await env.client.post(f"/api/v1/notes/{target['id']}/rename", json={"slug": "novo"}, headers=if_match(1))
    assert res.status_code == 200, res.text
    await indexer.flush()
    row = await env.pool.fetchrow(
        "SELECT target_key, target_note_id::text AS t FROM biblo.note_links WHERE source_note_id = $1::uuid", other["id"]
    )
    assert row["target_key"] == "novo" and row["t"] == target["id"]


async def test_filters_by_library_area_and_empty_body_is_found_by_title(env: Env, indexer: Indexer) -> None:
    a = await env.create_note(title="Pangolim", body="")
    sb = await env.client.post(
        "/api/v1/notes",
        json={"library_id": env.lib, "slug": "x", "title": "Outra", "area": "TEC", "body": "pangolim tambem"},
        headers=JSON,
    )
    assert sb.status_code == 201, sb.text
    await indexer.flush()
    assert {h["id"] for h in await search(env, "pangolim")} == {a["id"], sb.json()["id"]}
    assert [h["id"] for h in await search(env, "pangolim", area="TEC")] == [sb.json()["id"]]
    assert len(await search(env, "pangolim", library="rascunhos")) == 2
    assert await search(env, "pangolim", library="second-brain") == []


async def test_search_requires_a_session(env: Env) -> None:
    assert (await env.client.get("/api/v1/search", params={"q": "x"})).status_code == 401


async def test_reconcile_indexes_notes_without_chunks_and_derives_tags_and_links(env: Env, indexer: Indexer) -> None:
    note = await env.create_note(slug="a", title="A", frontmatter={"tags": ["Zeta Um", "#beta"]}, body="ver [[b]] e [[fantasma]]")
    other = await env.create_note(slug="b", title="B", body="conteudo de b")
    await indexer.flush()
    await env.pool.execute("DELETE FROM public.chunks")  # simula o índice vazio de um banco recém-importado
    result = await indexer.reconcile()
    assert result["scanned"] == 2 and result["reindexed"] == 2
    assert await indexer.reconcile() == {"scanned": 0, "reindexed": 0, "removed": 0}
    tags = await env.pool.fetch(
        "SELECT t.name FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id"
        " WHERE nt.note_id = $1::uuid ORDER BY 1",
        note["id"],
    )
    assert [t["name"] for t in tags] == ["beta", "zeta-um"]
    links = {
        r["target_key"]: r["t"]
        for r in await env.pool.fetch(
            "SELECT target_key, target_note_id::text AS t FROM biblo.note_links WHERE source_note_id = $1::uuid", note["id"]
        )
    }
    assert links == {"b": other["id"], "fantasma": None}


async def test_schema_version_bump_keeps_chunks_table_and_reconcile_rebuilds(env: Env, indexer: Indexer) -> None:
    await env.create_note(body="persistente")
    await indexer.flush()
    await env.pool.execute("UPDATE public.index_meta SET schema_version = 2")
    async with env.pool.acquire() as conn:
        assert await db.ensure_schema(conn) is True
    assert await env.pool.fetchval("SELECT count(*) FROM public.chunks") == 0  # derivado: apagado, não a tabela
    await indexer.reconcile()
    assert len(await search(env, "persistente")) == 1


async def test_index_state_reports_notes(env: Env, indexer: Indexer) -> None:
    await env.create_note(body="x y z")
    await indexer.flush()
    state = indexer.state.to_dict()
    assert state["total_documents"] == 1 and state["total_chunks"] >= 1 and state["status"] == "idle"
    assert json.dumps(state)
