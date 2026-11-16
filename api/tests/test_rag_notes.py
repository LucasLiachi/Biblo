"""`hybrid_search` sobre as notas do banco (KB-T11): só notas ativas, filtro por biblioteca, citação com a nota certa."""

from collections.abc import Iterator

import pytest
from test_notes_support import Env, env_fixture, if_match, needs_db, template_db_fixture  # noqa: F401

from app.services.embeddings import EmbeddingsClient
from app.services.indexer import Indexer, set_indexer
from app.services.rag import hybrid_search

pytestmark = needs_db


@pytest.fixture(name="indexer")
async def indexer_fixture(env: Env) -> Iterator[Indexer]:
    ix = Indexer(env.pool)
    ix.debounce = 0
    set_indexer(ix)
    yield ix
    set_indexer(None)


async def _search(env: Env, q: str, library: str | None = None) -> list:
    async with env.pool.acquire() as conn:
        hits, mode = await hybrid_search(conn, q, EmbeddingsClient(), library=library)
    assert mode == "text"
    return hits


async def test_active_note_is_found_with_note_citation(env: Env, indexer: Indexer) -> None:
    note = await env.create_note(slug="gateway", title="Gateway", body="# Rede\nO roteador zeppelin fica no painel.\n")
    await indexer.flush()
    hits = await _search(env, "zeppelin")
    assert [h.note_id for h in hits] == [note["id"]]
    assert hits[0].path == "rascunhos/gateway.md"
    assert hits[0].title == "Gateway"
    citation = hits[0].citation()
    assert citation["path"] == "rascunhos/gateway.md" and citation["note_id"] == note["id"]
    assert "zeppelin" in citation["snippet"]


async def test_archived_note_is_not_found(env: Env, indexer: Indexer) -> None:
    note = await env.create_note(body="palavra-rara dirigivel")
    await indexer.flush()
    assert len(await _search(env, "dirigivel")) == 1
    assert (await env.client.delete(f"/api/v1/notes/{note['id']}", headers=if_match(1))).status_code == 200
    await indexer.flush()
    assert await _search(env, "dirigivel") == []


async def test_library_filter_is_respected(env: Env, indexer: Indexer) -> None:
    mine = await env.create_note(body="assunto compartilhado balao")
    lib2 = str(await env.pool.fetchval("INSERT INTO biblo.libraries (slug, name) VALUES ('outra', 'Outra') RETURNING id::text"))
    other = await env.create_note(library_id=lib2, body="assunto compartilhado balao")
    await indexer.flush()
    assert {h.note_id for h in await _search(env, "balao")} == {mine["id"], other["id"]}
    assert [h.note_id for h in await _search(env, "balao", "rascunhos")] == [mine["id"]]
    assert [h.note_id for h in await _search(env, "balao", lib2)] == [other["id"]]
