"""Exportação em Markdown (KB-T07b). Só a sessão humana: token de serviço (qualquer escopo) recebe 403."""

import asyncpg
from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse

from app.services import export_service as svc
from app.services.notes_deps import get_pool, require_human_session
from app.services.notes_shared import StrictBody, not_found

router = APIRouter(prefix="/api/v1", tags=["Exportação"])


class ExportIn(StrictBody):
    library: str | None = None  # slug; ausente = todas as bibliotecas (cada uma sob <slug>/)


@router.post("/export", dependencies=[Depends(require_human_session)])
async def export(payload: ExportIn | None = None, pool: asyncpg.Pool = Depends(get_pool)) -> StreamingResponse:
    library = payload.library if payload else None
    if library is not None:
        async with pool.acquire() as conn:
            if not await svc.library_exists(conn, library):
                not_found("Biblioteca não encontrada.")
    return StreamingResponse(
        svc.stream_zip(pool, library),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="biblo-export.zip"', "Cache-Control": "no-store"},
    )
