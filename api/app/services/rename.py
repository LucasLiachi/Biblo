"""Rename de nota com reescrita dos wikilinks (KB-T04).

Reescreve `[[antigo]]`, `[[antigo|apelido]]` e `[[antigo#seção]]` (a chave é comparada sem diferenciar caixa) no corpo
das outras notas **ativas** da mesma biblioteca. Notas arquivadas não são tocadas.
"""

from __future__ import annotations

import re
from typing import Any

import asyncpg

from app.services.notes_shared import NOTE_COLUMNS, NOTE_FROM, ref_out
from app.services.revisions import add_revision


def _pattern(old_slug: str) -> re.Pattern[str]:
    return re.compile(r"\[\[(\s*)" + re.escape(old_slug) + r"(\s*)(?=[|#\]])", re.IGNORECASE)


def rewrite_body(body: str, old_slug: str, new_slug: str) -> tuple[str, int]:
    return _pattern(old_slug).subn(lambda m: f"[[{m[1]}{new_slug}{m[2]}", body)


async def affected(conn: asyncpg.Connection, note: dict[str, Any], new_slug: str) -> list[tuple[dict[str, Any], str, int]]:
    """(nota, corpo novo, nº de links) das notas ativas da biblioteca que citam o slug antigo."""
    old = note["slug"]
    rows = await conn.fetch(
        f"SELECT {NOTE_COLUMNS} FROM {NOTE_FROM} WHERE n.library_id = $1::uuid AND n.status = 'ativa' AND n.id <> $2::uuid"
        " AND n.body ILIKE '%' || $3 || '%' ORDER BY lower(n.title), n.id FOR UPDATE OF n",
        note["library_id"],
        note["id"],
        old,
    )
    out = []
    for r in rows:
        new_body, count = rewrite_body(r["body"], old, new_slug)
        if count:
            out.append((ref_out(r), new_body, count))
    return out


async def apply(conn: asyncpg.Connection, items: list[tuple[dict[str, Any], str, int]], old: str, new: str) -> None:
    for ref, body, _ in items:
        await conn.execute(
            "UPDATE biblo.notes SET body = $2 WHERE id = $1::uuid",
            ref["id"],
            body,
        )
        await add_revision(conn, ref["id"], kind="manual", author="sistema", message=f"Wikilinks atualizados: {old} → {new}")
