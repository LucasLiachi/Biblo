"""Notas no banco (KB-T03, spec § 3.1–§ 3.3, CA1–CA3).

Toda escrita roda numa transação: trava a nota, confere o If-Match, muda os campos e grava a revisão (que move a
`current_revision`). Criar grava a nota e a revisão 1 juntas; `current_revision` nunca fica NULL depois do commit.
A validação do CONTRATO (slug, frontmatter) está em `contract.py` e só vale nas bibliotecas com `contract_validation`.
"""

from __future__ import annotations

import json
from typing import Any

import asyncpg

from app.services import contract, rename
from app.services.notes_shared import (
    NOTE_COLUMNS,
    NOTE_FROM,
    FieldErrors,
    conflict,
    current_revision,
    fetch_library,
    fetch_note,
    lock_for_write,
    not_found,
    path_segment_error,
    sha256_text,
    summary_out,
    unprocessable,
)
from app.services.revisions import add_revision

SAVE_KINDS = ("autosave", "manual", "nomeada")


# ── Validação (só o que o schema exige) ─────────────────────────────────────────────────────────────────────


def save_meta(save: dict[str, Any] | None) -> tuple[str, str | None, str | None]:
    """Opção de salvamento (§ 3.3) → (kind, label, message). Sem `save` = `manual`."""
    if save is None:
        return "manual", None, None
    kind = save.get("type")
    if kind not in SAVE_KINDS:
        unprocessable(("save", "type"), "Tipo de salvamento inválido: use autosave, manual ou nomeada.")
    label = save.get("label")
    if kind == "nomeada" and (not isinstance(label, str) or not label.strip()):
        unprocessable(("save", "label"), "Salvar versão exige um rótulo.", "missing")
    message = None if kind == "autosave" else save.get("message")
    return kind, (label.strip() if kind == "nomeada" and isinstance(label, str) else None), message


async def _check_folder(conn: asyncpg.Connection, errors: FieldErrors, library_id: str, folder_id: str | None) -> None:
    if folder_id is None:
        return
    owner = await conn.fetchval("SELECT library_id::text FROM biblo.folders WHERE id = $1::uuid", folder_id)
    if owner is None:
        not_found("Pasta não encontrada.")
    if owner != library_id:
        errors.add(("folder_id",), "A pasta é de outra biblioteca.")


async def _check_taxonomy(conn: asyncpg.Connection, errors: FieldErrors, area: str | None, subarea: str | None) -> None:
    if area is not None and not await conn.fetchval("SELECT EXISTS (SELECT 1 FROM biblo.taxonomy_areas WHERE code = $1)", area):
        errors.add(("area",), f"Área '{area}' não existe na taxonomia.")
        return
    if subarea is None:
        return
    if area is None:
        errors.add(("subarea",), "A subárea exige uma área.")
    elif not await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.taxonomy_subareas WHERE area_code = $1 AND code = $2)", area, subarea
    ):
        errors.add(("subarea",), f"Subárea '{subarea}' não pertence à área '{area}'.")


async def _check_slug_free(
    conn: asyncpg.Connection, library_id: str, folder_id: str | None, slug: str, self_id: str | None = None
) -> None:
    taken = await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM biblo.notes WHERE library_id = $1::uuid AND folder_id IS NOT DISTINCT FROM $2::uuid"
        " AND slug = $3 AND id IS DISTINCT FROM $4::uuid)",
        library_id,
        folder_id,
        slug,
        self_id,
    )
    if taken:
        conflict(f"Já existe uma nota '{slug}' nesta pasta.")


def _slug_title_errors(errors: FieldErrors, slug: str | None, title: str | None) -> None:
    if slug is not None and (msg := path_segment_error(slug, "O slug")):
        errors.add(("slug",), msg)
    if title is not None and not title.strip():
        errors.add(("title",), "O título é obrigatório.", "missing")


# ── Leitura ─────────────────────────────────────────────────────────────────────────────────────────────────


async def list_notes(
    conn: asyncpg.Connection,
    *,
    library_id: str | None = None,
    folder_id: str | None = None,
    q: str | None = None,
    area: str | None = None,
    subarea: str | None = None,
    tag: str | None = None,
    status: str = "ativa",
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    where = ["n.status = $1"]
    args: list[Any] = [status]

    def arg(value: Any) -> str:
        args.append(value)
        return f"${len(args)}"

    if library_id:
        where.append(f"n.library_id = {arg(library_id)}::uuid")
    if folder_id:
        where.append(f"n.folder_id = {arg(folder_id)}::uuid")
    if area:
        where.append(f"n.area = {arg(area)}")
    if subarea:
        where.append(f"n.subarea = {arg(subarea)}")
    if tag:
        where.append(
            "EXISTS (SELECT 1 FROM biblo.note_tags nt JOIN biblo.tags t ON t.id = nt.tag_id"
            f" WHERE nt.note_id = n.id AND t.name = lower({arg(tag)}))"
        )
    if q:
        pattern = "%" + q.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        p = arg(pattern)
        where.append(f"(lower(n.title) LIKE {p} OR lower(n.slug) LIKE {p})")
    clause = " AND ".join(where)
    total = await conn.fetchval(f"SELECT count(*) FROM biblo.notes n WHERE {clause}", *args)
    rows = await conn.fetch(
        f"SELECT {NOTE_COLUMNS} FROM {NOTE_FROM} WHERE {clause} ORDER BY lower(n.title), n.slug, n.id"
        f" LIMIT {arg(limit)} OFFSET {arg(offset)}",
        *args,
    )
    return {"items": [summary_out(r) for r in rows], "total": total}


async def get_note(conn: asyncpg.Connection, note_id: str) -> dict[str, Any]:
    return await fetch_note(conn, note_id)


# ── Escrita (sempre dentro de uma transação aberta pelo chamador) ───────────────────────────────────────────


async def create_note(conn: asyncpg.Connection, data: dict[str, Any], *, author: str = "humano") -> dict[str, Any]:
    library_id = data["library_id"]
    library = await fetch_library(conn, library_id)
    folder_id, slug, title = data.get("folder_id"), data["slug"], data["title"]
    area, subarea = data.get("area"), data.get("subarea")
    kind, label, message = save_meta(data.get("save"))

    errors = FieldErrors()
    _slug_title_errors(errors, slug, title)
    await _check_folder(conn, errors, library_id, folder_id)
    await _check_taxonomy(conn, errors, area, subarea)
    # O importador (autor != humano) tem a própria checagem do CONTRATO, com avisos; a API do editor valida aqui.
    if library["contract_validation"] and author == "humano":
        contract.validate_new(errors, data)
    errors.raise_if_any()
    await _check_slug_free(conn, library_id, folder_id, slug)

    body = data.get("body", "")
    try:
        note_id = await conn.fetchval(
            "INSERT INTO biblo.notes (library_id, folder_id, slug, title, area, subarea, frontmatter, body, content_hash,"
            " created_by, updated_by) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10)"
            " RETURNING id::text",
            library_id,
            folder_id,
            slug,
            title,
            area,
            subarea,
            json.dumps(data.get("frontmatter", {})),
            body,
            sha256_text(body),
            author,
        )
    except asyncpg.UniqueViolationError:  # corrida com outra criação no mesmo lugar
        conflict(f"Já existe uma nota '{slug}' nesta pasta.")
    await add_revision(conn, note_id, kind=kind, author=author, label=label, message=message)
    return await fetch_note(conn, note_id)


PATCHABLE = ("title", "area", "subarea", "frontmatter", "body")


async def update_note(conn: asyncpg.Connection, note_id: str, patch: dict[str, Any], if_match: str | None) -> dict[str, Any]:
    """`patch` só traz os campos enviados (um `null` explícito em área/subárea limpa o campo)."""
    note = await lock_for_write(conn, note_id, if_match)
    kind, label, message = save_meta(patch.get("save"))
    fields = {k: patch[k] for k in PATCHABLE if k in patch}

    errors = FieldErrors()
    _slug_title_errors(errors, None, fields.get("title"))
    if "title" in fields and fields["title"] is None:
        errors.add(("title",), "O título é obrigatório.", "missing")
    if "body" in fields and fields["body"] is None:
        errors.add(("body",), "O corpo não pode ser nulo.")
    if "frontmatter" in fields and fields["frontmatter"] is None:
        errors.add(("frontmatter",), "O frontmatter não pode ser nulo.")
    area = fields.get("area", note["area"])
    subarea = fields.get("subarea", note["subarea"])
    if "area" in fields or "subarea" in fields:
        await _check_taxonomy(conn, errors, area, subarea)
    if (await fetch_library(conn, note["library_id"]))["contract_validation"]:
        if "frontmatter" in fields and isinstance(fields["frontmatter"], dict):
            contract.check_frontmatter(errors, fields["frontmatter"])
        if "area" in fields or "subarea" in fields:
            contract.check_slug(errors, note["slug"], area, subarea)
    errors.raise_if_any()

    if fields:
        sets, args = [], [note_id]
        for k, v in fields.items():
            args.append(json.dumps(v) if k == "frontmatter" else v)
            sets.append(f"{k} = ${len(args)}{'::jsonb' if k == 'frontmatter' else ''}")
        await conn.execute(f"UPDATE biblo.notes SET {', '.join(sets)} WHERE id = $1::uuid", *args)
    await add_revision(conn, note_id, kind=kind, author="humano", label=label, message=message)
    return await fetch_note(conn, note_id)


async def archive_note(conn: asyncpg.Connection, note_id: str, if_match: str | None) -> dict[str, Any]:
    await lock_for_write(conn, note_id, if_match)
    await conn.execute("UPDATE biblo.notes SET status = 'arquivada', archived_at = now() WHERE id = $1::uuid", note_id)
    await add_revision(conn, note_id, kind="manual", author="humano", message="Nota arquivada")
    return await fetch_note(conn, note_id)


async def unarchive_note(conn: asyncpg.Connection, note_id: str, if_match: str | None) -> dict[str, Any]:
    note = await lock_for_write(conn, note_id, if_match, allow_archived=True)
    if note["status"] != "arquivada":
        conflict("A nota não está arquivada.", await current_revision(conn, note))
    await conn.execute("UPDATE biblo.notes SET status = 'ativa', archived_at = NULL WHERE id = $1::uuid", note_id)
    await add_revision(conn, note_id, kind="manual", author="humano", message="Nota desarquivada")
    return await fetch_note(conn, note_id)


async def move_note(conn: asyncpg.Connection, note_id: str, folder_id: str | None, if_match: str | None) -> dict[str, Any]:
    note = await lock_for_write(conn, note_id, if_match)
    errors = FieldErrors()
    await _check_folder(conn, errors, note["library_id"], folder_id)
    errors.raise_if_any()
    await _check_slug_free(conn, note["library_id"], folder_id, note["slug"], note_id)
    await conn.execute("UPDATE biblo.notes SET folder_id = $2::uuid WHERE id = $1::uuid", note_id, folder_id)
    path = await conn.fetchval("SELECT path FROM biblo.folders WHERE id = $1::uuid", folder_id) if folder_id else ""
    await add_revision(conn, note_id, kind="manual", author="humano", message=f"Movida para {path or '/'}")
    return await fetch_note(conn, note_id)


async def rename_note(conn: asyncpg.Connection, note_id: str, data: dict[str, Any], if_match: str | None) -> dict[str, Any]:
    """Troca slug (e título, se vier) e reescreve os wikilinks das notas ativas da biblioteca (revisões `manual`,
    autor `sistema`). `dry_run` só conta os links e as notas afetadas, sem gravar nada."""
    note = await lock_for_write(conn, note_id, if_match)
    slug = data["slug"]
    title = data.get("title") if data.get("title") is not None else note["title"]
    errors = FieldErrors()
    _slug_title_errors(errors, slug, title)
    if (await fetch_library(conn, note["library_id"]))["contract_validation"]:
        contract.check_slug(errors, slug, note["area"], note["subarea"])
    errors.raise_if_any()
    await _check_slug_free(conn, note["library_id"], note["folder_id"], slug, note_id)

    old_slug = note["slug"]
    items = await rename.affected(conn, note, slug) if slug != old_slug else []
    refs = [ref for ref, _, _ in items]
    count = sum(n for _, _, n in items)
    if data.get("dry_run"):
        return {"note": note, "updated_links": count, "affected_notes": refs, "dry_run": True}

    await conn.execute("UPDATE biblo.notes SET slug = $2, title = $3 WHERE id = $1::uuid", note_id, slug, title)
    await add_revision(conn, note_id, kind="manual", author="humano", message=f"Renomeada de {old_slug}")
    await rename.apply(conn, items, old_slug, slug)
    return {"note": await fetch_note(conn, note_id), "updated_links": count, "affected_notes": refs, "dry_run": False}
