"""Indexador: deriva de `biblo.notes` o índice de busca (chunks), as tags e os links.

O banco é a fonte (KB-T06). Não há watcher de arquivos: toda escrita de nota enfileira o id dela (`enqueue_notes`,
chamado por `revisions.add_revision`) e o worker reindexa em lote, depois de um debounce curto. No boot, notas ativas
sem chunks são indexadas (índice vazio = reindexação completa). Embeddings ficaram de fora (backlog B9): os chunks
guardam `embedding = NULL` e a busca é textual (`portuguese_unaccent`).
"""

import asyncio
import json
from datetime import UTC, datetime
from typing import Any

import asyncpg

from app.config import settings
from app.importer.vault import collect_tags, header_fields
from app.services.parser import Chunk, extract_wikilinks, parse_markdown, strip_code

DEBOUNCE_SECONDS = 0.5
MAX_ATTEMPTS = 3  # nota ainda invisível (transação de criação aberta) é tentada de novo


class IndexerState:
    def __init__(self) -> None:
        self.status = "starting"  # starting | idle | indexing | error | offline
        self.db_connected = False
        self.watcher_mode = "off"
        self.total_documents = 0
        self.total_chunks = 0
        self.chunks_without_embedding = 0
        self.pending = 0
        self.last_reconciliation: str | None = None
        self.last_error: str | None = None
        self.embedding_model = "desativado"
        self.embeddings_error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


def build_chunks(title: str, body: str) -> list[Chunk]:
    """Chunks do corpo, com o título na frente do heading (a busca acha a nota pelo título). Nota vazia vira 1 chunk."""
    chunks = parse_markdown(body, title).chunks[: settings.MAX_CHUNKS_PER_DOC]
    for chunk in chunks:
        chunk.heading = f"{title} > {chunk.heading}" if chunk.heading else title
    return chunks or [Chunk(0, title, 1, 1, title)]


class Indexer:
    def __init__(self, pool: asyncpg.Pool | None) -> None:
        self.pool = pool
        self.state = IndexerState()
        self.debounce = DEBOUNCE_SECONDS
        self._pending: set[str] = set()
        self._attempts: dict[str, int] = {}
        self._wake = asyncio.Event()
        self._lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None

    # ---------- ciclo de vida ----------

    async def start(self) -> None:
        if self.pool is None:
            self.state.status = "offline"
            self.state.last_error = "Banco indisponível: busca e chat ficam desativados até a reconexão."
            return
        self.state.db_connected = True
        await self.reconcile()
        self._task = asyncio.create_task(self._worker())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)

    # ---------- fila ----------

    def enqueue_notes(self, *note_ids: str) -> None:
        """Agenda a reindexação das notas (chamado dentro da transação de escrita; o worker espera o commit)."""
        self._pending.update(note_ids)
        self.state.pending = len(self._pending)
        self._wake.set()

    def notify(self, absolute_path: str) -> None:
        """Compatibilidade da API de arquivos (sai no KB-T08): o disco não alimenta mais o índice."""

    async def _worker(self) -> None:
        while True:
            await self._wake.wait()
            await asyncio.sleep(self.debounce)
            await self.flush()

    async def flush(self) -> None:
        """Processa a fila agora (o worker e os testes usam o mesmo caminho)."""
        async with self._lock:
            while self._pending:
                batch, self._pending = self._pending, set()
                self._wake.clear()
                self.state.pending = 0
                self.state.status = "indexing"
                for note_id in sorted(batch):
                    try:
                        if not await self.index_note(note_id):
                            self._retry(note_id)
                    except Exception as exc:  # uma nota ruim não derruba o indexador
                        self.state.last_error = f"{note_id}: {exc}"
                await self.refresh_counts()
            self.state.status = "idle"

    def _retry(self, note_id: str) -> None:
        self._attempts[note_id] = self._attempts.get(note_id, 0) + 1
        if self._attempts[note_id] < MAX_ATTEMPTS:
            self._pending.add(note_id)
        else:
            self._attempts.pop(note_id, None)

    # ---------- indexação ----------

    async def index_note(self, note_id: str) -> bool:
        """Refaz chunks, tags e links de uma nota. False = a nota ainda não existe para esta conexão."""
        assert self.pool is not None
        async with self.pool.acquire() as conn, conn.transaction():
            # FOR SHARE espera o commit de quem está escrevendo a nota e lê o estado já gravado.
            note = await conn.fetchrow(
                "SELECT id::text AS id, library_id::text AS library_id, title, body, status, frontmatter::text AS frontmatter"
                " FROM biblo.notes WHERE id = $1::uuid FOR SHARE",
                note_id,
            )
            if note is None:
                return False
            await conn.execute("DELETE FROM public.chunks WHERE note_id = $1::uuid", note_id)
            if note["status"] != "ativa":
                return True  # arquivada sai da busca; tags e links ficam como estão
            chunks = build_chunks(note["title"], note["body"])
            await conn.executemany(
                "INSERT INTO public.chunks (note_id, ordinal, start_line, end_line, heading, text)"
                " VALUES ($1::uuid, $2, $3, $4, $5, $6)",
                [(note_id, c.ordinal, c.start_line, c.end_line, c.heading, c.text) for c in chunks],
            )
            await self._derive_tags(conn, note)
            await self._derive_links(conn, note)
        self._attempts.pop(note_id, None)
        return True

    async def _derive_tags(self, conn: asyncpg.Connection, note: asyncpg.Record) -> None:
        frontmatter = json.loads(note["frontmatter"])
        tags = collect_tags(frontmatter, header_fields(note["body"]))
        await conn.execute("DELETE FROM biblo.note_tags WHERE note_id = $1::uuid", note["id"])
        for tag in tags:
            tag_id = await conn.fetchval(
                "INSERT INTO biblo.tags (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id",
                tag,
            )
            await conn.execute("INSERT INTO biblo.note_tags VALUES ($1::uuid, $2) ON CONFLICT DO NOTHING", note["id"], tag_id)

    async def _derive_links(self, conn: asyncpg.Connection, note: asyncpg.Record) -> None:
        keys = extract_wikilinks(strip_code(note["body"]))
        previous = {
            r["target_key"]: r["target_note_id"]
            for r in await conn.fetch(
                "SELECT target_key, target_note_id FROM biblo.note_links WHERE source_note_id = $1::uuid", note["id"]
            )
        }
        await conn.execute("DELETE FROM biblo.note_links WHERE source_note_id = $1::uuid", note["id"])
        for key in keys:
            target = await conn.fetchval(
                "SELECT id FROM biblo.notes WHERE library_id = $1::uuid AND status = 'ativa' AND lower(slug) = $2"
                " AND id <> $3::uuid ORDER BY created_at, id LIMIT 1",
                note["library_id"],
                key.rsplit("/", 1)[-1],
                note["id"],
            )
            await conn.execute(
                "INSERT INTO biblo.note_links (source_note_id, target_key, target_note_id) VALUES ($1::uuid, $2, $3)"
                " ON CONFLICT DO NOTHING",
                note["id"],
                key,
                target or previous.get(key),
            )

    async def reconcile(self, force: bool = False) -> dict[str, int]:
        """Indexa as notas ativas sem chunks (`force`: todas) e tira da busca as arquivadas."""
        assert self.pool is not None
        self.state.status = "indexing"
        async with self.pool.acquire() as conn:
            removed = await conn.fetchval(
                "WITH d AS (DELETE FROM public.chunks c USING biblo.notes n WHERE c.note_id = n.id AND n.status <> 'ativa'"
                " RETURNING 1) SELECT count(*) FROM d"
            )
            rows = await conn.fetch(
                "SELECT n.id::text AS id FROM biblo.notes n WHERE n.status = 'ativa' AND ($1 OR NOT EXISTS"
                " (SELECT 1 FROM public.chunks c WHERE c.note_id = n.id)) ORDER BY n.id",
                force,
            )
        changed = 0
        for row in rows:
            try:
                changed += await self.index_note(row["id"])
            except Exception as exc:
                self.state.last_error = f"{row['id']}: {exc}"
        await self.refresh_counts()
        self.state.last_reconciliation = datetime.now(UTC).isoformat()
        self.state.status = "idle"
        return {"scanned": len(rows), "reindexed": changed, "removed": int(removed or 0)}

    async def embeddings_reconfigured(self) -> None:
        """Embeddings estão fora desta entrega (B9): só atualiza os contadores."""
        if self.pool is not None:
            await self.refresh_counts()

    async def refresh_counts(self) -> None:
        assert self.pool is not None
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT (SELECT count(DISTINCT note_id) FROM public.chunks) AS notes,"
                " (SELECT count(*) FROM public.chunks) AS chunks,"
                " (SELECT count(*) FROM public.chunks WHERE embedding IS NULL) AS missing"
            )
        self.state.total_documents = row["notes"]
        self.state.total_chunks = row["chunks"]
        self.state.chunks_without_embedding = row["missing"]


_indexer: Indexer | None = None


def get_indexer() -> Indexer | None:
    return _indexer


def set_indexer(indexer: Indexer | None) -> None:
    global _indexer
    _indexer = indexer
