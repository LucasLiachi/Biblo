"""API v1: bibliotecas e árvore de destino (KB-T03, spec § 3.2).

`GET /libraries/{id}/tree` é a árvore que o Vegapunk usa para o humano escolher a rota (escopo `ler` depois do KB-T02).
"""

from typing import Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends

from app.services import folders_service as folders
from app.services import library_move
from app.services.notes_deps import get_pool, require_human_session, require_read, transaction
from app.services.notes_shared import StrictBody

router = APIRouter(prefix="/api/v1", tags=["Bibliotecas"])
READ = [Depends(require_read)]
WRITE = [Depends(require_human_session)]


class LibraryPatchIn(StrictBody):
    """Só nome e descrição: o slug não muda (spec FEAT_BIBLO_MOVER_ENTRE_BIBLIOTECAS [H2])."""

    name: str | None = None
    description: str | None = None


class LibraryCreateIn(StrictBody):
    slug: str
    name: str
    description: str = ""
    validate_contract: bool = False


@router.get("/libraries", dependencies=READ)
async def list_libraries(pool: asyncpg.Pool = Depends(get_pool)) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        return await folders.list_libraries(conn)


@router.post("/libraries", status_code=201, dependencies=WRITE)
async def create_library(payload: LibraryCreateIn, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with transaction(pool) as conn:
        return await folders.create_library(conn, payload.model_dump())


@router.get("/libraries/{library_id}", dependencies=READ)
async def get_library(library_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await folders.get_library(conn, str(library_id))


@router.get("/libraries/{library_id}/tree", dependencies=READ)
async def library_tree(library_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        return await folders.library_tree(conn, str(library_id))


@router.patch("/libraries/{library_id}", dependencies=WRITE)
async def update_library(library_id: UUID, payload: LibraryPatchIn, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with transaction(pool) as conn:
        return await library_move.update_library(conn, str(library_id), payload.model_dump(exclude_unset=True))
