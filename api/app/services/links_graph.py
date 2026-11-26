"""Links, backlinks, resolução de wikilinks, grafo e tags das notas do banco (KB-T10a).

Lê `biblo.notes`, `biblo.note_links` e `biblo.note_tags` (alimentadas pelo indexador do KB-T06). Formas do cliente
`web/src/api/v1`. Wikilinks resolvem primeiro na biblioteca da nota e, sem destino lá, em outra biblioteca quando o
primeiro segmento é o slug dela (`[[leituras/kafka]]`, spec FEAT_BIBLO_WIKILINK_ENTRE_BIBLIOTECAS); alvo arquivado não é
alvo.
"""

import re
from collections import deque
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

import asyncpg

from app.services.parser import normalize_link_target, strip_code

# [[alvo#seção|apelido]] (e ![[...]]): mesma delimitação do WIKILINK_RE do parser, com seção e apelido capturados.
LINK_DETAIL_RE = re.compile(r"\[\[([^\[\]|#]+)(?:#([^\[\]|]*))?(?:\|([^\[\]]*))?\]\]")
ANY_WIKILINK_RE = re.compile(r"!?\[\[[^\]]*\]\]")
SNIPPET_CHARS = 200

REF_COLUMNS = "n.id::text AS id, n.library_id::text AS library_id, n.slug, n.title, n.area, n.subarea, n.status"

NOTE_SQL = (
    "SELECT n.id::text AS id, n.library_id::text AS library_id, n.title, n.body, n.status"
    " FROM biblo.notes n WHERE n.id = $1::uuid"
)

OUTGOING_SQL = """
SELECT l.target_key, t.id::text AS target_note_id, t.title AS target_title
FROM biblo.note_links l LEFT JOIN biblo.notes t ON t.id = l.target_note_id AND t.status = 'ativa'
WHERE l.source_note_id = $1::uuid ORDER BY l.target_key
"""

BACKLINKS_SQL = f"""
SELECT {REF_COLUMNS}, n.body, l.target_key
FROM biblo.note_links l JOIN biblo.notes n ON n.id = l.source_note_id
WHERE l.target_note_id = $1::uuid AND n.status = 'ativa' AND n.id <> $1::uuid
ORDER BY n.title, n.id
"""

MENTIONS_SQL = f"""
SELECT {REF_COLUMNS}, n.body FROM biblo.notes n
WHERE n.library_id = $1::uuid AND n.status = 'ativa' AND n.id <> $2::uuid AND position(lower($3::text) in lower(n.body)) > 0
ORDER BY n.title, n.id LIMIT 200
"""

# Grafo (D7): nada carrega a biblioteca inteira. O global filtra no banco e corta nas `limit` notas mais ligadas; o
# local anda salto a salto a partir da nota central (e atravessa bibliotecas, como os wikilinks do item 9).
GRAPH_COLUMNS = """
n.id::text AS id, n.library_id::text AS library_id, n.title, n.area, n.subarea,
COALESCE((SELECT array_agg(t.name ORDER BY t.name) FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id
          WHERE nt.note_id = n.id), '{}') AS tags
"""
GRAPH_FILTER = """n.status = 'ativa' AND ($1::uuid IS NULL OR n.library_id = $1::uuid) AND ($2::text IS NULL OR n.area = $2)
  AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id
                                   WHERE nt.note_id = n.id AND t.name = $3))"""
GRAPH_COUNT_SQL = f"SELECT count(*) FROM biblo.notes n WHERE {GRAPH_FILTER}"
GRAPH_NOTES_SQL = f"""
SELECT {GRAPH_COLUMNS} FROM biblo.notes n WHERE {GRAPH_FILTER}
ORDER BY (SELECT count(*) FROM biblo.note_links l WHERE l.source_note_id = n.id)
       + (SELECT count(*) FROM biblo.note_links l WHERE l.target_note_id = n.id) DESC, n.title, n.id
LIMIT $4
"""
GRAPH_NOTES_BY_ID_SQL = f"""
SELECT {GRAPH_COLUMNS} FROM biblo.notes n WHERE n.status = 'ativa' AND n.id = ANY($1::uuid[]) ORDER BY n.title, n.id
"""
GRAPH_LINKS_SQL = """
SELECT l.source_note_id::text AS source_id, l.target_key, l.target_note_id::text AS target_note_id
FROM biblo.note_links l WHERE l.source_note_id = ANY($1::uuid[]) ORDER BY l.source_note_id, l.target_key
"""
NEIGHBORS_SQL = """
SELECT l.source_note_id::text AS source_id, l.target_note_id::text AS target_id
FROM biblo.note_links l
JOIN biblo.notes s ON s.id = l.source_note_id AND s.status = 'ativa'
JOIN biblo.notes t ON t.id = l.target_note_id AND t.status = 'ativa'
WHERE l.source_note_id = ANY($1::uuid[]) OR l.target_note_id = ANY($1::uuid[])
"""
GRAPH_DEFAULT_LIMIT = 2000
GRAPH_MAX_LIMIT = 10000

TAGS_SQL = """
SELECT t.name, count(*)::int AS count FROM biblo.tags t
JOIN biblo.note_tags nt ON nt.tag_id = t.id JOIN biblo.notes n ON n.id = nt.note_id
WHERE n.status = 'ativa' AND ($1::uuid IS NULL OR n.library_id = $1::uuid)
GROUP BY t.name ORDER BY count(*) DESC, t.name
"""


def _ref(row: Mapping[str, Any]) -> dict[str, Any]:
    return {k: row[k] for k in ("id", "library_id", "slug", "title", "area", "subarea", "status")}


def _clip(line: str) -> str:
    line = line.strip()
    return line if len(line) <= SNIPPET_CHARS else line[:SNIPPET_CHARS].rstrip() + "…"


def link_details(body: str) -> dict[str, tuple[str | None, str | None]]:
    """Seção e apelido da primeira ocorrência de cada alvo (chave normalizada), ignorando código."""
    out: dict[str, tuple[str | None, str | None]] = {}
    for m in LINK_DETAIL_RE.finditer(strip_code(body)):
        key = normalize_link_target(m.group(1))
        if key:
            out.setdefault(key, (m.group(2) or None, m.group(3) or None))
    return out


def link_line(body: str, target_key: str) -> str:
    """Primeira linha do corpo com um wikilink para `target_key` (contexto do backlink)."""
    for line in body.split("\n"):
        for m in LINK_DETAIL_RE.finditer(line):
            if normalize_link_target(m.group(1)) == target_key:
                return _clip(line)
    return ""


def mention_line(body: str, title: str) -> str:
    """Primeira linha que cita o título fora de wikilinks (e de código); vazio se não houver."""
    needle = title.strip().lower()
    if not needle:
        return ""
    for line in strip_code(body).split("\n"):
        if needle in ANY_WIKILINK_RE.sub(" ", line).lower():
            return _clip(line)
    return ""


async def get_note(conn: asyncpg.Connection, note_id: str) -> asyncpg.Record | None:
    return await conn.fetchrow(NOTE_SQL, note_id)


async def outgoing(conn: asyncpg.Connection, note: Mapping[str, Any]) -> list[dict[str, Any]]:
    details = link_details(note["body"])
    out = []
    for r in await conn.fetch(OUTGOING_SQL, note["id"]):
        section, alias = details.get(r["target_key"], (None, None))
        out.append(
            {
                "target_key": r["target_key"],
                "section": section,
                "alias": alias,
                "target_note_id": r["target_note_id"] if r["target_title"] is not None else None,
                "target_title": r["target_title"],
            }
        )
    return out


async def backlinks(conn: asyncpg.Connection, note: Mapping[str, Any]) -> dict[str, list[dict[str, Any]]]:
    linked: dict[str, dict[str, Any]] = {}
    for r in await conn.fetch(BACKLINKS_SQL, note["id"]):
        linked.setdefault(r["id"], {"note": _ref(r), "snippet": link_line(r["body"], r["target_key"])})
    mentions = []
    for r in await conn.fetch(MENTIONS_SQL, note["library_id"], note["id"], note["title"]):
        if r["id"] in linked:
            continue
        line = mention_line(r["body"], note["title"])
        if line:
            mentions.append({"note": _ref(r), "snippet": line})
    return {"backlinks": list(linked.values()), "mentions": mentions}


SLUG_IN_LIBRARY_SQL = """
SELECT n.id::text FROM biblo.notes n
WHERE n.library_id = $1::uuid AND n.status = 'ativa' AND lower(n.slug) = $2 AND ($3::uuid IS NULL OR n.id <> $3::uuid)
ORDER BY n.created_at, n.id LIMIT 1
"""


async def resolve_key(conn: asyncpg.Connection, library_id: str, key: str, exclude_id: str | None = None) -> str | None:
    """Regra única de resolução (indexador e `resolve`): o último segmento entre os slugs da própria biblioteca; sem
    destino lá e com `/`, o primeiro segmento como slug de biblioteca e o último entre os slugs dela. O local ganha, então
    nenhum link que já resolvia muda de destino."""
    if not key:
        return None
    slug = key.rsplit("/", 1)[-1]
    found = await conn.fetchval(SLUG_IN_LIBRARY_SQL, library_id, slug, exclude_id)
    if found is None and "/" in key:
        other = await conn.fetchval("SELECT id::text FROM biblo.libraries WHERE slug = $1", key.split("/", 1)[0])
        if other is not None and other != library_id:
            found = await conn.fetchval(SLUG_IN_LIBRARY_SQL, other, slug, exclude_id)
    return None if found is None else str(found)


async def resolve(conn: asyncpg.Connection, library_id: str, target: str) -> str | None:
    return await resolve_key(conn, library_id, normalize_link_target(target))


def build_graph(
    notes: Sequence[Mapping[str, Any]],
    links: Iterable[Mapping[str, Any]],
    *,
    center: str | None = None,
    depth: int | None = None,
) -> dict[str, Any]:
    """Grafo a partir de notas ativas e links. Com `center`, só os `depth` saltos (saída e entrada) em volta dele.

    Link quebrado vira nó `missing:<chave>`; link para nota fora do conjunto (arquivada, outra biblioteca) é omitido.
    """
    by_id = {n["id"]: n for n in notes}
    links = list(links)
    if center is not None:
        reached = {center}
        queue = deque([(center, 0)])
        while queue:
            current, d = queue.popleft()
            if d >= (depth or 0):
                continue
            for lk in links:
                tgt = lk["target_note_id"]
                if lk["source_id"] == current and tgt in by_id:
                    other = tgt
                elif tgt == current and lk["source_id"] in by_id:
                    other = lk["source_id"]
                else:
                    continue
                if other not in reached:
                    reached.add(other)
                    queue.append((other, d + 1))
        included = [n for n in notes if n["id"] in reached]
    else:
        included = list(notes)
    ids = {n["id"] for n in included}
    nodes: dict[str, dict[str, Any]] = {
        f"note:{n['id']}": {
            "id": f"note:{n['id']}",
            "note_id": n["id"],
            "title": n["title"],
            "library_id": n["library_id"],
            "area": n["area"],
            "subarea": n["subarea"],
            "tags": list(n["tags"]),
            "unresolved": False,
            "is_center": n["id"] == center,
        }
        for n in included
    }
    edges: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for lk in links:
        src = lk["source_id"]
        if src not in ids:
            continue
        if lk["target_note_id"]:
            if lk["target_note_id"] not in ids or lk["target_note_id"] == src:
                continue
            target = f"note:{lk['target_note_id']}"
        else:
            target = f"missing:{lk['target_key']}"
            nodes.setdefault(
                target,
                {
                    "id": target,
                    "note_id": None,
                    "title": lk["target_key"],
                    "library_id": by_id[src]["library_id"],
                    "area": None,
                    "subarea": None,
                    "tags": [],
                    "unresolved": True,
                    "is_center": False,
                },
            )
        if (f"note:{src}", target) not in seen:
            seen.add((f"note:{src}", target))
            edges.append({"source": f"note:{src}", "target": target})
    return {"center": f"note:{center}" if center else None, "depth": depth, "nodes": list(nodes.values()), "edges": edges}


async def local_graph(conn: asyncpg.Connection, note: Mapping[str, Any], depth: int) -> dict[str, Any]:
    """Só as notas a até `depth` saltos da central (saída e entrada), buscadas salto a salto."""
    reached = {note["id"]}
    frontier = {note["id"]}
    for _ in range(depth):
        if not frontier:
            break
        found: set[str] = set()
        for r in await conn.fetch(NEIGHBORS_SQL, sorted(frontier)):
            found.update((r["source_id"], r["target_id"]))
        frontier = found - reached
        reached |= found
    ids = sorted(reached)
    notes = [dict(r) for r in await conn.fetch(GRAPH_NOTES_BY_ID_SQL, ids)]
    links = [dict(r) for r in await conn.fetch(GRAPH_LINKS_SQL, ids)]
    return build_graph(notes, links, center=note["id"], depth=depth)


async def global_graph(
    conn: asyncpg.Connection,
    library_id: str | None = None,
    area: str | None = None,
    tag: str | None = None,
    limit: int = GRAPH_DEFAULT_LIMIT,
) -> dict[str, Any]:
    """Notas filtradas no banco; acima de `limit`, ficam as mais ligadas e `truncated` avisa."""
    total = int(await conn.fetchval(GRAPH_COUNT_SQL, library_id, area, tag) or 0)
    notes = [dict(r) for r in await conn.fetch(GRAPH_NOTES_SQL, library_id, area, tag, limit)]
    notes.sort(key=lambda n: (n["title"], n["id"]))
    links = [dict(r) for r in await conn.fetch(GRAPH_LINKS_SQL, [n["id"] for n in notes])]
    return {**build_graph(notes, links), "total_notes": total, "truncated": total > len(notes)}


async def tag_counts(conn: asyncpg.Connection, library_id: str | None = None) -> list[dict[str, Any]]:
    return [{"name": r["name"], "count": r["count"]} for r in await conn.fetch(TAGS_SQL, library_id)]
