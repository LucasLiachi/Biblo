"""Anexos da API v1 (KB-T05, spec § 3.4). Upload por sessão humana ou token `publicar`; leitura por `ler`."""

from typing import Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile, status

from app.middlewares.access import Principal, require_scope
from app.services import attachments_service as svc
from app.services.notes_deps import get_pool, require_read, transaction
from app.services.notes_shared import not_found

router = APIRouter(prefix="/api/v1/attachments", tags=["Anexos"])

_TOO_BIG = "O arquivo passa de 50 MB."
_CHUNK = 1024 * 1024


async def _read_limited(file: UploadFile) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(_CHUNK):
        total += len(chunk)
        if total > svc.MAX_BYTES:
            raise HTTPException(413, _TOO_BIG)
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("")
async def upload(
    request: Request,
    response: Response,
    file: UploadFile = File(...),
    library_id: UUID = Form(...),
    note_id: UUID | None = Form(None),
    name: str | None = Form(None, max_length=255),
    principal: Principal = Depends(require_scope("publicar", "escrever")),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    data = await _read_limited(file)
    origin = "upload" if principal.kind == "humano" else principal.actor.removeprefix("cliente:")
    async with transaction(pool) as conn:
        meta, created = await svc.store(
            conn,
            library_id=str(library_id),
            name=name or file.filename,
            data=data,
            origin=origin,
            note_id=str(note_id) if note_id else None,
        )
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return meta


@router.get("", dependencies=[Depends(require_read)])
async def list_attachments(
    library_id: UUID | None = None,
    q: str | None = Query(None, max_length=200),
    note_id: UUID | None = None,
    limit: int = Query(500, ge=1, le=2000),
    offset: int = Query(0, ge=0),
    pool: asyncpg.Pool = Depends(get_pool),
) -> list[dict[str, Any]]:
    """Mais novos primeiro; páginas de `limit` (padrão 500, como antes) a partir de `offset`."""
    where: list[str] = ["true"]
    args: list[Any] = []
    if library_id:
        args.append(str(library_id))
        where.append(f"a.library_id = ${len(args)}::uuid")
    if note_id:
        args.append(str(note_id))
        where.append(
            f"EXISTS (SELECT 1 FROM biblo.note_attachments na WHERE na.attachment_id = a.id AND na.note_id = ${len(args)}::uuid)"
        )
    if q:
        args.append("%" + q.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%")
        where.append(f"lower(a.name) LIKE ${len(args)}")
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            f"SELECT {svc.COLUMNS} FROM biblo.attachments a WHERE {' AND '.join(where)} ORDER BY a.created_at DESC, a.id"
            f" LIMIT ${len(args) + 1} OFFSET ${len(args) + 2}",
            *args,
            limit,
            offset,
        )
        used = await svc.used_by(conn, [r["id"] for r in rows])
    return [svc.attachment_out(r, used.get(r["id"])) for r in rows]


@router.get("/{attachment_id}", dependencies=[Depends(require_read)])
async def get_attachment(attachment_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> dict[str, Any]:
    async with pool.acquire() as conn:
        row = await conn.fetchrow(f"SELECT {svc.COLUMNS} FROM biblo.attachments a WHERE a.id = $1::uuid", str(attachment_id))
        if row is None:
            not_found("Anexo não encontrado.")
        return svc.attachment_out(row, (await svc.used_by(conn, [row["id"]])).get(row["id"]))


@router.get("/{attachment_id}/content", dependencies=[Depends(require_read)])
async def get_content(attachment_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> Response:
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            "SELECT a.name, a.mime, a.content FROM biblo.attachments a WHERE a.id = $1::uuid", str(attachment_id)
        )
    if row is None:
        not_found("Anexo não encontrado.")
    return svc.content_response(row)
