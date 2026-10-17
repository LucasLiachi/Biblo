"""Ferramentas MCP de leitura, busca e contexto do Biblo."""

import json
from pathlib import Path
from typing import Any

# Importa app.mcp primeiro para inicializar shims de compatibilidade
import app.mcp  # noqa: F401
from app.mcp.protocol import INVALID_PARAMS, McpError
from app.services.library_fs import (
    ALLOWED_EXTENSIONS,
    DOCUMENT_EXTENSIONS,
    build_tree,
    compute_file_etag,
    document_kind,
    is_hidden,
    library_of,
    list_libraries,
    require_inside_library,
    resolve_safe_path,
)
from app.services.parser import (
    extract_wikilinks,
    normalize_link_target,
    parse_markdown,
    strip_code,
)

try:
    from app.config import settings
    DEFAULT_ROOT = settings.LIBRARIES_ROOT
except Exception:
    import os
    DEFAULT_ROOT = Path(os.environ.get("LIBRARIES_ROOT", "/bibliotecas"))

try:
    from app.db import pool
except Exception:
    def pool():  # type: ignore[no-redef]
        return None

try:
    from app.services.embeddings import embeddings_client
except Exception:
    embeddings_client = None

try:
    from app.services.rag import hybrid_search
except Exception:
    hybrid_search = None


def _get_root(custom_root: Path | None = None) -> Path:
    return custom_root or DEFAULT_ROOT


async def tool_list_libraries(libraries_root: Path | None = None) -> list[dict[str, Any]]:
    """Lista todas as bibliotecas disponíveis no Biblo."""
    root = _get_root(libraries_root)
    libs = list_libraries(root)
    return [{"name": name, "path": name} for name in libs]


async def tool_tree(
    library: str, folder: str | None = None, libraries_root: Path | None = None
) -> list[dict[str, Any]]:
    """Retorna a árvore de itens de uma biblioteca ou subpasta."""
    root = _get_root(libraries_root)
    if not library:
        raise McpError(INVALID_PARAMS, "O parâmetro 'library' é obrigatório.")

    target_rel = f"{library}/{folder.strip('/')}" if folder else library
    try:
        target_dir = resolve_safe_path(root, target_rel, must_exist=True, allow_dir=True)
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Caminho inválido: {detail}") from e

    if not target_dir.is_dir():
        raise McpError(INVALID_PARAMS, f"'{target_rel}' não é um diretório.")

    entries: list[dict[str, Any]] = []
    for item in target_dir.rglob("*"):
        rel = item.relative_to(root).as_posix()
        if is_hidden(rel) or item.is_symlink():
            continue
        if item.is_dir():
            entries.append({
                "path": rel,
                "name": item.name,
                "type": "directory",
            })
        elif item.is_file() and item.suffix.lower() in ALLOWED_EXTENSIONS:
            entries.append({
                "path": rel,
                "name": item.name,
                "type": "file",
                "kind": document_kind(item),
                "size": item.stat().st_size,
                "updated_at": item.stat().st_mtime,
            })

    entries.sort(key=lambda e: (e["path"].count("/"), e["type"] == "file", e["path"].lower()))
    return entries


async def tool_read_note(path: str, libraries_root: Path | None = None) -> dict[str, Any]:
    """Lê o conteúdo integral e o ETag de um documento Markdown ou Excalidraw."""
    root = _get_root(libraries_root)
    try:
        require_inside_library(path)
        target = resolve_safe_path(root, path, must_exist=True, allow_dir=False)
        if target.suffix.lower() not in DOCUMENT_EXTENSIONS:
            raise McpError(INVALID_PARAMS, f"Arquivo '{path}' não é um documento suportado (.md, .excalidraw).")
    except McpError:
        raise
    except Exception as e:
        detail = getattr(e, "detail", str(e))
        raise McpError(INVALID_PARAMS, f"Erro ao acessar nota '{path}': {detail}") from e

    content = target.read_text(encoding="utf-8", errors="replace")
    etag = compute_file_etag(target)
    kind = document_kind(target) or "markdown"

    title = target.stem
    if kind == "markdown":
        parsed = parse_markdown(content, fallback_title=target.stem)
        title = parsed.title or target.stem

    return {
        "path": path,
        "title": title,
        "content": content,
        "etag": etag,
        "kind": kind,
    }


async def tool_search(
    query: str,
    library: str | None = None,
    limit: int = 10,
    libraries_root: Path | None = None,
) -> dict[str, Any]:
    """Busca híbrida semântica e textual com degradação graciosa para filesystem."""
    root = _get_root(libraries_root)
    if not query or not query.strip():
        raise McpError(INVALID_PARAMS, "O parâmetro 'query' não pode ser vazio.")

    # Tentativa 1: Busca RAG via PostgreSQL se disponível
    p = pool()
    if p is not None and hybrid_search is not None:
        try:
            async with p.acquire() as conn:
                hits, mode = await hybrid_search(conn, query, embeddings_client, limit=limit, library=library)
                return {
                    "mode": mode,
                    "results": [h.citation() for h in hits],
                }
        except Exception:
            # Degrada para filesystem se o banco falhar
            pass

    # Tentativa 2: Degradação honesta para busca textual no filesystem
    search_root = root / library if library else root
    if not search_root.exists():
        return {"mode": "fallback_text", "results": []}

    results: list[dict[str, Any]] = []
    q_lower = query.lower()
    terms = q_lower.split()

    for file_path in search_root.rglob("*"):
        if len(results) >= limit:
            break
        rel = file_path.relative_to(root).as_posix()
        if is_hidden(rel) or file_path.is_symlink() or file_path.suffix.lower() not in DOCUMENT_EXTENSIONS:
            continue

        try:
            content = file_path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue

        lines = content.splitlines()
        for idx, line in enumerate(lines, start=1):
            line_lower = line.lower()
            if any(term in line_lower for term in terms):
                snippet = line.strip()
                if len(snippet) > 200:
                    snippet = snippet[:200] + "..."
                results.append({
                    "path": rel,
                    "heading": None,
                    "snippet": snippet,
                    "start_line": idx,
                    "end_line": idx,
                    "rank": len(results) + 1,
                })
                if len(results) >= limit:
                    break

    return {"mode": "fallback_text", "results": results}


RESOLVE_IN_LIBRARY = """
    SELECT t.path FROM documents t
    WHERE t.link_key = $1 || '/' || {target} OR (starts_with(t.link_key, $1 || '/') AND t.link_key LIKE '%/' || {target})
    ORDER BY (t.link_key = $1 || '/' || {target}) DESC, length(t.link_key) LIMIT 1
"""


async def tool_get_context(
    path: str, depth: int = 1, libraries_root: Path | None = None
) -> dict[str, Any]:
    """Obtém contexto relacional completo de uma nota (conteúdo, backlinks, outgoing e grafo)."""
    root = _get_root(libraries_root)
    note_info = await tool_read_note(path, libraries_root=root)
    content = note_info["content"]
    library = library_of(path)

    # Extrai links de saída a partir do texto
    raw_outgoing_links = extract_wikilinks(strip_code(content))

    p = pool()
    if p is not None:
        try:
            key = normalize_link_target(path)[len(library) + 1 :]
            stem_key = key.rsplit("/", 1)[-1]
            async with p.acquire() as conn:
                backlinks_rows = await conn.fetch(
                    """
                    SELECT DISTINCT d.path, d.title, d.kind FROM links l
                    JOIN documents d ON d.id = l.source_id
                    WHERE (l.target_key = $2 OR l.target_key = $3) AND d.path <> $4 AND starts_with(d.path, $1 || '/')
                    ORDER BY d.path
                    """,
                    library, key, stem_key, path,
                )
                outgoing_rows = await conn.fetch(
                    f"""
                    SELECT l.target_key, ({RESOLVE_IN_LIBRARY.format(target="l.target_key")}) AS path
                    FROM links l JOIN documents d ON d.id = l.source_id
                    WHERE d.path = $2 ORDER BY l.target_key
                    """,
                    library, path,
                )
                center_row = await conn.fetchrow(
                    "SELECT id, path, title, kind, link_key FROM documents WHERE path = $1",
                    path,
                )

            backlinks = [dict(r) for r in backlinks_rows]
            outgoing = [{"target": r["target_key"], "path": r["path"]} for r in outgoing_rows]

            nodes: dict[str, Any] = {
                path: {
                    "id": path,
                    "title": center_row["title"] if center_row else note_info["title"],
                    "kind": center_row["kind"] if center_row else note_info["kind"],
                    "isCenter": True,
                }
            }
            edges: list[dict[str, Any]] = []

            for bl in backlinks:
                b_path = bl["path"]
                if b_path not in nodes:
                    nodes[b_path] = {
                        "id": b_path,
                        "title": bl.get("title") or b_path.rsplit("/", 1)[-1],
                        "kind": bl.get("kind") or "markdown",
                        "isCenter": False,
                    }
                edges.append({"source": b_path, "target": path})

            for og in outgoing:
                t_path = og["path"] or og["target"]
                if t_path not in nodes:
                    nodes[t_path] = {
                        "id": t_path,
                        "title": og["target"].rsplit("/", 1)[-1],
                        "kind": "markdown",
                        "isCenter": False,
                    }
                edges.append({"source": path, "target": t_path})

            return {
                "doc": note_info,
                "backlinks": backlinks,
                "outgoing": outgoing,
                "graph": {"nodes": list(nodes.values()), "edges": edges},
            }
        except Exception:
            pass

    # Fallback local se o banco não estiver disponível
    outgoing_local = [{"target": target, "path": None} for target in raw_outgoing_links]
    nodes = {
        path: {
            "id": path,
            "title": note_info["title"],
            "kind": note_info["kind"],
            "isCenter": True,
        }
    }
    edges = []
    for link in raw_outgoing_links:
        nodes[link] = {
            "id": link,
            "title": link.rsplit("/", 1)[-1],
            "kind": "markdown",
            "isCenter": False,
        }
        edges.append({"source": path, "target": link})

    return {
        "doc": note_info,
        "backlinks": [],
        "outgoing": outgoing_local,
        "graph": {"nodes": list(nodes.values()), "edges": edges},
        "mode": "fallback_local",
    }


def register_read_tools(dispatcher: Any, libraries_root: Path | None = None) -> None:
    """Registra as ferramentas de leitura e recursos no dispatcher MCP."""
    dispatcher.register_tool(
        name="biblo_list_libraries",
        description="Lista todas as bibliotecas de conhecimento disponíveis no Biblo.",
        input_schema={
            "type": "object",
            "properties": {},
        },
        handler=lambda: tool_list_libraries(libraries_root),
    )

    dispatcher.register_tool(
        name="biblo_tree",
        description="Retorna a árvore de pastas e documentos de uma biblioteca do Biblo.",
        input_schema={
            "type": "object",
            "properties": {
                "library": {"type": "string", "description": "Nome da biblioteca."},
                "folder": {"type": "string", "description": "Subpasta opcional para filtrar a listagem."},
            },
            "required": ["library"],
        },
        handler=lambda library, folder=None: tool_tree(library, folder, libraries_root),
    )

    dispatcher.register_tool(
        name="biblo_read_note",
        description="Lê o conteúdo completo e hash ETag de um documento Markdown ou Excalidraw.",
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Caminho relativo do documento (ex: 'Principal/Notas/Ideia.md')."},
            },
            "required": ["path"],
        },
        handler=lambda path: tool_read_note(path, libraries_root),
    )

    dispatcher.register_tool(
        name="biblo_search",
        description="Busca híbrida semântica e textual no acervo do Biblo com citações.",
        input_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Texto ou pergunta a pesquisar."},
                "library": {"type": "string", "description": "Biblioteca opcional para restringir a busca."},
                "limit": {"type": "integer", "description": "Número máximo de resultados (padrão: 10)."},
            },
            "required": ["query"],
        },
        handler=lambda query, library=None, limit=10: tool_search(query, library, limit, libraries_root),
    )

    dispatcher.register_tool(
        name="biblo_get_context",
        description="Obtém o contexto relacional completo de uma nota (conteúdo, backlinks, links de saída e grafo local).",
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Caminho relativo da nota no Biblo."},
                "depth": {"type": "integer", "description": "Profundidade de saltos no grafo (1 ou 2, padrão: 1)."},
            },
            "required": ["path"],
        },
        handler=lambda path, depth=1: tool_get_context(path, depth, libraries_root),
    )

