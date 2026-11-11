import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.db import pool
from app.middlewares.security import verify_session_token
from app.services.embeddings import embeddings_client
from app.services.library_fs import library_of
from app.services.notes_deps import get_pool, require_read
from app.services.notes_search import search_notes
from app.services.parser import normalize_link_target
from app.services.rag import hybrid_search

router = APIRouter(prefix="/api", tags=["Busca"], dependencies=[Depends(verify_session_token)])
# Busca das notas do banco (KB-T06): sessão humana ou token de serviço com escopo de leitura.
v1_router = APIRouter(prefix="/api/v1", tags=["Busca"], dependencies=[Depends(require_read)])


@v1_router.get("/search")
async def search_v1(
    q: str = Query(..., min_length=1, max_length=500),
    library: str | None = Query(None, max_length=100),
    area: str | None = Query(None, max_length=10),
    subarea: str | None = Query(None, max_length=10),
    limit: int = Query(10, ge=1, le=50),
    db_pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, object]:
    async with db_pool.acquire() as conn:
        items = await search_notes(conn, q, library=library, area=area, subarea=subarea, limit=limit)
    return {"mode": "text", "items": items, "total": len(items)}


def _require_pool():  # type: ignore[no-untyped-def]
    if (p := pool()) is None:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Índice indisponível: o banco não está conectado.")
    return p


@router.get("/search")
async def search(
    q: str = Query(..., min_length=1, max_length=500),
    limit: int = Query(10, ge=1, le=50),
    library: str | None = Query(None),
) -> dict[str, object]:
    async with _require_pool().acquire() as conn:
        hits, mode = await hybrid_search(conn, q, embeddings_client, limit=limit, library=library)
    return {"mode": mode, "results": [h.citation() for h in hits]}


# [[wikilinks]] resolvem só dentro da biblioteca do documento: link_key = "<biblioteca>/<caminho sem extensão>".
RESOLVE_IN_LIBRARY = """
    SELECT t.path FROM documents t
    WHERE t.link_key = $1 || '/' || {target} OR (starts_with(t.link_key, $1 || '/') AND t.link_key LIKE '%/' || {target})
    ORDER BY (t.link_key = $1 || '/' || {target}) DESC, length(t.link_key) LIMIT 1
"""


@router.get("/links")
async def links(path: str = Query(...)) -> dict[str, object]:
    """Backlinks (quem aponta para este documento) e links de saída resolvidos, dentro da mesma biblioteca."""
    library = library_of(path)
    key = normalize_link_target(path)[len(library) + 1 :]
    stem_key = key.rsplit("/", 1)[-1]
    async with _require_pool().acquire() as conn:
        backlinks = await conn.fetch(
            """
            SELECT DISTINCT d.path, d.title, d.kind FROM links l
            JOIN documents d ON d.id = l.source_id
            WHERE (l.target_key = $2 OR l.target_key = $3) AND d.path <> $4 AND starts_with(d.path, $1 || '/')
            ORDER BY d.path
            """,
            library,
            key,
            stem_key,
            path,
        )
        outgoing = await conn.fetch(
            f"""
            SELECT l.target_key, ({RESOLVE_IN_LIBRARY.format(target="l.target_key")}) AS path
            FROM links l JOIN documents d ON d.id = l.source_id
            WHERE d.path = $2 ORDER BY l.target_key
            """,
            library,
            path,
        )
    return {
        "backlinks": [dict(r) for r in backlinks],
        "outgoing": [{"target": r["target_key"], "path": r["path"]} for r in outgoing],
    }


@router.get("/links/resolve")
async def resolve_link(target: str = Query(..., min_length=1), library: str = Query(..., min_length=1)) -> dict[str, str | None]:
    """Resolve o alvo de um [[wikilink]] para um caminho da biblioteca (ou null se não existir)."""
    key = normalize_link_target(target)
    async with _require_pool().acquire() as conn:
        path = await conn.fetchval(RESOLVE_IN_LIBRARY.format(target="$2"), library, key)
    return {"target": key, "path": path}


@router.get("/graph/local")
async def local_graph(
    path: str = Query(..., min_length=1),
    depth: int = Query(1, ge=1, le=2),
) -> dict[str, object]:
    """Retorna o subgrafo centrado no documento (1 ou 2 saltos de vizinhança)."""
    library = library_of(path)
    async with _require_pool().acquire() as conn:
        center_row = await conn.fetchrow(
            "SELECT id, path, title, kind, link_key FROM documents WHERE path = $1",
            path,
        )
        center_title = center_row["title"] if center_row else path.rsplit("/", 1)[-1]
        center_kind = center_row["kind"] if center_row else "markdown"

        nodes: dict[str, dict[str, object]] = {
            path: {
                "id": path,
                "path": path,
                "title": center_title,
                "kind": center_kind,
                "isCenter": True,
                "unresolved": False,
            }
        }
        edges: list[dict[str, object]] = []
        edge_keys: set[tuple[str, str]] = set()

        def add_edge(src: str, dst: str, kind: str) -> None:
            if (src, dst) not in edge_keys:
                edge_keys.add((src, dst))
                edges.append({"source": src, "target": dst, "kind": kind})

        async def fetch_direct_links(doc_path: str) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
            d_key = normalize_link_target(doc_path)[len(library) + 1 :]
            d_stem = d_key.rsplit("/", 1)[-1]
            b_links = await conn.fetch(
                """
                SELECT DISTINCT d.path, d.title, d.kind FROM links l
                JOIN documents d ON d.id = l.source_id
                WHERE (l.target_key = $2 OR l.target_key = $3) AND d.path <> $4 AND starts_with(d.path, $1 || '/')
                ORDER BY d.path
                """,
                library,
                d_key,
                d_stem,
                doc_path,
            )
            o_links = await conn.fetch(
                f"""
                SELECT l.target_key, ({RESOLVE_IN_LIBRARY.format(target="l.target_key")}) AS path
                FROM links l JOIN documents d ON d.id = l.source_id
                WHERE d.path = $2 ORDER BY l.target_key
                """,
                library,
                doc_path,
            )
            return [dict(b) for b in b_links], [dict(o) for o in o_links]

        # 1º salto (depth >= 1)
        b_links_1, o_links_1 = await fetch_direct_links(path)
        first_hop_paths: set[str] = set()

        for b in b_links_1:
            p = str(b["path"])
            first_hop_paths.add(p)
            if p not in nodes:
                nodes[p] = {
                    "id": p,
                    "path": p,
                    "title": b["title"],
                    "kind": b["kind"],
                    "isCenter": False,
                    "unresolved": False,
                }
            add_edge(p, path, "backlink")

        for o in o_links_1:
            target_path = o["path"]
            target_key = str(o["target_key"])
            if target_path:
                tp_str = str(target_path)
                first_hop_paths.add(tp_str)
                if tp_str not in nodes:
                    target_row = await conn.fetchrow("SELECT title, kind FROM documents WHERE path = $1", tp_str)
                    nodes[tp_str] = {
                        "id": tp_str,
                        "path": tp_str,
                        "title": target_row["title"] if target_row else tp_str.rsplit("/", 1)[-1],
                        "kind": target_row["kind"] if target_row else "markdown",
                        "isCenter": False,
                        "unresolved": False,
                    }
                add_edge(path, tp_str, "outgoing")
            else:
                unresolved_id = f"unresolved:{target_key}"
                if unresolved_id not in nodes:
                    nodes[unresolved_id] = {
                        "id": unresolved_id,
                        "path": None,
                        "title": target_key,
                        "kind": None,
                        "isCenter": False,
                        "unresolved": True,
                    }
                add_edge(path, unresolved_id, "outgoing")

        # 2º salto (depth == 2)
        if depth >= 2:
            for neighbor_path in list(first_hop_paths):
                b_links_2, o_links_2 = await fetch_direct_links(neighbor_path)
                for b in b_links_2:
                    p = str(b["path"])
                    if p not in nodes:
                        nodes[p] = {
                            "id": p,
                            "path": p,
                            "title": b["title"],
                            "kind": b["kind"],
                            "isCenter": False,
                            "unresolved": False,
                        }
                    add_edge(p, neighbor_path, "backlink")

                for o in o_links_2:
                    target_path = o["path"]
                    if target_path:
                        tp_str = str(target_path)
                        if tp_str not in nodes:
                            target_row = await conn.fetchrow("SELECT title, kind FROM documents WHERE path = $1", tp_str)
                            nodes[tp_str] = {
                                "id": tp_str,
                                "path": tp_str,
                                "title": target_row["title"] if target_row else tp_str.rsplit("/", 1)[-1],
                                "kind": target_row["kind"] if target_row else "markdown",
                                "isCenter": False,
                                "unresolved": False,
                            }
                        add_edge(neighbor_path, tp_str, "outgoing")

    return {
        "center": path,
        "depth": depth,
        "nodes": list(nodes.values()),
        "edges": edges,
    }
