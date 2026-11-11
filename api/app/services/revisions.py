"""Revisões das notas (KB-T03, spec § 3.3): gravar, listar, diff, restaurar e compactar autosaves.

O histórico é imutável (trigger `biblo.guard_revision`): restaurar cria uma revisão `restauracao`, nunca reescreve.
A única remoção é a compactação de autosaves antigos, que o trigger permite só para `kind = 'autosave'`.
"""

from __future__ import annotations

import difflib
import json
from datetime import UTC, datetime, timedelta
from typing import Any

import asyncpg

from app.services.indexer import get_indexer
from app.services.notes_shared import (
    REVISION_COLUMNS,
    fetch_note,
    lock_for_write,
    not_found,
    revision_out,
    sha256_text,
)

#: autosaves mais velhos que isso, entre duas revisões não-autosave, viram um só (§ 3.3).
AUTOSAVE_MAX_AGE = timedelta(hours=24)


async def add_revision(
    conn: asyncpg.Connection,
    note_id: str,
    *,
    kind: str,
    author: str,
    label: str | None = None,
    message: str | None = None,
    restored_from_id: str | None = None,
) -> int:
    """Grava a revisão seguinte com o corpo/frontmatter atuais da nota e aponta `current_revision` para ela.

    Chame dentro da transação que já travou a nota (`lock_for_write`) e depois de atualizar os campos dela.
    Revisão não-autosave fecha uma sequência de autosaves: a compactação roda aqui, na mesma transação.
    """
    row = await conn.fetchrow(
        "SELECT coalesce(current_revision, 0) + 1 AS number, body, frontmatter::text AS frontmatter FROM biblo.notes"
        " WHERE id = $1::uuid",
        note_id,
    )
    assert row is not None
    content_hash = sha256_text(row["body"])
    await conn.execute(
        "INSERT INTO biblo.note_revisions"
        " (note_id, number, body, frontmatter, content_hash, author, kind, label, message, restored_from_id)"
        " VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::uuid)",
        note_id,
        row["number"],
        row["body"],
        row["frontmatter"],
        content_hash,
        author,
        kind,
        label,
        message,
        restored_from_id,
    )
    await conn.execute(
        "UPDATE biblo.notes SET current_revision = $2, content_hash = $3, updated_by = $4 WHERE id = $1::uuid",
        note_id,
        row["number"],
        content_hash,
        author,
    )
    if kind != "autosave":
        await compact_autosaves(conn, note_id)
    if indexer := get_indexer():  # KB-T06: toda escrita de nota passa por aqui; o worker espera o commit
        indexer.enqueue_notes(note_id)
    return int(row["number"])


# Revisões de uma nota com a marca do que não pode sair. As subconsultas ficam presas à mesma nota (restauração e
# entrega sempre apontam para revisão da própria nota): com isso usam idx_note_revisions_restored_from (0003) e
# idx_deliveries_note, e salvar não varre o histórico do banco inteiro (teste com EXPLAIN em test_revisions.py).
COMPACTION_SQL = (
    "SELECT r.id, r.number, r.kind, r.created_at,"
    " (EXISTS (SELECT 1 FROM biblo.note_revisions x WHERE x.note_id = r.note_id AND x.restored_from_id = r.id)"
    "  OR EXISTS (SELECT 1 FROM biblo.deliveries d WHERE d.note_id = r.note_id AND d.revision_id = r.id)"
    "  OR r.number = n.current_revision) AS pinned"
    " FROM biblo.note_revisions r JOIN biblo.notes n ON n.id = r.note_id"
    " WHERE r.note_id = $1::uuid ORDER BY r.number"
)


async def compact_autosaves(
    conn: asyncpg.Connection, note_id: str, *, now: datetime | None = None, max_age: timedelta = AUTOSAVE_MAX_AGE
) -> int:
    """Compacta os autosaves antigos de cada sequência fechada por duas revisões não-autosave.

    Em cada sequência, dos autosaves com mais de `max_age` fica só o mais novo (o estado final daquele trecho).
    Nunca remove: manual, nomeada, restauracao ou entrega; autosaves recentes; a sequência ainda aberta (sem
    não-autosave depois); autosaves apontados por `restored_from_id` ou por uma entrega; a `current_revision`.
    Devolve quantas revisões removeu. Chame com a nota travada (as escritas da nota passam por `lock_for_write`).
    """
    cutoff = (now or datetime.now(UTC)) - max_age
    rows = await conn.fetch(COMPACTION_SQL, note_id)
    doomed: list[Any] = []
    run: list[asyncpg.Record] = []
    opened = False  # já houve uma não-autosave antes da sequência atual
    for r in rows:
        if r["kind"] == "autosave":
            run.append(r)
            continue
        if opened:
            old = [a for a in run if a["created_at"] < cutoff]
            doomed.extend(a["id"] for a in old[:-1] if not a["pinned"])
        opened = True
        run = []
    if doomed:
        await conn.execute("DELETE FROM biblo.note_revisions WHERE id = ANY($1::uuid[])", doomed)
    return len(doomed)


async def list_revisions(conn: asyncpg.Connection, note_id: str) -> list[dict[str, Any]]:
    await fetch_note(conn, note_id)
    rows = await conn.fetch(
        f"SELECT {REVISION_COLUMNS} FROM biblo.note_revisions r WHERE r.note_id = $1::uuid ORDER BY r.number", note_id
    )
    return [revision_out(r, full=False) for r in rows]


async def get_revision(conn: asyncpg.Connection, revision_id: str) -> dict[str, Any]:
    row = await conn.fetchrow(f"SELECT {REVISION_COLUMNS} FROM biblo.note_revisions r WHERE r.id = $1::uuid", revision_id)
    if row is None:
        not_found("Revisão não encontrada.")
    return revision_out(row)


def diff_lines(before: str, after: str) -> list[dict[str, Any]]:
    a, b = before.split("\n"), after.split("\n")
    out: list[dict[str, Any]] = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            out.extend(
                {"op": "equal", "old_line": i + 1, "new_line": j + 1, "text": a[i]}
                for i, j in zip(range(i1, i2), range(j1, j2), strict=True)
            )
            continue
        out.extend({"op": "remove", "old_line": i + 1, "new_line": None, "text": a[i]} for i in range(i1, i2))
        out.extend({"op": "add", "old_line": None, "new_line": j + 1, "text": b[j]} for j in range(j1, j2))
    return out


async def diff(conn: asyncpg.Connection, note_id: str, from_number: int, to_number: int) -> dict[str, Any]:
    await fetch_note(conn, note_id)
    rows = {
        r["number"]: r
        for r in await conn.fetch(
            "SELECT number, body, frontmatter::text AS frontmatter FROM biblo.note_revisions"
            " WHERE note_id = $1::uuid AND number = ANY($2::int[])",
            note_id,
            [from_number, to_number],
        )
    }
    if from_number not in rows or to_number not in rows:
        not_found("Revisão não encontrada.")
    old, new = rows[from_number], rows[to_number]
    fm_old, fm_new = json.loads(old["frontmatter"]), json.loads(new["frontmatter"])
    changes = [
        {"key": k, "before": fm_old.get(k), "after": fm_new.get(k)}
        for k in sorted(set(fm_old) | set(fm_new))
        if json.dumps(fm_old.get(k), sort_keys=True) != json.dumps(fm_new.get(k), sort_keys=True)
    ]
    return {
        "note_id": note_id,
        "from": from_number,
        "to": to_number,
        "lines": diff_lines(old["body"], new["body"]),
        "frontmatter_changes": changes,
    }


async def restore(conn: asyncpg.Connection, note_id: str, revision_id: str, if_match: str | None) -> None:
    """Restaura corpo e frontmatter de uma revisão da própria nota numa revisão nova `restauracao`.

    Vale também para nota arquivada (o status não muda). Chame dentro de uma transação.
    """
    await lock_for_write(conn, note_id, if_match, allow_archived=True)
    source = await conn.fetchrow(
        "SELECT number, body, frontmatter::text AS frontmatter FROM biblo.note_revisions"
        " WHERE id = $1::uuid AND note_id = $2::uuid",
        revision_id,
        note_id,
    )
    if source is None:
        not_found("Revisão não encontrada.")
    await conn.execute(
        "UPDATE biblo.notes SET body = $2, frontmatter = $3::jsonb WHERE id = $1::uuid",
        note_id,
        source["body"],
        source["frontmatter"],
    )
    await add_revision(
        conn,
        note_id,
        kind="restauracao",
        author="humano",
        label=f"Restaurada da v{source['number']}",
        restored_from_id=revision_id,
    )
