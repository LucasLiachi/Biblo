"""Busca textual nas notas ativas (KB-T06): FTS `portuguese_unaccent` sobre `public.chunks.note_id`, sem embeddings.

Consumida pela rota `GET /api/v1/search` (Vegapunk e Athena) e pelo MCP.
"""

from typing import Any

import asyncpg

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
