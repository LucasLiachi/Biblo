"""API v1: links, backlinks, resolução de wikilinks, grafo e tags (KB-T10a). Leitura: `require_read`."""

from typing import Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.services import links_graph as lg
from app.services.notes_deps import get_pool, require_read

router = APIRouter(prefix="/api/v1", tags=["Links e grafo"], dependencies=[Depends(require_read)])


async def _note(conn: asyncpg.Connection, note_id: UUID) -> asyncpg.Record:
    note = await lg.get_note(conn, str(note_id))
    if note is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nota não encontrada.")
    return note


@router.get("/notes/{note_id}/links")
async def note_links(note_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        note = await _note(conn, note_id)
        return {"note_id": note["id"], "outgoing": await lg.outgoing(conn, note)}


@router.get("/notes/{note_id}/backlinks")
async def note_backlinks(note_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        note = await _note(conn, note_id)
        return {"note_id": note["id"], **await lg.backlinks(conn, note)}


@router.get("/links/resolve")
async def resolve_link(
    library_id: UUID, target: str = Query(..., min_length=1, max_length=500), pool: asyncpg.Pool = Depends(get_pool)
) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return {"target": target, "note_id": await lg.resolve(conn, str(library_id), target)}


@router.get("/graph/local")
async def graph_local(note_id: UUID, depth: int = Query(1, ge=1, le=2), pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        note = await _note(conn, note_id)
        if note["status"] != "ativa":  # o grafo só tem notas ativas: central arquivada não tem nó
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Nota não encontrada no grafo (arquivada).")
        return await lg.local_graph(conn, note, depth)


@router.get("/graph")
async def graph_global(
    library_id: UUID | None = None,
    area: str | None = Query(None, max_length=10),
    tag: str | None = Query(None, max_length=100),
    limit: int = Query(lg.GRAPH_DEFAULT_LIMIT, ge=1, le=lg.GRAPH_MAX_LIMIT),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await lg.global_graph(conn, str(library_id) if library_id else None, area, tag, limit)


@router.get("/tags")
async def tags(library_id: UUID | None = None, pool: asyncpg.Pool = Depends(get_pool)) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        return await lg.tag_counts(conn, str(library_id) if library_id else None)
