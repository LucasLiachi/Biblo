"""Clientes de serviço: criar, listar e revogar tokens (KB-T02, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.2, § 8, § 9 B3).

Só com sessão humana. O token em claro aparece uma única vez, na resposta do POST; a listagem mostra só o prefixo.
Revogar (DELETE) é ``active = false``: o cliente nunca é apagado (as entregas e a auditoria apontam para ele).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from app import db
from app.middlewares.access import Principal, require_human_session
from app.services import auth

router = APIRouter(prefix="/api/v1/clients", tags=["Clientes de serviço"])

Scope = Literal["ler", "publicar", "escrever"]
_COLUMNS = "id, name, token_prefix, scopes, active, created_at, last_used_at, revoked_at"


class ClientCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")  # o token é sempre gerado aqui, nunca escolhido pelo cliente

    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    scopes: list[Scope] = Field(min_length=1)

    @field_validator("scopes")
    @classmethod
    def _unique(cls, v: list[str]) -> list[str]:
        if len(set(v)) != len(v):
            raise ValueError("escopos repetidos")
        return sorted(v, key=auth.SCOPES.index)


class ClientOut(BaseModel):
    id: uuid.UUID
    name: str
    token_prefix: str
    scopes: list[str]
    active: bool
    created_at: datetime
    last_used_at: datetime | None
    revoked_at: datetime | None


class ClientCreated(ClientOut):
    token: str = Field(description="Valor em claro. Mostrado só agora: guarde no .env do cliente.")


class ClientList(BaseModel):
    items: list[ClientOut]


def _pool() -> asyncpg.Pool:
    if (p := db.pool()) is None:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail="Banco indisponível.")
    return p


def _out(row: asyncpg.Record) -> ClientOut:
    return ClientOut(**dict(row))


@router.post("", status_code=status.HTTP_201_CREATED, response_model=ClientCreated)
async def create_client(body: ClientCreate, who: Principal = Depends(require_human_session)) -> ClientCreated:
    issued = auth.generate_token()
    async with _pool().acquire() as conn, conn.transaction():
        try:
            row = await conn.fetchrow(
                f"INSERT INTO biblo.api_clients (name, token_prefix, token_hash, scopes) VALUES ($1, $2, $3, $4)"
                f" RETURNING {_COLUMNS}",
                body.name,
                issued.prefix,
                issued.hash,
                body.scopes,
            )
        except asyncpg.UniqueViolationError as exc:
            if "name" in (exc.constraint_name or ""):
                raise HTTPException(status.HTTP_409_CONFLICT, detail=f"Já existe um cliente chamado {body.name!r}.") from None
            raise  # colisão de prefixo (48 bits aleatórios): erro do servidor, não do pedido
        assert row is not None
        await auth.audit(
            conn,
            actor=who.actor,
            action="cliente.criado",
            client_id=row["id"],
            target_type="api_client",
            target_id=str(row["id"]),
            details={"nome": body.name, "escopos": body.scopes, "token_prefix": issued.prefix},
        )
    return ClientCreated(**_out(row).model_dump(), token=issued.token)


@router.get("", response_model=ClientList)
async def list_clients(_: Principal = Depends(require_human_session)) -> ClientList:
    async with _pool().acquire() as conn:
        rows = await conn.fetch(f"SELECT {_COLUMNS} FROM biblo.api_clients ORDER BY created_at, name")
    return ClientList(items=[_out(r) for r in rows])


@router.delete("/{client_id}", response_model=ClientOut)
async def revoke_client(client_id: uuid.UUID, who: Principal = Depends(require_human_session)) -> ClientOut:
    async with _pool().acquire() as conn, conn.transaction():
        row = await conn.fetchrow(
            f"UPDATE biblo.api_clients SET active = false, revoked_at = now() WHERE id = $1 AND active RETURNING {_COLUMNS}",
            client_id,
        )
        if row is None:  # já revogado (idempotente, sem nova auditoria) ou inexistente
            row = await conn.fetchrow(f"SELECT {_COLUMNS} FROM biblo.api_clients WHERE id = $1", client_id)
            if row is None:
                raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Cliente não encontrado.")
            return _out(row)
        await auth.audit(
            conn,
            actor=who.actor,
            action="cliente.revogado",
            client_id=client_id,
            target_type="api_client",
            target_id=str(client_id),
            details={"nome": row["name"], "token_prefix": row["token_prefix"]},
        )
    return _out(row)
