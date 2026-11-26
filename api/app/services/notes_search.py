"""Busca nas notas ativas: textual (KB-T06, FTS `portuguese_unaccent` sobre `public.chunks.note_id`) e, com
`mode=hybrid`, textual + vetorial fundidas por RRF (KB-D10).

Consumida pela rota `GET /api/v1/search` (Vegapunk e Athena) e pelo MCP. O padrão continua textual.
"""

from typing import Any

import asyncpg

from app.services.embeddings import EmbeddingsClient, EmbeddingsUnavailable

SNIPPET_CHARS = 200

SEARCH_SQL = """
WITH q AS (
    -- OR entre os termos; ::tsquery reaproveita os lexemas já normalizados (sem acento, com stemmer).
    SELECT replace(plainto_tsquery('portuguese_unaccent', $1)::text, ' & ', ' | ')::tsquery AS query
    WHERE plainto_tsquery('portuguese_unaccent', $1)::text <> ''
), best AS (
    SELECT DISTINCT ON (n.id) n.id, n.library_id, n.slug, n.title, n.area, n.subarea, n.updated_at, c.text,
           ts_rank_cd(c.tsv, q.query) AS rank
    FROM public.chunks c
    JOIN biblo.notes n ON n.id = c.note_id
    JOIN biblo.libraries l ON l.id = n.library_id, q
    WHERE n.status = 'ativa' AND c.tsv @@ q.query
      AND ($2::text IS NULL OR l.slug = $2 OR n.library_id::text = $2)
      AND ($3::text IS NULL OR n.area = $3)
      AND ($4::text IS NULL OR n.subarea = $4)
    ORDER BY n.id, rank DESC
)
SELECT id::text AS id, library_id::text AS library_id, slug, title, area, subarea, text AS snippet, updated_at
FROM best ORDER BY rank DESC, title, id LIMIT $5
"""


async def search_notes(
    conn: asyncpg.Connection,
    q: str,
    *,
    library: str | None = None,
    area: str | None = None,
    subarea: str | None = None,
    limit: int = 10,
) -> list[dict[str, Any]]:
    """Notas ativas que casam com `q`, da mais relevante à menos. `library` aceita slug ou id."""
    rows = await conn.fetch(SEARCH_SQL, q, library, area, subarea, limit)
    out = []
    for r in rows:
        item = dict(r)
        text = item["snippet"]
        item["snippet"] = text if len(text) <= SNIPPET_CHARS else text[:SNIPPET_CHARS].rstrip() + "…"
        out.append(item)
    return out


# ── Busca híbrida (KB-D10): textual + vetorial, fundidas por RRF ─────────────────────────────────────────────

VECTOR_SQL = """
WITH near AS (
    SELECT c.note_id, c.text, c.embedding <=> $1::vector AS dist
    FROM public.chunks c
    WHERE c.note_id IS NOT NULL AND c.embedding IS NOT NULL AND c.embedding_model = $2
    ORDER BY c.embedding <=> $1::vector LIMIT $6
)
SELECT DISTINCT ON (n.id) n.id::text AS id, n.library_id::text AS library_id, n.slug, n.title, n.area, n.subarea,
       n.updated_at, near.text AS snippet, near.dist
FROM near JOIN biblo.notes n ON n.id = near.note_id JOIN biblo.libraries l ON l.id = n.library_id
WHERE n.status = 'ativa'
  AND ($3::text IS NULL OR l.slug = $3 OR n.library_id::text = $3)
  AND ($4::text IS NULL OR n.area = $4)
  AND ($5::text IS NULL OR n.subarea = $5)
ORDER BY n.id, near.dist
"""
RRF_K = 60


def _clip(item: dict[str, Any]) -> dict[str, Any]:
    text = item["snippet"]
    item["snippet"] = text if len(text) <= SNIPPET_CHARS else text[:SNIPPET_CHARS].rstrip() + "…"
    return item


async def search_notes_hybrid(
    conn: asyncpg.Connection,
    q: str,
    embedder: EmbeddingsClient,
    *,
    library: str | None = None,
    area: str | None = None,
    subarea: str | None = None,
    limit: int = 10,
) -> tuple[list[dict[str, Any]], str]:
    """(itens, modo). Sem embeddings (desligados, fora do ar ou sem vetores do modelo) devolve a busca textual e `text`."""
    candidates = max(limit * 4, 20)
    text_items = await search_notes(conn, q, library=library, area=area, subarea=subarea, limit=candidates)
    if not embedder.enabled:
        return text_items[:limit], "text"
    try:
        [vector] = await embedder.embed([q], kind="query")
    except EmbeddingsUnavailable:
        return text_items[:limit], "text"
    rows = await conn.fetch(VECTOR_SQL, str(vector), embedder.model_id, library, area, subarea, candidates * 4)
    vector_items = [_clip({k: v for k, v in r.items() if k != "dist"}) for r in sorted(rows, key=lambda r: r["dist"])]
    if not vector_items:
        return text_items[:limit], "text"
    scores: dict[str, float] = {}
    by_id: dict[str, dict[str, Any]] = {}
    for ranking in (text_items, vector_items):
        for position, item in enumerate(ranking, start=1):
            scores[item["id"]] = scores.get(item["id"], 0.0) + 1.0 / (RRF_K + position)
            by_id.setdefault(item["id"], item)  # o trecho da busca textual ganha quando a nota aparece nas duas
    top = sorted(scores, key=lambda i: (-scores[i], by_id[i]["title"], i))[:limit]
    return [by_id[i] for i in top], "hybrid"
