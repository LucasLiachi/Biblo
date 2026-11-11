"""Entregas da API v1 (KB-T05, spec § 3.4). Escrita só com token de serviço `publicar`; leitura só da sessão humana."""

from typing import Any, Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from pydantic import Field

from app.middlewares.access import Principal, require_scope
from app.services import deliveries_service as svc
from app.services.notes_deps import get_pool, require_human_session, transaction
from app.services.notes_shared import StrictBody, unprocessable

router = APIRouter(prefix="/api/v1/deliveries", tags=["Entregas"])


class SourceIn(StrictBody):
    url: str | None = Field(None, max_length=2048)
    title: str | None = Field(None, max_length=500)
    kind: str | None = Field(None, max_length=50)


class DeliveryIn(StrictBody):
    """`criar` exige destino (biblioteca, área, subárea; pasta opcional = raiz), slug e título. `revisar` exige
    `note_id` e `base_revision`. O corpo é texto: nunca interpretado (B4)."""

    type: Literal["criar", "revisar"] = "criar"
    library_id: UUID | None = None
    folder_id: UUID | None = None
    area: str | None = Field(None, max_length=10)
    subarea: str | None = Field(None, max_length=10)
    slug: str | None = Field(None, max_length=200)
    title: str | None = Field(None, max_length=300)
    frontmatter: dict[str, Any] | None = None
    body: str | None = Field(None, max_length=2 * 1024 * 1024)
    source: SourceIn | None = None
    attachment_ids: list[UUID] = Field(default_factory=list, max_length=50)
    note_id: UUID | None = None
    base_revision: int | None = Field(None, ge=1)


async def _producer(principal: Principal = Depends(require_scope("publicar"))) -> Principal:
    if principal.client_id is None:  # a sessão humana passa por qualquer escopo, mas entrega é de produtor
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Entregas exigem um token de serviço com escopo publicar.")
    return principal


@router.post("", status_code=201)
async def create_delivery(
    payload: DeliveryIn,
    response: Response,
    idempotency_key: str = Header(..., alias="Idempotency-Key"),
    principal: Principal = Depends(_producer),
    pool: asyncpg.Pool = Depends(get_pool),
) -> dict[str, Any]:
    if not svc.IDEMPOTENCY_KEY.match(idempotency_key):
        unprocessable(("Idempotency-Key",), "Idempotency-Key inválida (1–128 caracteres: letras, dígitos, . _ : -).")
    assert principal.client_id is not None
    data = payload.model_dump(mode="json")
    name = principal.actor.removeprefix("cliente:")
    async with transaction(pool) as conn:
        delivery, created = await svc.deliver(
            conn, client_id=principal.client_id, client_name=name, key=idempotency_key, data=data
        )
    if not created:
        response.status_code = status.HTTP_200_OK
    return delivery


@router.get("", dependencies=[Depends(require_human_session)])
async def list_deliveries(
    library_id: UUID | None = None,
    client: str | None = Query(None, max_length=100),
    limit: int = Query(100, ge=1, le=500),
    pool: asyncpg.Pool = Depends(get_pool),
) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        return await svc.list_deliveries(conn, library_id=str(library_id) if library_id else None, client=client, limit=limit)
