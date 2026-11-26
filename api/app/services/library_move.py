"""Mover nota entre bibliotecas e renomear biblioteca (spec `FEAT_BIBLO_MOVER_ENTRE_BIBLIOTECAS`, fecha KB-D2).

A nota mantém o `id` (o Athena e as entregas do Vegapunk a acham por ele). Numa transação: confere destino, slug livre e
CONTRATO; leva os anexos usados só por ela ([H1]: compartilhado bloqueia); troca a biblioteca; religa os links, que se
resolvem dentro da biblioteca; e grava a revisão. `dry_run` calcula o mesmo impacto sem gravar nada.
"""

from __future__ import annotations

from typing import Any

import asyncpg

from app.services import contract
from app.services.folders_service import _lock_structure
from app.services.notes_shared import (
    FieldErrors,
    conflict,
    fetch_library,
    fetch_note,
    library_out,
    lock_for_write,
    unprocessable,
)
from app.services.revisions import add_revision

ATTACHMENT_KEY = r"\.(png|jpe?g|gif|webp|svg|pdf)$"
# Último segmento da chave do link, como `links_graph.resolve_key` resolve localmente (`pasta/nota` → `nota`).
LAST_SEGMENT = "lower(regexp_replace(l.target_key, '^.*/', ''))"


async def _impact(conn: asyncpg.Connection, note: dict[str, Any], target: asyncpg.Record) -> dict[str, Any]:
    backlinks_lost = [
        dict(r)
        for r in await conn.fetch(
            "SELECT n.id::text AS id, n.title FROM biblo.note_links l JOIN biblo.notes n ON n.id = l.source_note_id"
            " WHERE l.target_note_id = $1::uuid AND n.library_id = $2::uuid AND n.id <> $1::uuid"
            # quem acha outra nota de mesmo slug na origem não perde o link
            " AND NOT EXISTS (SELECT 1 FROM biblo.notes t WHERE t.library_id = $2::uuid AND t.status = 'ativa'"
            f" AND t.id <> $1::uuid AND t.id <> n.id AND lower(t.slug) = {LAST_SEGMENT})"
            " ORDER BY lower(n.title), n.id",
            note["id"],
            note["library_id"],
        )
    ]
    unresolved_after = [
        r["target_key"]
        for r in await conn.fetch(
            "SELECT l.target_key FROM biblo.note_links l WHERE l.source_note_id = $1::uuid"
            f" AND l.target_key !~* '{ATTACHMENT_KEY}'"
            " AND NOT EXISTS (SELECT 1 FROM biblo.notes t WHERE t.library_id = $2::uuid AND t.status = 'ativa'"
            f" AND t.id <> $1::uuid AND lower(t.slug) = {LAST_SEGMENT}) ORDER BY l.target_key",
            note["id"],
            target["id"],
        )
    ]
    attachments = await conn.fetch(
        "SELECT a.id::text AS id, a.name, EXISTS (SELECT 1 FROM biblo.note_attachments o"
        " WHERE o.attachment_id = a.id AND o.note_id <> $1::uuid) AS shared"
        " FROM biblo.note_attachments na JOIN biblo.attachments a ON a.id = na.attachment_id"
        " WHERE na.note_id = $1::uuid ORDER BY a.name, a.id",
        note["id"],
    )
    exclusive = [a for a in attachments if not a["shared"]]
    name_taken = {
        r["name"]
        for r in await conn.fetch(
            "SELECT name FROM biblo.attachments WHERE library_id = $1::uuid AND folder_id IS NULL AND name = ANY($2::text[])",
            target["id"],
            [a["name"] for a in exclusive],
        )
    }
    names = [a["name"] for a in exclusive]
    name_taken |= {n for n in names if names.count(n) > 1}  # dois anexos dela de mesmo nome colidiriam na raiz
    deliveries = await conn.fetchval("SELECT count(*) FROM biblo.deliveries WHERE note_id = $1::uuid", note["id"])
    errors = FieldErrors()
    if target["contract_validation"]:
        contract.validate_new(
            errors,
            {"slug": note["slug"], "area": note["area"], "subarea": note["subarea"], "frontmatter": note["frontmatter"]},
        )
    return {
        "backlinks_lost": backlinks_lost,
        "unresolved_after": unresolved_after,
        "attachments_moved": [a["name"] for a in exclusive if a["name"] not in name_taken],
        "attachments_shared": [a["name"] for a in attachments if a["shared"]],
        # Já existe anexo com esse nome na raiz do destino: renomear faria a nota mostrar a imagem do outro.
        "attachments_conflict": sorted(name_taken),
        # Entregas do Vegapunk ficam presas à biblioteca de origem (FK deliveries_note_same_library).
        "deliveries": deliveries,
        "contract_errors": [{"loc": list(e["loc"][1:]), "msg": e["msg"]} for e in errors.items],
        "_attachment_ids": [a["id"] for a in exclusive],
        "_contract_items": errors.items,
    }


def _public(impact: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in impact.items() if not k.startswith("_")}


async def _check_destination(conn: asyncpg.Connection, library_id: str, folder_id: str | None, slug: str, note_id: str) -> None:
    if folder_id is not None:
        owner = await conn.fetchval("SELECT library_id::text FROM biblo.folders WHERE id = $1::uuid", folder_id)
        if owner != library_id:
            unprocessable(("folder_id",), "A pasta não é da biblioteca de destino.")
    taken = await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.notes WHERE library_id = $1::uuid AND folder_id IS NOT DISTINCT FROM $2::uuid"
        " AND slug = $3 AND id <> $4::uuid)",
        library_id,
        folder_id,
        slug,
        note_id,
    )
    if taken:
        conflict(f"Já existe uma nota '{slug}' nessa pasta da biblioteca de destino.")


async def move_to_library(
    conn: asyncpg.Connection,
    note_id: str,
    library_id: str,
    folder_id: str | None,
    if_match: str | None,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Prévia (`dry_run`: `{impact}`) ou o move de fato (a nota com `impact`)."""
    target = await fetch_library(conn, library_id)
    if dry_run:
        note = await fetch_note(conn, note_id)
        if note["status"] != "ativa":
            conflict("A nota está arquivada: desarquive antes de mover.")
        await _check_destination(conn, library_id, folder_id, note["slug"], note_id)
        return {"impact": _public(await _impact(conn, note, target))}

    source_id = (await fetch_note(conn, note_id))["library_id"]
    for lib in sorted({source_id, library_id}):  # ordem fixa: dois moves cruzados não travam um ao outro
        await _lock_structure(conn, lib)
    note = await lock_for_write(conn, note_id, if_match)
    if note["library_id"] != source_id:
        conflict("A nota mudou de biblioteca enquanto isto era feito.")
    await _check_destination(conn, library_id, folder_id, note["slug"], note_id)
    impact = await _impact(conn, note, target)
    if impact["_contract_items"]:
        errors = FieldErrors()
        errors.items = impact["_contract_items"]
        errors.raise_if_any()
    if impact["deliveries"]:
        conflict(
            "A nota veio de uma entrega do Vegapunk e o registro da entrega fica preso à biblioteca de origem."
            " Nada foi alterado."
        )
    if impact["attachments_conflict"]:
        conflict(
            "Já existem anexos com estes nomes na biblioteca de destino: "
            f"{', '.join(impact['attachments_conflict'])}. Renomeie um dos dois antes. Nada foi alterado."
        )
    if impact["attachments_shared"]:
        conflict(
            "Anexos usados também por outras notas não podem mudar de biblioteca: "
            f"{', '.join(impact['attachments_shared'])}. Nada foi alterado."
        )

    # Anexos exclusivos vão junto, para a raiz do destino (colisão de nome já foi recusada acima).
    for att_id in impact["_attachment_ids"]:
        await conn.execute(
            "UPDATE biblo.attachments SET library_id = $2::uuid, folder_id = NULL WHERE id = $1::uuid", att_id, library_id
        )
    try:
        await conn.execute(
            "UPDATE biblo.notes SET library_id = $2::uuid, folder_id = $3::uuid WHERE id = $1::uuid",
            note_id,
            library_id,
            folder_id,
        )
    except asyncpg.UniqueViolationError:  # nota criada no destino durante o move (a criação não pega a trava)
        conflict(f"Já existe uma nota '{note['slug']}' nessa pasta da biblioteca de destino.")
    # Links: (a) quem a citava na origem resolve de novo lá (outra nota de mesmo slug ou nada);
    # (b) quem a esperava no destino passa a achá-la; (c) os dela são resolvidos de novo contra o destino.
    await conn.execute(
        "UPDATE biblo.note_links l SET target_note_id = (SELECT t.id FROM biblo.notes t WHERE t.library_id = s.library_id"
        f" AND t.status = 'ativa' AND t.id <> $1::uuid AND t.id <> s.id AND lower(t.slug) = {LAST_SEGMENT}"
        " ORDER BY t.created_at, t.id LIMIT 1)"
        " FROM biblo.notes s WHERE s.id = l.source_note_id AND l.target_note_id = $1::uuid AND s.library_id <> $2::uuid",
        note_id,
        library_id,
    )
    await conn.execute(
        "UPDATE biblo.note_links l SET target_note_id = $1::uuid FROM biblo.notes s"
        f" WHERE s.id = l.source_note_id AND s.library_id = $2::uuid AND s.id <> $1::uuid AND l.target_note_id IS NULL"
        f" AND {LAST_SEGMENT} = lower($3)",
        note_id,
        library_id,
        note["slug"],
    )
    await conn.execute(
        "UPDATE biblo.note_links l SET target_note_id = (SELECT t.id FROM biblo.notes t WHERE t.library_id = $2::uuid"
        f" AND t.status = 'ativa' AND t.id <> $1::uuid AND lower(t.slug) = {LAST_SEGMENT} ORDER BY t.created_at, t.id LIMIT 1)"
        " WHERE l.source_note_id = $1::uuid",
        note_id,
        library_id,
    )
    path = await conn.fetchval("SELECT path FROM biblo.folders WHERE id = $1::uuid", folder_id) if folder_id else ""
    await add_revision(conn, note_id, kind="manual", author="humano", message=f"Movida para {target['slug']}/{path}")
    return {**await fetch_note(conn, note_id), "impact": _public(impact)}


async def update_library(conn: asyncpg.Connection, library_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Nome e descrição; o slug fica ([H2]: o Vegapunk e o Athena acham a biblioteca por ele)."""
    await fetch_library(conn, library_id)
    errors = FieldErrors()
    if "name" in patch and not (patch["name"] or "").strip():
        errors.add(("name",), "O nome é obrigatório.", "missing")
    errors.raise_if_any()
    await conn.execute(
        "UPDATE biblo.libraries SET name = COALESCE($2, name), description = COALESCE($3, description), updated_at = now()"
        " WHERE id = $1::uuid",
        library_id,
        patch["name"].strip() if patch.get("name") is not None else None,
        patch.get("description"),
    )
    return library_out(await fetch_library(conn, library_id))
