"""API v1: notas e revisões (KB-T03, spec § 3.2–§ 3.3). Formas do cliente `web/src/api/v1` (ED-T01)."""

from typing import Any, Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, Header, Query, Response

from app.services import library_move, revisions
from app.services import notes_service as notes
from app.services.notes_deps import get_pool, require_human_session, require_read, transaction
from app.services.notes_shared import StrictBody, etag

router = APIRouter(prefix="/api/v1", tags=["Notas"])
READ = [Depends(require_read)]
WRITE = [Depends(require_human_session)]


class _Body(StrictBody):
    pass


class SaveIn(_Body):
    """§ 3.3: `autosave`, `manual` (message?) ou `nomeada` (label obrigatório, message?)."""

    type: str
    label: str | None = None
    message: str | None = None


class NoteCreateIn(_Body):
    library_id: UUID
    folder_id: UUID | None = None
    slug: str
    title: str
    area: str | None = None
    subarea: str | None = None
    frontmatter: dict[str, Any] = {}
    body: str = ""
    save: SaveIn | None = None


class NotePatchIn(_Body):
    title: str | None = None
    area: str | None = None
    subarea: str | None = None
    frontmatter: dict[str, Any] | None = None
    body: str | None = None
    save: SaveIn | None = None


class MoveIn(_Body):
    folder_id: UUID | None
    # Outra biblioteca (spec FEAT_BIBLO_MOVER_ENTRE_BIBLIOTECAS); omitido ou a atual = mover de pasta, como antes.
    library_id: UUID | None = None
    dry_run: bool = False


class RenameIn(_Body):
    slug: str
    title: str | None = None
    dry_run: bool = False


def _with_etag(response: Response, note: dict[str, Any]) -> dict[str, Any]:
    response.headers["ETag"] = etag(note["current_revision"])
    return note


# ── Notas ───────────────────────────────────────────────────────────────────────────────────────────────────


@router.get("/notes", dependencies=READ)
async def list_notes(
    library_id: UUID | None = None,
    folder_id: UUID | None = None,
    q: str | None = Query(None, max_length=200),
    area: str | None = None,
    subarea: str | None = None,
    tag: str | None = None,
    status: Literal["ativa", "arquivada"] = "ativa",
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await notes.list_notes(
            conn,
            library_id=str(library_id) if library_id else None,
            folder_id=str(folder_id) if folder_id else None,
            q=q,
            area=area,
            subarea=subarea,
            tag=tag,
            status=status,
            limit=limit,
            offset=offset,
        )


@router.post("/notes", status_code=201, dependencies=WRITE)
async def create_note(payload: NoteCreateIn, response: Response, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with transaction(pool) as conn:
        note = await notes.create_note(conn, payload.model_dump(mode="json", exclude_unset=False))
    return _with_etag(response, note)


@router.get("/notes/{note_id}", dependencies=READ)
async def get_note(note_id: UUID, response: Response, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return _with_etag(response, await notes.get_note(conn, str(note_id)))


@router.patch("/notes/{note_id}", dependencies=WRITE)
async def update_note(
    note_id: UUID,
    payload: NotePatchIn,
    response: Response,
    if_match: str | None = Header(None),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with transaction(pool) as conn:
        note = await notes.update_note(conn, str(note_id), payload.model_dump(mode="json", exclude_unset=True), if_match)
    return _with_etag(response, note)


@router.delete("/notes/{note_id}", dependencies=WRITE)
async def archive_note(
    note_id: UUID, response: Response, if_match: str | None = Header(None), pool: asyncpg.Pool = Depends(get_pool)
) -> dict[str, Any]:
    """DELETE = arquivar (K4). Apagar de vez não existe na API."""
    async with transaction(pool) as conn:
        note = await notes.archive_note(conn, str(note_id), if_match)
    return _with_etag(response, note)


@router.post("/notes/{note_id}/unarchive", dependencies=WRITE)
async def unarchive_note(
    note_id: UUID, response: Response, if_match: str | None = Header(None), pool: asyncpg.Pool = Depends(get_pool)
) -> dict[str, Any]:
    async with transaction(pool) as conn:
        note = await notes.unarchive_note(conn, str(note_id), if_match)
    return _with_etag(response, note)


@router.post("/notes/{note_id}/move", dependencies=WRITE)
async def move_note(
    note_id: UUID,
    payload: MoveIn,
    response: Response,
    if_match: str | None = Header(None),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with transaction(pool) as conn:
        folder_id = str(payload.folder_id) if payload.folder_id else None
        current = await conn.fetchval("SELECT library_id::text FROM biblo.notes WHERE id = $1::uuid", str(note_id))
        target = str(payload.library_id) if payload.library_id else current
        if current is not None and target != current:
            result = await library_move.move_to_library(
                conn, str(note_id), target, folder_id, if_match, dry_run=payload.dry_run
            )
            return result if payload.dry_run else _with_etag(response, result)
        if payload.dry_run:
            if current is None:
                await notes.get_note(conn, str(note_id))  # 404
            return {"impact": None}  # mesma biblioteca: nada muda de lugar além da pasta
        note = await notes.move_note(conn, str(note_id), folder_id, if_match)
    return _with_etag(response, note)


@router.post("/notes/{note_id}/rename", dependencies=WRITE)
async def rename_note(
    note_id: UUID,
    payload: RenameIn,
    response: Response,
    if_match: str | None = Header(None),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with transaction(pool) as conn:
        result = await notes.rename_note(conn, str(note_id), payload.model_dump(mode="json"), if_match)
    _with_etag(response, result["note"])
    return result


# ── Revisões ────────────────────────────────────────────────────────────────────────────────────────────────


@router.get("/notes/{note_id}/revisions", dependencies=READ)
async def list_revisions(note_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        return await revisions.list_revisions(conn, str(note_id))


@router.get("/revisions/{revision_id}", dependencies=READ)
async def get_revision(revision_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await revisions.get_revision(conn, str(revision_id))


@router.get("/notes/{note_id}/diff", dependencies=READ)
async def diff(
    note_id: UUID,
    from_: int = Query(..., alias="from", ge=1),
    to: int = Query(..., ge=1),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await revisions.diff(conn, str(note_id), from_, to)


@router.post("/notes/{note_id}/restore/{revision_id}", dependencies=WRITE)
async def restore(
    note_id: UUID,
    revision_id: UUID,
    response: Response,
    if_match: str | None = Header(None),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    """Cria uma revisão `restauracao` (nunca reescreve o histórico); vale também para nota arquivada."""
    async with transaction(pool) as conn:
        await revisions.restore(conn, str(note_id), str(revision_id), if_match)
        note = await notes.get_note(conn, str(note_id))
    return _with_etag(response, note)
