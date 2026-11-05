"""Indexador + busca contra PostgreSQL real com pgvector.

Roda com BIBLO_TEST_DB=1 (ver README § Testes); usa um database próprio, `biblo_test`.
"""

import os
from collections.abc import AsyncIterator
from pathlib import Path

import asyncpg
import pytest

from app import db
from app.config import settings
from app.services.embeddings import EmbeddingsClient
from app.services.indexer import Indexer
from app.services.rag import hybrid_search

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(os.environ.get("BIBLO_TEST_DB") != "1", reason="defina BIBLO_TEST_DB=1 com Postgres acessível"),
]

TEST_DB = "biblo_test"


class FakeEmbedder(EmbeddingsClient):
    """Vetores determinísticos: 1.0 na dimensão do hash de cada palavra."""

    def __init__(self, model: str = "fake-v1") -> None:
        super().__init__(provider="fake", base_url="", model=model, dim=768)

    async def embed(self, texts: list[str], kind: str = "document") -> list[list[float]]:
        vectors = []
        for text in texts:
            v = [0.0] * 768
            for word in text.lower().split():
                v[hash(word) % 768] += 1.0
            v[0] += 0.001
            vectors.append(v)
        return vectors


@pytest.fixture
async def pool() -> AsyncIterator[asyncpg.Pool]:
    admin = await asyncpg.connect(
        user=settings.DB_USER, password=settings.DB_PASSWORD, host=settings.DB_HOST, port=settings.DB_PORT, database="postgres"
    )
    await admin.execute(f"DROP DATABASE IF EXISTS {TEST_DB} WITH (FORCE)")
    await admin.execute(f"CREATE DATABASE {TEST_DB}")
    await admin.close()
    p = await asyncpg.create_pool(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        database=TEST_DB,
        server_settings=db.SERVER_SETTINGS,  # como o pool da API: o legado em public não é escondido por biblo.*
    )
    async with p.acquire() as conn:
        assert await db.ensure_schema(conn) is True
        assert await db.ensure_schema(conn) is False  # idempotente
    yield p
    await p.close()


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = tmp_path / "bibliotecas"
    (root / "notas").mkdir(parents=True)
    (root / "notas" / "config.md").write_text("# Configuração\nA configuração do gateway fica no .env.\n", encoding="utf-8")
    (root / "notas" / "indice.md").write_text("# Índice\nComece por [[config]] e [[inexistente]].\n", encoding="utf-8")
    return root


async def test_reconcile_indexes_and_search_ignores_accents(pool: asyncpg.Pool, root: Path) -> None:
    indexer = Indexer(root, pool, FakeEmbedder())
    result = await indexer.reconcile()
    assert result == {"scanned": 2, "reindexed": 2, "removed": 0}

    async with pool.acquire() as conn:
        hits, mode = await hybrid_search(conn, "configuracao", indexer.embedder, limit=5)
    assert mode == "hybrid"
    assert hits[0].path == "notas/config.md"
    assert hits[0].start_line == 1


async def test_reconcile_is_incremental_and_removes_orphans(pool: asyncpg.Pool, root: Path) -> None:
    indexer = Indexer(root, pool, FakeEmbedder())
    await indexer.reconcile()
    assert (await indexer.reconcile())["reindexed"] == 0

    (root / "notas" / "indice.md").unlink()
    (root / "notas" / "nova.md").write_text("# Nova\ncriada com a API parada", encoding="utf-8")
    result = await indexer.reconcile()
    assert result == {"scanned": 2, "reindexed": 1, "removed": 1}


async def test_links_are_stored_for_backlinks(pool: asyncpg.Pool, root: Path) -> None:
    await Indexer(root, pool, FakeEmbedder()).reconcile()
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            "SELECT d.path, l.target_key FROM links l JOIN documents d ON d.id = l.source_id ORDER BY 2"
        )
    assert [(r["path"], r["target_key"]) for r in rows] == [("notas/indice.md", "config"), ("notas/indice.md", "inexistente")]


async def test_changing_embedding_model_invalidates_old_vectors(pool: asyncpg.Pool, root: Path) -> None:
    first = Indexer(root, pool, FakeEmbedder("fake-v1"))
    await first.check_embedding_space()
    await first.reconcile()

    second = Indexer(root, pool, FakeEmbedder("fake-v2"))
    await second.check_embedding_space()
    await second.refresh_counts()
    assert second.state.chunks_without_embedding == second.state.total_chunks > 0

    assert await second.backfill_embeddings() == second.state.total_chunks
    async with pool.acquire() as conn:
        models = {r["embedding_model"] for r in await conn.fetch("SELECT embedding_model FROM chunks")}
    assert models == {"fake:fake-v2"}


async def test_without_embeddings_search_falls_back_to_text(pool: asyncpg.Pool, root: Path) -> None:
    indexer = Indexer(root, pool, EmbeddingsClient(provider="none"))
    await indexer.reconcile()
    async with pool.acquire() as conn:
        hits, mode = await hybrid_search(conn, "gateway", indexer.embedder)
    assert mode == "text" and hits[0].path == "notas/config.md"


async def test_natural_language_question_matches_any_term(pool: asyncpg.Pool, root: Path) -> None:
    indexer = Indexer(root, pool, EmbeddingsClient(provider="none"))
    await indexer.reconcile()
    async with pool.acquire() as conn:
        hits, _ = await hybrid_search(conn, "Como funciona a configuração?", indexer.embedder)
        empty, _ = await hybrid_search(conn, "como a de", indexer.embedder)  # só stopwords
    assert hits and hits[0].path == "notas/config.md"
    assert empty == []


async def test_search_can_be_scoped_to_one_library(pool: asyncpg.Pool, root: Path) -> None:
    (root / "outra").mkdir()
    (root / "outra" / "gateway.md").write_text("# Gateway\nO gateway da outra biblioteca.\n", encoding="utf-8")
    (root / "solta.md").write_text("# Solta\ngateway fora de biblioteca\n", encoding="utf-8")
    indexer = Indexer(root, pool, EmbeddingsClient(provider="none"))
    assert (await indexer.reconcile())["scanned"] == 3  # o arquivo solto na raiz não entra
    async with pool.acquire() as conn:
        everywhere, _ = await hybrid_search(conn, "gateway", indexer.embedder)
        only_other, _ = await hybrid_search(conn, "gateway", indexer.embedder, library="outra")
    assert {h.path for h in everywhere} == {"notas/config.md", "outra/gateway.md"}
    assert [h.path for h in only_other] == ["outra/gateway.md"]


async def test_local_graph_resolution(pool: asyncpg.Pool, root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.routers.search import local_graph
    import app.db as app_db

    monkeypatch.setattr(app_db, "_pool", pool)

    indexer = Indexer(root, pool, FakeEmbedder())
    await indexer.reconcile()

    # 1. Depth 1 a partir de notas/indice.md
    res = await local_graph(path="notas/indice.md", depth=1)
    assert res["center"] == "notas/indice.md"
    assert res["depth"] == 1
    node_ids = {n["id"] for n in res["nodes"]}
    assert "notas/indice.md" in node_ids
    assert "notas/config.md" in node_ids
    assert "unresolved:inexistente" in node_ids

    center = next(n for n in res["nodes"] if n["id"] == "notas/indice.md")
    assert center["isCenter"] is True
    assert center["title"] == "Índice"

    unresolved = next(n for n in res["nodes"] if n["id"] == "unresolved:inexistente")
    assert unresolved["unresolved"] is True
    assert unresolved["path"] is None

    edges = {(e["source"], e["target"]) for e in res["edges"]}
    assert ("notas/indice.md", "notas/config.md") in edges
    assert ("notas/indice.md", "unresolved:inexistente") in edges

    # 2. Depth 1 a partir de notas/config.md (recebe backlink de notas/indice.md)
    res_cfg = await local_graph(path="notas/config.md", depth=1)
    cfg_nodes = {n["id"] for n in res_cfg["nodes"]}
    assert "notas/indice.md" in cfg_nodes
    assert any(
        e["source"] == "notas/indice.md" and e["target"] == "notas/config.md" and e["kind"] == "backlink"
        for e in res_cfg["edges"]
    )

