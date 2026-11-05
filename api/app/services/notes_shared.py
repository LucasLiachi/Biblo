"""Peças comuns dos serviços v1 de notas, revisões e pastas (KB-T03).

Formas de erro fixadas pelo ED-T01 (`web/src/api/v1/README.md`):
- 409 → `{"detail": {"message": str, "current": NoteRevision | null}}`;
- 428 → escrita sobre nota existente sem `If-Match`;
- 422 → formato do FastAPI (`detail: [{loc, msg, type}]`), com `loc` começando em `body`.

Todo SQL usa o prefixo `biblo.` (a API fixa `search_path = public`).
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any, NoReturn

import asyncpg
from fastapi import HTTPException, status
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, field_validator

ARCHIVED_MESSAGE = "Operação recusada: nota arquivada. Desarquive antes de editar."
# `"7"`, `W/"7"` ou `7`: aspas nas duas pontas ou em nenhuma. `*` e qualquer outra forma contam como revisão velha.
_REVISION_TAG = re.compile(r'^(?:W/)?(?:"(\d+)"|(\d+))$')

# ── Erros ───────────────────────────────────────────────────────────────────────────────────────────────────


def not_found(message: str) -> NoReturn:
    raise HTTPException(status.HTTP_404_NOT_FOUND, message)


def conflict(message: str, current: dict[str, Any] | None = None) -> NoReturn:
    # O handler do HTTPException não passa o detail pelo jsonable_encoder (datas viram erro 500).
    raise HTTPException(status.HTTP_409_CONFLICT, jsonable_encoder({"message": message, "current": current}))


class FieldErrors:
    """Junta erros de campo e os devolve de uma vez, como o 422 do FastAPI."""

    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def add(self, loc: tuple[str | int, ...], msg: str, kind: str = "value_error") -> None:
        self.items.append({"loc": ("body", *loc), "msg": msg, "type": kind})

    def raise_if_any(self) -> None:
        if self.items:
            raise RequestValidationError(self.items)


def unprocessable(loc: tuple[str | int, ...], msg: str, kind: str = "value_error") -> NoReturn:
    errors = FieldErrors()
    errors.add(loc, msg, kind)
    errors.raise_if_any()
    raise AssertionError("inalcançável")


# ── Modelo base dos corpos de requisição ────────────────────────────────────────────────────────────────────


def _has_nul(value: Any) -> bool:
    if isinstance(value, str):
        return "\x00" in value
    if isinstance(value, dict):
        return any(_has_nul(k) or _has_nul(v) for k, v in value.items())
    if isinstance(value, list | tuple):
        return any(_has_nul(v) for v in value)
    return False


class StrictBody(BaseModel):
    """Corpo de requisição: campos desconhecidos recusados e nenhum caractere NUL (o Postgres não guarda U+0000 em
    text/jsonb e responderia 500). O erro sai como 422 com o `loc` do campo, inclusive dentro do frontmatter."""

    model_config = ConfigDict(extra="forbid")

    @field_validator("*", mode="after")
    @classmethod
    def _no_nul(cls, value: Any) -> Any:
        if _has_nul(value):
            raise ValueError("Caractere nulo (U+0000) não é permitido.")
        return value


# ── Nomes e conteúdo ────────────────────────────────────────────────────────────────────────────────────────


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def path_segment_error(value: str | None, what: str) -> str | None:
    """Mesma regra dos CHECK do schema para slug de nota e nome de pasta (o formato do CONTRATO é do KB-T04)."""
    if value is None or not value.strip():
        return f"{what} é obrigatório."
    if value != value.strip():
        return f"{what} não pode começar nem terminar com espaço."
    if "/" in value or "\\" in value:
        return f"{what} não pode conter '/' nem '\\'."
    if value in (".", ".."):
        return f"{what} não pode ser '.' nem '..'."
    return None


# ── If-Match ────────────────────────────────────────────────────────────────────────────────────────────────


def parse_if_match(value: str | None) -> int | None:
    """`"7"`, `W/"7"` ou `7` → 7. Ausente → 428.

    Valor ilegível (aspas desbalanceadas, vazio) e `*` contam como revisão velha (409), como no mock do ED-T01: aqui o
    cliente precisa provar que viu a revisão atual, então "qualquer versão" não serve.
    """
    if value is None:
        raise HTTPException(status.HTTP_428_PRECONDITION_REQUIRED, "Escrita sem If-Match: envie a revisão atual da nota.")
    match = _REVISION_TAG.match(value.strip())
    return int(match[1] or match[2]) if match else None


def etag(revision: int) -> str:
    return f'"{revision}"'


# ── Leitura de notas e revisões ─────────────────────────────────────────────────────────────────────────────

NOTE_COLUMNS = """
    n.id::text AS id, n.library_id::text AS library_id, n.folder_id::text AS folder_id,
    coalesce(f.path, '') AS folder_path, n.slug, n.title, n.area, n.subarea, n.status, n.archived_at,
    n.current_revision, n.content_hash, n.frontmatter::text AS frontmatter, n.body,
    n.created_at, n.updated_at, n.created_by, n.updated_by,
    ARRAY(SELECT t.name FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id
          WHERE nt.note_id = n.id ORDER BY t.name) AS tags
"""
NOTE_FROM = "biblo.notes n LEFT JOIN biblo.folders f ON f.id = n.folder_id"

REVISION_COLUMNS = """
    r.id::text AS id, r.note_id::text AS note_id, r.number, r.author, r.kind, r.label, r.message, r.created_at,
    r.body, r.frontmatter::text AS frontmatter
"""

SUMMARY_KEYS = (
    "id",
    "library_id",
    "slug",
    "title",
    "area",
    "subarea",
    "status",
    "folder_id",
    "folder_path",
    "current_revision",
    "content_hash",
    "tags",
    "updated_at",
    "archived_at",
)
REF_KEYS = ("id", "library_id", "slug", "title", "area", "subarea", "status")


def note_out(row: Mapping[str, Any]) -> dict[str, Any]:
    note = dict(row)
    note["frontmatter"] = json.loads(note["frontmatter"])
    note["tags"] = list(note["tags"] or [])
    return note


def summary_out(row: Mapping[str, Any]) -> dict[str, Any]:
    return {k: (list(row[k] or []) if k == "tags" else row[k]) for k in SUMMARY_KEYS}


def ref_out(row: Mapping[str, Any]) -> dict[str, Any]:
    return {k: row[k] for k in REF_KEYS}


def revision_out(row: Mapping[str, Any], *, full: bool = True) -> dict[str, Any]:
    out = {
        "id": row["id"],
        "note_id": row["note_id"],
        "number": row["number"],
        "author": row["author"],
        "type": row["kind"],
        "label": row["label"],
        "message": row["message"],
        "created_at": row["created_at"],
    }
    if full:
        out["body"] = row["body"]
        out["frontmatter"] = json.loads(row["frontmatter"])
    return out


async def fetch_note(conn: asyncpg.Connection, note_id: str, *, for_update: bool = False) -> dict[str, Any]:
    lock = " FOR UPDATE OF n" if for_update else ""
    row = await conn.fetchrow(f"SELECT {NOTE_COLUMNS} FROM {NOTE_FROM} WHERE n.id = $1::uuid{lock}", note_id)
    if row is None:
        not_found("Nota não encontrada.")
    return note_out(row)


async def current_revision(conn: asyncpg.Connection, note: Mapping[str, Any]) -> dict[str, Any]:
    row = await conn.fetchrow(
        f"SELECT {REVISION_COLUMNS} FROM biblo.note_revisions r WHERE r.note_id = $1::uuid AND r.number = $2",
        note["id"],
        note["current_revision"],
    )
    assert row is not None, "current_revision sem revisão"
    return revision_out(row)


async def lock_for_write(
    conn: asyncpg.Connection, note_id: str, if_match: str | None, *, allow_archived: bool = False
) -> dict[str, Any]:
    """Trava a nota (FOR UPDATE) e confere, nesta ordem: existe (404), If-Match presente (428) e atual (409),
    nota ativa (409 "nota arquivada"). Duas escritas com o mesmo If-Match: a segunda espera a trava e recebe 409.
    """
    note = await fetch_note(conn, note_id, for_update=True)
    sent = parse_if_match(if_match)
    if sent != note["current_revision"]:
        conflict("A nota mudou desde que foi aberta.", await current_revision(conn, note))
    if note["status"] == "arquivada" and not allow_archived:
        conflict(ARCHIVED_MESSAGE, await current_revision(conn, note))
    return note


async def fetch_library(conn: asyncpg.Connection, library_id: str) -> asyncpg.Record:
    row = await conn.fetchrow(
        "SELECT id::text AS id, slug, name, description, contract_validation FROM biblo.libraries WHERE id = $1::uuid",
        library_id,
    )
    if row is None:
        not_found("Biblioteca não encontrada.")
    return row


def library_out(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "slug": row["slug"],
        "name": row["name"],
        "description": row["description"],
        "validate_contract": row["contract_validation"],
    }
