"""Ferramentas MCP de leitura e busca do Biblo, lendo do banco (KB-T06).

As notas moram em `biblo.notes`; a identificação é pelo `id` da nota (devolvido por listar e buscar). O ETag é o número
da revisão atual entre aspas, o mesmo da API v1 (`If-Match`).
"""

from pathlib import Path
from typing import Any
from uuid import UUID

import asyncpg

# Importa app.mcp primeiro para inicializar shims de compatibilidade
import app.mcp  # noqa: F401
from app import db
from app.mcp.protocol import INTERNAL_ERROR, INVALID_PARAMS, McpError
from app.services import notes_service
from app.services.notes_search import search_notes
from app.services.notes_shared import etag, fetch_note

LIST_KEYS = ("id", "library_id", "slug", "title", "area", "subarea", "folder_path", "tags", "current_revision", "updated_at")


async def get_pool() -> asyncpg.Pool:
    """Pool da API; no stdio (processo próprio) abre um a partir das variáveis de ambiente."""
    try:
        return await db.connect()
    except Exception as exc:
        raise McpError(INTERNAL_ERROR, f"Banco indisponível: {type(exc).__name__}") from exc


def note_uuid(note_id: str) -> str:
    try:
        return str(UUID(str(note_id)))
    except ValueError as exc:
        raise McpError(
            INVALID_PARAMS, f"'{note_id}' não é um id de nota válido (use o id de biblo_list_notes ou biblo_search)."
        ) from exc


async def load_note(note_id: str) -> dict[str, Any]:
    pool = await get_pool()
    async with pool.acquire() as conn:
        try:
            return await fetch_note(conn, note_uuid(note_id))
        except Exception as exc:
            if getattr(exc, "status_code", None) == 404:
                raise McpError(INVALID_PARAMS, f"Nota '{note_id}' não encontrada.") from exc
            raise


def note_view(note: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": note["id"],
        "library_id": note["library_id"],
        "slug": note["slug"],
        "title": note["title"],
        "area": note["area"],
        "subarea": note["subarea"],
        "folder_path": note["folder_path"],
        "status": note["status"],
        "tags": note["tags"],
        "frontmatter": note["frontmatter"],
        "content": note["body"],
        "etag": etag(note["current_revision"]),
        "revision": note["current_revision"],
        "kind": "markdown",
    }


async def tool_list_libraries(libraries_root: Path | None = None) -> list[dict[str, Any]]:
    """Lista as bibliotecas do banco."""
    pool = await get_pool()
    rows = await pool.fetch("SELECT id::text AS id, slug, name, description FROM biblo.libraries ORDER BY slug")
    return [dict(r) for r in rows]


async def tool_list_notes(
    library: str | None = None,
    area: str | None = None,
    subarea: str | None = None,
    q: str | None = None,
    limit: int = 50,
    offset: int = 0,
    libraries_root: Path | None = None,
) -> dict[str, Any]:
    """Lista notas ativas, com filtros opcionais (`library` é o slug ou o id; `q` filtra por título/slug)."""
    pool = await get_pool()
    async with pool.acquire() as conn:
        library_id = None
        if library:
            library_id = await conn.fetchval("SELECT id::text FROM biblo.libraries WHERE slug = $1 OR id::text = $1", library)
            if library_id is None:
                raise McpError(INVALID_PARAMS, f"Biblioteca '{library}' não encontrada.")
        page = await notes_service.list_notes(
            conn,
            library_id=library_id,
            area=area,
            subarea=subarea,
            q=q,
            limit=max(1, min(int(limit), 200)),
            offset=max(0, int(offset)),
        )
    return {"items": [{k: item[k] for k in LIST_KEYS} for item in page["items"]], "total": page["total"]}


async def tool_read_note(note_id: str, libraries_root: Path | None = None) -> dict[str, Any]:
    """Lê o conteúdo integral, os metadados e o ETag (revisão) de uma nota."""
    return note_view(await load_note(note_id))


async def tool_search(
    query: str,
    library: str | None = None,
    limit: int = 10,
    libraries_root: Path | None = None,
    area: str | None = None,
) -> dict[str, Any]:
    """Busca textual (sem acento) nas notas ativas, com trecho."""
    if not query or not query.strip():
        raise McpError(INVALID_PARAMS, "O parâmetro 'query' não pode ser vazio.")
    pool = await get_pool()
    async with pool.acquire() as conn:
        items = await search_notes(conn, query, library=library, area=area, limit=max(1, min(int(limit), 50)))
    return {"mode": "text", "results": items}


async def tool_get_context(note_id: str, libraries_root: Path | None = None) -> dict[str, Any]:
    """Contexto relacional de uma nota: conteúdo, backlinks, links de saída e grafo local (1 salto)."""
    note = await load_note(note_id)
    pool = await get_pool()
    async with pool.acquire() as conn:
        backlinks = [
            dict(r)
            for r in await conn.fetch(
                "SELECT n.id::text AS id, n.slug, n.title FROM biblo.note_links l JOIN biblo.notes n ON n.id = l.source_note_id"
                " WHERE l.target_note_id = $1::uuid AND n.status = 'ativa' ORDER BY lower(n.title), n.id",
                note["id"],
            )
        ]
        outgoing = [
            {"target": r["target_key"], "note_id": r["note_id"], "title": r["title"]}
            for r in await conn.fetch(
                "SELECT l.target_key, n.id::text AS note_id, n.title FROM biblo.note_links l"
                " LEFT JOIN biblo.notes n ON n.id = l.target_note_id WHERE l.source_note_id = $1::uuid ORDER BY l.target_key",
                note["id"],
            )
        ]
    nodes: dict[str, dict[str, Any]] = {note["id"]: {"id": note["id"], "title": note["title"], "isCenter": True}}
    edges: list[dict[str, str]] = []
    for b in backlinks:
        nodes.setdefault(b["id"], {"id": b["id"], "title": b["title"], "isCenter": False})
        edges.append({"source": b["id"], "target": note["id"]})
    for o in outgoing:
        node_id = o["note_id"] or f"unresolved:{o['target']}"
        nodes.setdefault(node_id, {"id": node_id, "title": o["title"] or o["target"], "isCenter": False})
        edges.append({"source": note["id"], "target": node_id})
    return {
        "doc": note_view(note),
        "backlinks": backlinks,
        "outgoing": outgoing,
        "graph": {"nodes": list(nodes.values()), "edges": edges},
    }


def register_read_tools(dispatcher: Any, libraries_root: Path | None = None) -> None:
    """Registra as ferramentas de leitura no dispatcher MCP (`libraries_root` ficou só por compatibilidade)."""
    dispatcher.register_tool(
        name="biblo_list_libraries",
        description="Lista as bibliotecas de conhecimento do Biblo.",
        input_schema={"type": "object", "properties": {}},
        handler=tool_list_libraries,
    )
    dispatcher.register_tool(
        name="biblo_list_notes",
        description="Lista notas ativas do Biblo (id, título, área, subárea, tags). Use o id nas outras ferramentas.",
        input_schema={
            "type": "object",
            "properties": {
                "library": {"type": "string", "description": "Slug ou id da biblioteca."},
                "area": {"type": "string", "description": "Código da área (ex: TEC)."},
                "subarea": {"type": "string", "description": "Código da subárea (ex: IA)."},
                "q": {"type": "string", "description": "Filtro por título ou slug."},
                "limit": {"type": "integer", "description": "Máximo de notas (padrão 50)."},
                "offset": {"type": "integer", "description": "Deslocamento da página."},
            },
        },
        handler=tool_list_notes,
    )
    dispatcher.register_tool(
        name="biblo_read_note",
        description="Lê o conteúdo completo, os metadados e o ETag (revisão atual) de uma nota pelo id.",
        input_schema={
            "type": "object",
            "properties": {"note_id": {"type": "string", "description": "Id da nota."}},
            "required": ["note_id"],
        },
        handler=tool_read_note,
    )
    dispatcher.register_tool(
        name="biblo_search",
        description="Busca textual (sem distinção de acento) nas notas ativas do Biblo, com trecho.",
        input_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Texto a pesquisar."},
                "library": {"type": "string", "description": "Slug ou id da biblioteca, opcional."},
                "area": {"type": "string", "description": "Código da área, opcional."},
                "limit": {"type": "integer", "description": "Número máximo de resultados (padrão: 10)."},
            },
            "required": ["query"],
        },
        handler=lambda query, library=None, limit=10, area=None: tool_search(query, library, limit, area=area),
    )
    dispatcher.register_tool(
        name="biblo_get_context",
        description="Contexto relacional de uma nota: conteúdo, backlinks, links de saída e grafo local.",
        input_schema={
            "type": "object",
            "properties": {"note_id": {"type": "string", "description": "Id da nota."}},
            "required": ["note_id"],
        },
        handler=tool_get_context,
    )
