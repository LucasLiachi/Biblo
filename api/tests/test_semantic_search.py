"""Busca semântica (KB-D10): o indexador grava os vetores fora da transação e a busca `mode=hybrid` os usa.

Sem provedor real (Constitution § 7): um embedder falso põe sinônimos no mesmo eixo do vetor, então "cão" acha a nota
que só fala de "cachorro", o que a busca textual não consegue.
"""

from typing import Any

import pytest
from test_notes_support import TOKEN, Env, env_fixture, needs_db, template_db_fixture  # noqa: F401

from app import db
from app.routers import search as search_router
from app.services.embeddings import EmbeddingsUnavailable
from app.services.indexer import Indexer

pytestmark = needs_db

DIM = 768
CONCEPTS = [("cachorro", "cão", "canino"), ("gato", "felino"), ("roteador", "gateway")]


class FakeEmbedder:
    dim = DIM

    def __init__(self, model: str = "m1", *, fail: bool = False) -> None:
        self.model = model
        self.fail = fail
        self.calls: list[tuple[int, str]] = []

    enabled = True

    @property
    def model_id(self) -> str:
        return f"fake:{self.model}"

    async def embed(self, texts: list[str], kind: str = "document") -> list[list[float]]:
        self.calls.append((len(texts), kind))
        if self.fail:
            raise EmbeddingsUnavailable("fake fora do ar")
        out = []
        for text in texts:
            v = [0.0] * DIM
            for i, words in enumerate(CONCEPTS):
                if any(w in text.lower() for w in words):
                    v[i] = 1.0
            if not any(v):
                v[DIM - 1] = 1.0
            out.append(v)
        return out


class Disabled(FakeEmbedder):
    enabled = False

    @property
    def model_id(self) -> str:
        return "none:x"


@pytest.fixture(autouse=True)
def _wire(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "_pool", env.pool)


async def _chunks(env: Env) -> list[dict[str, Any]]:
    rows = await env.pool.fetch(
        "SELECT c.id, c.embedding IS NOT NULL AS has, c.embedding_model AS model FROM public.chunks c"
        " JOIN biblo.notes n ON n.id = c.note_id WHERE n.library_id = $1::uuid",
        env.lib,
    )
    return [dict(r) for r in rows]


async def _seed(env: Env, ix: Indexer) -> dict[str, str]:
    dog = await env.create_note(slug="dog", title="Bichos", body="# Casa\nO cachorro dorme no quintal.\n")
    cat = await env.create_note(slug="cat", title="Outros", body="# Sala\nO gato sobe no sofá.\n")
    await ix.reconcile(force=True)
    return {"dog": dog["id"], "cat": cat["id"]}


async def test_embed_pending_fills_every_chunk_once(env: Env) -> None:
    fake = FakeEmbedder()
    ix = Indexer(env.pool, embedder=fake)  # type: ignore[arg-type]
    await _seed(env, ix)
    if ix._embed_task:
        await ix._embed_task  # o reconcile agenda em segundo plano
    chunks = await _chunks(env)
    assert chunks and all(c["has"] and c["model"] == "fake:m1" for c in chunks)
    assert ix.state.embedding_model == "fake:m1" and ix.state.embeddings_error is None
    before = len(fake.calls)
    assert await ix.embed_pending() == 0 and len(fake.calls) == before  # nada pendente, nada chamado


async def test_provider_down_keeps_text_search_and_waits_before_retrying(env: Env) -> None:
    fake = FakeEmbedder(fail=True)
    ix = Indexer(env.pool, embedder=fake)  # type: ignore[arg-type]
    await _seed(env, ix)
    if ix._embed_task:
        await ix._embed_task
    assert all(not c["has"] for c in await _chunks(env))
    assert ix.state.embeddings_error == "fake fora do ar"
    calls = len(fake.calls)
    assert await ix.embed_pending() == 0 and len(fake.calls) == calls  # dentro do intervalo, nem tenta
    res = await env.client.get("/api/v1/search?q=cachorro", headers=TOKEN)
    assert res.json()["mode"] == "text" and len(res.json()["items"]) == 1
    assert ix._embed_task is not None and not ix._embed_task.done()  # nova tentativa agendada sozinha
    ix._embed_task.cancel()
    fake.fail = False
    await ix.embeddings_reconfigured()  # trocar a configuração tenta já
    if ix._embed_task:
        await ix._embed_task
    assert all(c["has"] for c in await _chunks(env))


async def test_model_change_reembeds_old_vectors(env: Env) -> None:
    ix = Indexer(env.pool, embedder=FakeEmbedder("m1"))  # type: ignore[arg-type]
    await _seed(env, ix)
    if ix._embed_task:
        await ix._embed_task
    ix.embedder = FakeEmbedder("m2")  # type: ignore[assignment]
    assert await ix.embed_pending() == len(await _chunks(env))
    assert {c["model"] for c in await _chunks(env)} == {"fake:m2"}


async def test_hybrid_mode_finds_by_meaning_and_text_mode_is_unchanged(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakeEmbedder()
    ix = Indexer(env.pool, embedder=fake)  # type: ignore[arg-type]
    ids = await _seed(env, ix)
    if ix._embed_task:
        await ix._embed_task
    monkeypatch.setattr(search_router, "embeddings_client", fake)

    text = (await env.client.get("/api/v1/search?q=canino", headers=TOKEN)).json()
    assert text == {"mode": "text", "items": [], "total": 0}
    hybrid = (await env.client.get("/api/v1/search?q=canino&mode=hybrid&limit=1", headers=TOKEN)).json()
    assert hybrid["mode"] == "hybrid"
    assert [i["id"] for i in hybrid["items"]] == [ids["dog"]]
    assert hybrid["items"][0].keys() == {"id", "library_id", "slug", "title", "area", "subarea", "snippet", "updated_at"}
    assert fake.calls[-1] == (1, "query")
    other = (await env.client.get("/api/v1/search?q=canino&mode=hybrid&library=outra", headers=TOKEN)).json()
    assert other["items"] == []  # filtro de biblioteca vale também para o vetor
    assert (await env.client.get("/api/v1/search?q=x&mode=vetor", headers=TOKEN)).status_code == 422


async def test_hybrid_without_embeddings_falls_back_to_text(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    ix = Indexer(env.pool, embedder=Disabled())  # type: ignore[arg-type]
    await _seed(env, ix)
    assert await ix.embed_pending() == 0 and ix.state.embedding_model == "desativado"
    monkeypatch.setattr(search_router, "embeddings_client", Disabled())
    text = (await env.client.get("/api/v1/search?q=gato", headers=TOKEN)).json()
    hybrid = (await env.client.get("/api/v1/search?q=gato&mode=hybrid", headers=TOKEN)).json()
    assert hybrid == text and text["mode"] == "text" and text["total"] == 1
    monkeypatch.setattr(search_router, "embeddings_client", FakeEmbedder(fail=True))
    assert (await env.client.get("/api/v1/search?q=gato&mode=hybrid", headers=TOKEN)).json() == text


async def test_failure_retries_by_itself_after_the_interval(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.services import indexer as indexer_mod

    monkeypatch.setattr(indexer_mod, "EMBED_RETRY_SECONDS", 0.05)
    fake = FakeEmbedder(fail=True)
    ix = Indexer(env.pool, embedder=fake)  # type: ignore[arg-type]
    await _seed(env, ix)
    if ix._embed_task:
        await ix._embed_task  # falha e agenda a próxima
    fake.fail = False
    assert ix._embed_task is not None
    await ix._embed_task  # a tentativa agendada roda sem nota nova nem reconfiguração
    assert all(c["has"] for c in await _chunks(env)) and ix.state.embeddings_error is None
