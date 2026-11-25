"""API v1: pastas virtuais (KB-T03, spec § 3.2). Pastas não levam If-Match (contrato do ED-T01)."""

from typing import Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, Response

from app.services import folders_service as folders
from app.services.notes_deps import get_pool, require_human_session, require_read, transaction
from app.services.notes_shared import StrictBody

router = APIRouter(prefix="/api/v1", tags=["Pastas"])
READ = [Depends(require_read)]
WRITE = [Depends(require_human_session)]


class FolderCreateIn(StrictBody):
    library_id: UUID
    parent_id: UUID | None = None
    name: str


class FolderUpdateIn(StrictBody):
    """Renomear (`name`) e mover (`parent_id`, `null` = raiz) são o mesmo PATCH."""

    name: str | None = None
    parent_id: UUID | None = None


@router.get("/folders", dependencies=READ)
async def list_folders(library_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        return await folders.list_folders(conn, str(library_id))


@router.post("/folders", status_code=201, dependencies=WRITE)
async def create_folder(payload: FolderCreateIn, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with transaction(pool) as conn:
        return await folders.create_folder(conn, payload.model_dump(mode="json"))


@router.patch("/folders/{folder_id}", dependencies=WRITE)
async def update_folder(folder_id: UUID, payload: FolderUpdateIn, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with transaction(pool) as conn:
        return await folders.update_folder(conn, str(folder_id), payload.model_dump(mode="json", exclude_unset=True))


@router.delete("/folders/{folder_id}", status_code=204, dependencies=WRITE)
async def delete_folder(folder_id: UUID, recursive: bool = False, pool: asyncpg.Pool = Depends(get_pool)) -> Response:
    """`recursive=true` apaga a árvore de pastas vazias de uma vez; com nota, anexo ou entrega dentro, 409 e nada muda."""
    async with transaction(pool) as conn:
        await folders.delete_folder(conn, str(folder_id), recursive)
    return Response(status_code=204)
